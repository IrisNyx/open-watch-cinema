// 手机遥控端：不播放视频，只负责房间播放控制、聊天/弹幕和互动。
(() => {
  const roomTitleEl = document.getElementById('roomTitle');
  const statusEl = document.getElementById('status');
  const remoteMain = document.getElementById('remoteMain');
  const idlePanel = document.getElementById('idlePanel');
  const controlPanel = document.getElementById('controlPanel');
  const filmSelect = document.getElementById('filmSelect');
  const openRoomButton = document.getElementById('openRoomButton');
  const progressRange = document.getElementById('progressRange');
  const currentTimeEl = document.getElementById('currentTime');
  const totalTimeEl = document.getElementById('totalTime');
  const backButton = document.getElementById('backButton');
  const playButton = document.getElementById('playButton');
  const forwardButton = document.getElementById('forwardButton');
  const endRoomButton = document.getElementById('endRoomButton');
  const interactionButtons = Array.from(document.querySelectorAll('[data-interaction]'));
  const messagesEl = document.getElementById('messages');
  const composer = document.getElementById('composer');
  const messageInput = document.getElementById('messageInput');
  const sendButton = document.getElementById('sendButton');
  const INTERACTIONS = {
    popcorn: { icon: '🍿', label: '递来一桶爆米花' },
    cola: { icon: '🥤', label: '递来一杯可乐' },
    cheers: { icon: '🥂', label: '轻轻碰杯，一起看下去' }
  };

  let activeRoom = null;
  let roomStateAt = 0;
  let media = null;
  let mediaCache = new Map();
  let durationMs = 0;
  let films = [];
  let filmsLoaded = false;
  let messages = [];
  let viewerName = 'user';
  let pollBusy = false;
  let actionBusy = false;
  let dragging = false;
  let interactionsEnabled = false;
  let lastInteractionsCheck = 0;
  let lastMessagesRenderKey = '';

  function setStatus(text, error = false) {
    statusEl.textContent = text || '';
    statusEl.classList.toggle('error', Boolean(error));
  }

  function formatTime(ms) {
    const total = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
    const hours = Math.floor(total / 3600);
    const minutes = Math.floor((total % 3600) / 60);
    const seconds = total % 60;
    return hours > 0
      ? `${hours}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`
      : `${minutes}:${String(seconds).padStart(2, '0')}`;
  }

  async function fetchJson(path, options = {}) {
    const response = await fetch(path, {
      ...options,
      headers: { accept: 'application/json', ...(options.body ? { 'content-type': 'application/json' } : {}), ...(options.headers || {}) }
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(payload.error || `HTTP ${response.status}`);
    return payload;
  }

  function estimatePosition() {
    if (!activeRoom) return 0;
    const base = Math.max(0, Number(activeRoom.lastPositionMs) || 0);
    if (activeRoom.playbackState !== 'playing') return base;
    let value = base + Math.max(0, Date.now() - roomStateAt);
    if (durationMs > 0) value = Math.min(value, durationMs);
    return value;
  }

  function renderMessages({ scroll = false } = {}) {
    const key = activeRoom?.id + ':' + messages.map((message) => `${message.id}:${message.content}`).join('|');
    if (!scroll && key === lastMessagesRenderKey) return;
    lastMessagesRenderKey = key;
    const nearBottom = messagesEl.scrollHeight - messagesEl.scrollTop - messagesEl.clientHeight < 140;
    messagesEl.replaceChildren();
    if (!messages.length) {
      const empty = document.createElement('p');
      empty.className = 'empty';
      empty.textContent = activeRoom ? '还没有聊天，发一条弹幕吧。' : '';
      if (activeRoom) messagesEl.append(empty);
    } else {
      for (const message of messages) {
        const node = document.createElement('div');
        node.className = 'msg ' + (message.senderKind === 'ai' ? 'from-ai' : 'from-me');
        const who = document.createElement('span');
        who.className = 'who';
        who.textContent = message.senderName || (message.senderKind === 'ai' ? '望' : '夜鸢');
        const body = document.createElement('div');
        if (message.interaction && INTERACTIONS[message.interaction]) {
          body.textContent = `${INTERACTIONS[message.interaction].icon} ${message.content || INTERACTIONS[message.interaction].label}`;
        } else {
          body.textContent = message.content || '';
        }
        const meta = document.createElement('span');
        meta.className = 'meta';
        meta.textContent = formatTime(message.mediaTimeMs);
        node.append(who, body, meta);
        messagesEl.append(node);
      }
    }
    if (scroll || nearBottom) messagesEl.scrollTop = messagesEl.scrollHeight;
  }

  function renderControls() {
    const active = Boolean(activeRoom);
    remoteMain.classList.toggle('chatHidden', !active);
    idlePanel.hidden = active;
    controlPanel.hidden = !active;
    if (!active) {
      roomTitleEl.textContent = '等待房间…';
      playButton.textContent = '播放';
      openRoomButton.disabled = actionBusy;
      openRoomButton.textContent = actionBusy ? '正在开房…' : '开房放映';
      return;
    }
    roomTitleEl.textContent = `${media?.title || activeRoom.mediaTitle || '当前影片'} · 房间 ${activeRoom.id.slice(0, 8)}`;
    const playing = activeRoom.playbackState === 'playing';
    playButton.textContent = playing ? '暂停' : '播放';
    playButton.setAttribute('aria-label', playing ? '暂停' : '播放');
    const position = estimatePosition();
    currentTimeEl.textContent = formatTime(position);
    totalTimeEl.textContent = durationMs > 0 ? formatTime(durationMs) : '--:--';
    progressRange.disabled = !(durationMs > 0);
    progressRange.max = String(Math.max(1, durationMs || 1));
    if (!dragging) progressRange.value = String(Math.min(Math.round(position), durationMs || position || 1));
    for (const button of interactionButtons) button.disabled = !interactionsEnabled || actionBusy;
    openRoomButton.disabled = actionBusy;
    sendButton.disabled = actionBusy;
    endRoomButton.disabled = actionBusy;
  }

  async function refreshViewerName() {
    try {
      const profile = await fetchJson('/api/participants/viewer');
      viewerName = profile?.name || profile?.displayName || 'user';
    } catch { /* fall back to user */ }
  }

  async function refreshInteractionSettings(force = false) {
    if (!force && Date.now() - lastInteractionsCheck < 3500) return;
    lastInteractionsCheck = Date.now();
    try {
      const setting = await fetchJson('/api/interaction-settings');
      interactionsEnabled = Boolean(setting?.enabled);
    } catch {
      interactionsEnabled = false;
    }
  }

  async function loadFilms() {
    try {
      const payload = await fetchJson('/api/media');
      films = (payload.items || []).filter((item) => item.compatibilityStatus === 'ready' || item.remote);
      for (const item of payload.items || []) mediaCache.set(item.id, item);
      const previous = filmSelect.value;
      filmSelect.replaceChildren();
      if (!films.length) {
        const option = document.createElement('option');
        option.value = '';
        option.textContent = '片库暂无可用影片';
        filmSelect.append(option);
        openRoomButton.disabled = true;
        return;
      }
      for (const item of films) {
        const option = document.createElement('option');
        option.value = item.id;
        option.textContent = item.title || item.id;
        filmSelect.append(option);
      }
      if (films.some((item) => item.id === previous)) filmSelect.value = previous;
      openRoomButton.disabled = false;
    } catch (error) {
      setStatus('读取片库失败：' + (error?.message || String(error)), true);
    }
  }

  async function refreshActiveMedia() {
    if (!activeRoom) {
      media = null;
      durationMs = 0;
      return;
    }
    let item = mediaCache.get(activeRoom.mediaId);
    if (!item) {
      const payload = await fetchJson('/api/media');
      for (const entry of payload.items || []) mediaCache.set(entry.id, entry);
      item = mediaCache.get(activeRoom.mediaId);
    }
    media = item || null;
    durationMs = Number(media?.durationMs) || 0;
  }

  async function pollMessages(room) {
    if (!room || !activeRoom || activeRoom.id !== room.id) return;
    const payload = await fetchJson(`/api/rooms/${encodeURIComponent(room.id)}/messages`);
    if (!activeRoom || activeRoom.id !== room.id) return;
    const list = Array.isArray(payload.messages) ? payload.messages : [];
    const byId = new Map(messages.map((message) => [message.id, message]));
    for (const message of list) byId.set(message.id, message);
    const merged = [...byId.values()].sort((a, b) => (Number(a.id) || 0) - (Number(b.id) || 0));
    const changed = merged.length !== messages.length || merged.some((message, index) => message.id !== messages[index]?.id);
    messages = merged;
    if (changed) renderMessages();
  }

  async function poll() {
    if (pollBusy) return;
    pollBusy = true;
    try {
      const payload = await fetchJson('/api/rooms');
      const room = payload.activeRoom || (payload.rooms || []).find((entry) => entry.status === 'active') || null;
      await refreshInteractionSettings();
      if (!room) {
        if (activeRoom) {
          activeRoom = null;
          media = null;
          durationMs = 0;
          messages = [];
          renderMessages({ scroll: true });
        }
        renderControls();
        if (!filmsLoaded) {
          filmsLoaded = true;
          await loadFilms();
        }
        return;
      }
      const changed = activeRoom?.id !== room.id || activeRoom?.mediaId !== room.mediaId;
      activeRoom = room;
      roomStateAt = Date.now();
      if (changed) {
        media = null;
        durationMs = 0;
        messages = [];
        renderMessages({ scroll: true });
        await refreshActiveMedia();
        await pollMessages(room);
      } else {
        if (!media || media.id !== room.mediaId) await refreshActiveMedia();
        await pollMessages(room);
      }
      renderControls();
    } catch (error) {
      setStatus('连接影院失败：' + (error?.message || String(error)), true);
      if (!activeRoom) {
        idlePanel.hidden = false;
        controlPanel.hidden = true;
        remoteMain.classList.add('chatHidden');
      }
    } finally {
      pollBusy = false;
    }
  }

  async function postPlayback(patch) {
    if (!activeRoom || actionBusy) return;
    actionBusy = true;
    try {
      const payload = await fetchJson(`/api/rooms/${encodeURIComponent(activeRoom.id)}/playback`, {
        method: 'POST',
        body: JSON.stringify(patch)
      });
      activeRoom = payload.room;
      roomStateAt = Date.now();
      setStatus('');
      renderControls();
    } catch (error) {
      setStatus('控制失败：' + (error?.message || String(error)), true);
    } finally {
      actionBusy = false;
      renderControls();
    }
  }

  async function togglePlay() {
    if (!activeRoom) return;
    const playing = activeRoom.playbackState === 'playing';
    const mediaTimeMs = Math.round(estimatePosition());
    await postPlayback({ mediaTimeMs, playbackState: playing ? 'paused' : 'playing', seeked: false });
  }

  async function seekTo(ms) {
    if (!activeRoom) return;
    let target = Math.max(0, Math.round(ms));
    if (durationMs > 0) target = Math.min(target, durationMs);
    await postPlayback({ mediaTimeMs: target, playbackState: activeRoom.playbackState, seeked: true });
  }

  async function sendMessage(content, interaction = null) {
    const cleanContent = String(content || '').trim();
    if (!activeRoom || !cleanContent || actionBusy) return;
    if (interaction && !interactionsEnabled) return;
    actionBusy = true;
    renderControls();
    try {
      const payload = await fetchJson(`/api/rooms/${encodeURIComponent(activeRoom.id)}/messages`, {
        method: 'POST',
        body: JSON.stringify({
          senderName: viewerName,
          senderKind: 'user',
          content: cleanContent,
          ...(interaction ? { interaction } : {}),
          mediaTimeMs: Math.round(estimatePosition())
        })
      });
      const message = payload.message;
      if (message && !messages.some((entry) => entry.id === message.id)) {
        messages.push(message);
        renderMessages({ scroll: true });
      }
      setStatus('');
    } catch (error) {
      setStatus('发送失败：' + (error?.message || String(error)), true);
    } finally {
      actionBusy = false;
      renderControls();
    }
  }

  openRoomButton.addEventListener('click', async () => {
    const mediaId = filmSelect.value;
    if (!mediaId || actionBusy) return;
    actionBusy = true;
    renderControls();
    try {
      const payload = await fetchJson('/api/rooms/open', {
        method: 'POST',
        body: JSON.stringify({ mediaId })
      });
      activeRoom = payload.room;
      roomStateAt = Date.now();
      media = null;
      durationMs = 0;
      messages = [];
      renderMessages({ scroll: true });
      await refreshActiveMedia();
      await pollMessages(activeRoom);
      if (activeRoom && activeRoom.playbackState !== 'playing') {
        try {
          const started = await fetchJson(`/api/rooms/${encodeURIComponent(activeRoom.id)}/playback`, {
            method: 'POST',
            body: JSON.stringify({ mediaTimeMs: Number(activeRoom.lastPositionMs) || 0, playbackState: 'playing', seeked: false })
          });
          activeRoom = started.room;
          roomStateAt = Date.now();
        } catch { /* user can press play manually */ }
      }
      setStatus('');
      renderControls();
    } catch (error) {
      setStatus('开房失败：' + (error?.message || String(error)), true);
    } finally {
      actionBusy = false;
      renderControls();
    }
  });

  playButton.addEventListener('click', () => { void togglePlay(); });
  backButton.addEventListener('click', () => { void seekTo(estimatePosition() - 10000); });
  forwardButton.addEventListener('click', () => { void seekTo(estimatePosition() + 10000); });
  progressRange.addEventListener('input', () => {
    dragging = true;
    currentTimeEl.textContent = formatTime(Number(progressRange.value));
  });
  progressRange.addEventListener('change', () => {
    dragging = false;
    void seekTo(Number(progressRange.value));
  });
  endRoomButton.addEventListener('click', async () => {
    if (!activeRoom || actionBusy) return;
    if (!window.confirm('确定要结束当前房间吗？大屏会停止放映。')) return;
    actionBusy = true;
    try {
      await fetchJson(`/api/rooms/${encodeURIComponent(activeRoom.id)}/end`, {
        method: 'POST',
        body: JSON.stringify({ mediaTimeMs: Math.round(estimatePosition()) })
      });
      activeRoom = null;
      media = null;
      durationMs = 0;
      messages = [];
      renderMessages({ scroll: true });
      renderControls();
      void poll();
    } catch (error) {
      setStatus('结束房间失败：' + (error?.message || String(error)), true);
    } finally {
      actionBusy = false;
      renderControls();
    }
  });

  for (const button of interactionButtons) {
    button.addEventListener('click', () => {
      const kind = button.dataset.interaction;
      const item = INTERACTIONS[kind];
      if (!item || !interactionsEnabled) return;
      void sendMessage(item.label, kind);
    });
  }

  composer.addEventListener('submit', (event) => {
    event.preventDefault();
    const content = messageInput.value;
    if (!content.trim()) return;
    messageInput.value = '';
    void sendMessage(content);
  });
  messageInput.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
      event.preventDefault();
      composer.requestSubmit();
    }
  });

  setInterval(() => {
    if (!activeRoom) return;
    renderControls();
  }, 250);
  setInterval(() => { if (!pollBusy) void poll(); }, 800);
  void refreshViewerName();
  void refreshInteractionSettings(true);
  void poll();
})();
