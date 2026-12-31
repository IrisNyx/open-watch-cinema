// 手机遥控端：控制大屏配对放映（单人）或已开的房间，并查看聊天和往期消息。
(() => {
  const roomTitleEl = document.getElementById('roomTitle');
  const statusEl = document.getElementById('status');
  const previewBanner = document.getElementById('previewBanner');
  const idlePanel = document.getElementById('idlePanel');
  const controlPanel = document.getElementById('controlPanel');
  const filmSelect = document.getElementById('filmSelect');
  const pairButton = document.getElementById('pairButton');
  const openRoomButton = document.getElementById('openRoomButton');
  const progressRange = document.getElementById('progressRange');
  const currentTimeEl = document.getElementById('currentTime');
  const totalTimeEl = document.getElementById('totalTime');
  const backButton = document.getElementById('backButton');
  const playButton = document.getElementById('playButton');
  const forwardButton = document.getElementById('forwardButton');
  const screenFullscreenButton = document.getElementById('screenFullscreenButton');
  const endRoomButton = document.getElementById('endRoomButton');
  const bringWangButton = document.getElementById('bringWangButton');
  const interactionRow = document.getElementById('interactionRow');
  const interactionButtons = Array.from(document.querySelectorAll('[data-interaction]'));
  const historyBar = document.getElementById('historyBar');
  const historySelect = document.getElementById('historySelect');
  const messagesEl = document.getElementById('messageList');
  const composer = document.getElementById('composer');
  const composerBar = document.getElementById('composerBar');
  const messageInput = document.getElementById('messageInput');
  const sendButton = document.getElementById('sendButton');
  const libraryButton = document.getElementById('libraryButton');
  const settingsButton = document.getElementById('settingsButton');
  const libraryDialog = document.getElementById('libraryDialog');
  const libraryNotice = document.getElementById('libraryNotice');
  const libraryList = document.getElementById('libraryList');
  const librarySearch = document.getElementById('librarySearch');
  const libraryCount = document.getElementById('libraryCount');
  const librarySelected = document.getElementById('librarySelected');
  const libraryPairButton = document.getElementById('libraryPairButton');
  const libraryRoomButton = document.getElementById('libraryRoomButton');
  const settingsDialog = document.getElementById('settingsDialog');
  const settingsViewerName = document.getElementById('settingsViewerName');
  const saveViewerName = document.getElementById('saveViewerName');
  const viewerNameStatus = document.getElementById('viewerNameStatus');
  const settingsInteractions = document.getElementById('settingsInteractions');
  const interactionStatus = document.getElementById('interactionStatus');
  const settingsThemeSelect = document.getElementById('settingsThemeSelect');
  const themeStatus = document.getElementById('themeStatus');
  const INTERACTIONS = {
    popcorn: { icon: '🍿', label: '递来一桶爆米花' },
    cola: { icon: '🥤', label: '递来一杯冰可乐' },
    cheers: { icon: '🥂', label: '轻轻碰杯，一起看下去' }
  };

  const PLAYBACK_ICONS = {
    play: 'M6 4Q6 2 8 3L21 11Q22 12 21 13L8 21Q6 22 6 20Z',
    pause: 'M6 4h3v16H6zM15 4h3v16h-3z',
    back: 'M8 2 3 6l5 4M3 6h10a8 8 0 1 1-7 12',
    next: 'M16 2l5 4-5 4m5-4H11a8 8 0 1 0 7 12'
  };

  function setPlaybackIcon(button, icon, label) {
    if (button.dataset.icon === icon) return;
    button.dataset.icon = icon;
    button.title = label;
    button.setAttribute('aria-label', label);
    button.innerHTML = `<svg aria-hidden="true" viewBox="0 0 24 24" width="21" height="21" stroke="currentColor" stroke-width="1.7" fill="none" stroke-linejoin="round" stroke-linecap="round"><path d="${PLAYBACK_ICONS[icon]}"/></svg>`;
  }

  function formatClock(ms) {
    const seconds = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
    const parts = [Math.floor(seconds / 60) % 60, seconds % 60];
    if (seconds >= 3600) parts.unshift(Math.floor(seconds / 3600));
    return parts.map((part) => String(part).padStart(2, '0')).join(':');
  }

  let activeRoom = null;
  let solo = null;
  let roomStateAt = 0;
  let media = null;
  let mediaCache = new Map();
  let durationMs = 0;
  let films = [];
  let filmsLoaded = false;
  let messages = [];
  let pastRooms = [];
  let historyRoomId = null;
  let historyLoadedRoomId = null;
  let historyMessages = [];
  let historySignature = null;
  let historyRequestToken = 0;
  let viewerName = 'user';
  let pollBusy = false;
  let actionBusy = false;
  let dragging = false;
  let interactionsEnabled = false;
  let lastInteractionsCheck = 0;
  let lastMessagesRenderKey = '';
  let previewMode = new URLSearchParams(location.search).get('preview') === 'room';
  let screenState = { fullscreen: false, command: null };
  let fullscreenPending = null;
  let fullscreenPendingAt = 0;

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

  function formatPastDate(value) {
    const date = new Date(value || 0);
    if (Number.isNaN(date.getTime())) return '—';
    const pad = (number) => String(number).padStart(2, '0');
    return `${date.getMonth() + 1}/${date.getDate()} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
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

  function currentPlayback() {
    return activeRoom || solo || null;
  }

  function estimatePosition() {
    const playback = currentPlayback();
    if (!playback) return 0;
    const base = Math.max(0, Number(playback.lastPositionMs) || 0);
    if (playback.playbackState !== 'playing') return base;
    let value = base + Math.max(0, Date.now() - roomStateAt);
    if (durationMs > 0) value = Math.min(value, durationMs);
    return value;
  }

  function renderMessages({ scroll = false } = {}) {
    const inRoom = Boolean(activeRoom);
    const list = inRoom ? messages : historyMessages;
    const viewKey = inRoom ? activeRoom.id : 'history:' + (historyRoomId || '');
    const key = viewKey + ':' + list.map((message) => `${message.id}:${message.content}`).join('|');
    if (!scroll && key === lastMessagesRenderKey) return;
    lastMessagesRenderKey = key;
    const nearBottom = messagesEl.scrollHeight - messagesEl.scrollTop - messagesEl.clientHeight < 140;
    messagesEl.replaceChildren();
    if (!list.length) {
      const empty = document.createElement('div');
      empty.className = 'sidebar-empty';
      const symbol = document.createElement('div');
      symbol.className = 'sidebar-history-symbol';
      symbol.setAttribute('aria-hidden', 'true');
      symbol.textContent = '◷';
      const title = document.createElement('p');
      title.className = 'sidebar-empty-title';
      const desc = document.createElement('p');
      desc.className = 'sidebar-empty-desc';
      if (inRoom) {
        title.textContent = '房间已开启，说第一句话吧。';
        desc.textContent = '把这一帧的心声，留在银幕旁。';
      } else if (historyRoomId && historyLoadedRoomId === historyRoomId) {
        title.textContent = '这场放映没有留下消息。';
        desc.textContent = '可以换一场往期放映看看。';
      } else if (pastRooms.length) {
        title.textContent = '目前你一个人在看';
        desc.textContent = '选择上方往期放映查看以前的消息记录。';
      } else {
        title.textContent = '目前你一个人在看';
        desc.textContent = '还没有往期消息记录。';
      }
      empty.append(symbol, title, desc);
      messagesEl.append(empty);
    } else {
      for (const message of list) {
        const kind = message.senderKind === 'ai' ? 'ai' : 'user';
        const interaction = message.interaction && INTERACTIONS[message.interaction] ? INTERACTIONS[message.interaction] : null;
        const item = document.createElement('article');
        item.className = `message-item sender-${kind}`;
        if (interaction) item.classList.add('interaction-card');
        const header = document.createElement('div');
        const sender = document.createElement('strong');
        sender.textContent = message.senderName || (kind === 'ai' ? '望' : '夜鸢');
        const time = document.createElement('button');
        time.type = 'button';
        time.textContent = formatTime(message.mediaTimeMs);
        time.title = '跳到这段影片';
        time.addEventListener('click', () => {
          if (currentPlayback()) void seekTo(Number(message.mediaTimeMs) || 0);
        });
        if (interaction) {
          const action = document.createElement('span');
          action.textContent = message.content || interaction.label;
          const icon = document.createElement('span');
          icon.textContent = interaction.icon;
          icon.setAttribute('aria-hidden', 'true');
          header.append(sender, action, icon, time);
          item.append(header);
        } else {
          header.append(sender, time);
          const content = document.createElement('p');
          content.textContent = message.content || '';
          item.append(header, content);
        }
        messagesEl.append(item);
      }
    }
    if (scroll || nearBottom) messagesEl.scrollTop = messagesEl.scrollHeight;
  }

  function renderHistoryOptions() {
    historySelect.replaceChildren();
    if (!pastRooms.length) {
      const option = document.createElement('option');
      option.value = '';
      option.textContent = '暂无往期记录';
      historySelect.append(option);
      historySelect.disabled = true;
      return;
    }
    historySelect.disabled = false;
    for (const room of pastRooms) {
      const option = document.createElement('option');
      option.value = room.id;
      option.textContent = `${formatPastDate(room.openedAt)} · ${room.mediaTitle || '未知影片'} · ${room.messageCount ?? 0} 条`;
      historySelect.append(option);
    }
    if (historyRoomId) historySelect.value = historyRoomId;
  }

  function syncPastRooms(rooms) {
    const ended = (rooms || [])
      .filter((room) => room.status === 'ended')
      .sort((a, b) => (new Date(b.openedAt || 0).getTime() || 0) - (new Date(a.openedAt || 0).getTime() || 0));
    const signature = ended.map((room) => `${room.id}:${room.messageCount ?? 0}:${room.openedAt || ''}`).join('|');
    if (signature === historySignature) {
      if (!historySelect.options.length) renderHistoryOptions();
      return;
    }
    historySignature = signature;
    pastRooms = ended;
    if (historyRoomId && !pastRooms.some((room) => room.id === historyRoomId)) {
      historyRoomId = null;
      historyLoadedRoomId = null;
      historyMessages = [];
      lastMessagesRenderKey = '';
    }
    if (!historyRoomId && pastRooms.length) {
      historyRoomId = pastRooms[0].id;
      historyLoadedRoomId = null;
      historyMessages = [];
      lastMessagesRenderKey = '';
    }
    renderHistoryOptions();
  }

  async function loadHistoryMessages(roomId) {
    if (!roomId) {
      historyMessages = [];
      historyLoadedRoomId = null;
      renderMessages();
      return;
    }
    const token = ++historyRequestToken;
    try {
      const payload = await fetchJson(`/api/rooms/${encodeURIComponent(roomId)}/messages`);
      if (token !== historyRequestToken || historyRoomId !== roomId) return;
      historyMessages = Array.isArray(payload.messages) ? payload.messages : [];
      historyLoadedRoomId = roomId;
      lastMessagesRenderKey = '';
      renderMessages();
    } catch (error) {
      if (token === historyRequestToken && historyRoomId === roomId) {
        historyLoadedRoomId = null;
        setStatus('读取往期消息失败：' + (error?.message || String(error)), true);
      }
    }
  }

  function updateStartButtons() {
    const noFilms = !films.length || !filmSelect.value;
    pairButton.disabled = actionBusy || noFilms;
    openRoomButton.disabled = actionBusy || noFilms;
    pairButton.textContent = actionBusy ? '正在配对…' : '配对放映（一个人看）';
    openRoomButton.textContent = actionBusy ? '正在开房…' : '开房（把望拉进来）';
  }

  function syncScreenState(screen) {
    screenState = {
      fullscreen: screen?.fullscreen === true,
      command: screen?.command || null
    };
    if (fullscreenPending) {
      const settled = fullscreenPending === 'enter' ? screenState.fullscreen : !screenState.fullscreen;
      if (settled) {
        fullscreenPending = null;
        setStatus('');
      } else if (Date.now() - fullscreenPendingAt > 5000) {
        fullscreenPending = null;
        setStatus('大屏没有响应全屏切换；如果浏览器限制自动全屏，请在大屏页面点一下「全屏」。', true);
      }
    }
  }

  function renderControls() {
    const inRoom = Boolean(activeRoom);
    const paired = Boolean(!inRoom && solo);
    const controlling = inRoom || paired;
    idlePanel.hidden = controlling;
    controlPanel.hidden = !controlling;
    interactionRow.hidden = !inRoom;
    composerBar.hidden = !inRoom;
    historyBar.hidden = inRoom;
    bringWangButton.hidden = !paired;
    if (!controlling) {
      roomTitleEl.textContent = '目前你一个人在看';
      setPlaybackIcon(playButton, 'play', '播放');
      updateStartButtons();
      sendButton.disabled = true;
      endRoomButton.disabled = true;
      return;
    }
    const playback = activeRoom || solo;
    roomTitleEl.textContent = inRoom
      ? `${media?.title || activeRoom.mediaTitle || '当前影片'} · 房间 ${activeRoom.id.slice(0, 8)}`
      : `${media?.title || solo.mediaTitle || '当前影片'} · 目前你一个人在看`;
    const playing = playback.playbackState === 'playing';
    setPlaybackIcon(playButton, playing ? 'pause' : 'play', playing ? '暂停' : '播放');
    const position = estimatePosition();
    currentTimeEl.textContent = formatClock(position);
    totalTimeEl.textContent = durationMs > 0 ? formatClock(durationMs) : '--:--';
    const progressMax = Math.max(1, durationMs || 1);
    progressRange.disabled = !(durationMs > 0) || actionBusy;
    progressRange.max = String(progressMax);
    if (!dragging) progressRange.value = String(Math.min(Math.round(position), progressMax));
    progressRange.style.setProperty('--level', (durationMs > 0 ? Math.min(100, Math.max(0, position / durationMs * 100)) : 0) + '%');
    for (const button of interactionButtons) button.disabled = !interactionsEnabled || actionBusy;
    sendButton.disabled = actionBusy;
    endRoomButton.disabled = actionBusy;
    endRoomButton.textContent = previewMode ? '退出开房界面预览' : (inRoom ? '结束房间' : '结束配对放映');
    endRoomButton.setAttribute('aria-label', previewMode ? '退出开房界面预览' : (inRoom ? '结束房间' : '结束配对放映'));
    screenFullscreenButton.disabled = actionBusy || fullscreenPending !== null;
    screenFullscreenButton.textContent = fullscreenPending === 'enter' ? '正在全屏…'
      : fullscreenPending === 'exit' ? '正在退出全屏…'
      : screenState.fullscreen ? '退出全屏' : '全屏';
    bringWangButton.disabled = actionBusy;
    pairButton.disabled = actionBusy;
    openRoomButton.disabled = actionBusy;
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

  function setLibraryNotice(text, error = false) {
    libraryNotice.textContent = text || '';
    libraryNotice.classList.toggle('error', Boolean(error));
  }

  function renderLibrarySheet() {
    const query = String(librarySearch.value || '').trim().toLowerCase();
    const visible = films.filter((item) => !query || String(item.title || item.id || '').toLowerCase().includes(query));
    const selectedId = filmSelect.value;
    const activeMediaId = activeRoom?.mediaId || solo?.mediaId || null;
    libraryCount.textContent = `${visible.length} 部影片`;
    libraryList.replaceChildren();
    if (!visible.length) {
      const empty = document.createElement('div');
      empty.className = 'empty-state';
      const strong = document.createElement('strong');
      strong.textContent = films.length ? '没有找到匹配的影片。' : '片库暂无可用影片。';
      const desc = document.createElement('p');
      desc.textContent = films.length ? '试试其他片名，或清空搜索。' : '请先在本机影院导入影片或同步夸克片源。';
      empty.append(strong, desc);
      libraryList.append(empty);
    }
    for (const item of visible) {
      const card = document.createElement('article');
      card.className = 'media-card' + (item.id === selectedId ? ' active' : '');
      const header = document.createElement('div');
      header.className = 'film-card-header';
      const play = document.createElement('button');
      play.type = 'button';
      play.className = 'media-play';
      const title = document.createElement('strong');
      title.textContent = item.title || item.id;
      title.title = item.title || item.id;
      const metadata = document.createElement('span');
      metadata.className = 'film-metadata';
      const details = document.createElement('small');
      const parts = [];
      if (Number(item.durationMs) > 0) parts.push(formatClock(item.durationMs));
      parts.push(item.remote ? '夸克在线' : (String(item.extension || '').replace('.', '').toUpperCase() || '本地片源'));
      if (Number(item.size) > 0) parts.push(`${(Number(item.size) / 1073741824).toFixed(1)} GB`);
      details.textContent = parts.join(' · ');
      const badge = document.createElement('span');
      badge.className = 'compatibility-badge';
      if (item.id === activeMediaId) {
        badge.classList.add('remote-state-badge');
        badge.textContent = activeRoom ? '当前房间' : '配对放映中';
      } else if (item.id === selectedId) {
        badge.classList.add('remote-state-badge');
        badge.textContent = '已选';
      } else {
        badge.classList.add(item.compatibilityStatus === 'ready' || item.remote ? 'status-ready' : 'status-prepared');
        badge.textContent = item.compatibilityStatus === 'ready' || item.remote ? '可播放' : (item.compatibilityStatus || '待准备');
      }
      metadata.append(details, badge);
      play.append(title, metadata);
      play.addEventListener('click', () => {
        if (activeRoom) {
          setLibraryNotice('请先结束当前房间，再切换影片。', true);
          return;
        }
        filmSelect.value = item.id;
        updateStartButtons();
        renderLibrarySheet();
      });
      header.append(play);
      card.append(header);
      libraryList.append(card);
    }
    const selected = films.find((item) => item.id === filmSelect.value);
    librarySelected.textContent = selected ? `已选：${selected.title || selected.id}` : '请选择一部影片';
    const disabled = !selected || Boolean(activeRoom) || actionBusy || previewMode;
    libraryPairButton.disabled = disabled;
    libraryRoomButton.disabled = disabled;
    if (previewMode) setLibraryNotice('开房界面预览中；不会真正开始放映或创建房间。');
    else if (activeRoom) setLibraryNotice('请先结束当前房间，再切换影片。', true);
    else if (solo) setLibraryNotice('正在配对放映；选另一部影片后点「配对放映」即可切换。');
    else setLibraryNotice('');
  }

  async function openLibrarySheet() {
    if (!libraryDialog.open) libraryDialog.showModal();
    setLibraryNotice('正在读取片库…');
    renderLibrarySheet();
    await loadFilms(true);
    if (libraryDialog.open) renderLibrarySheet();
  }

  async function loadFilms(force = false) {
    if (!force && filmsLoaded) return;
    try {
      const payload = await fetchJson('/api/media');
      films = (payload.items || []).filter((item) => item.compatibilityStatus === 'ready' || item.remote);
      for (const item of payload.items || []) mediaCache.set(item.id, item);
      filmsLoaded = true;
      const previous = filmSelect.value;
      filmSelect.replaceChildren();
      if (!films.length) {
        const option = document.createElement('option');
        option.value = '';
        option.textContent = '片库暂无可用影片';
        filmSelect.append(option);
        films = [];
        updateStartButtons();
        if (libraryDialog.open) renderLibrarySheet();
        return;
      }
      for (const item of films) {
        const option = document.createElement('option');
        option.value = item.id;
        option.textContent = item.title || item.id;
        filmSelect.append(option);
      }
      if (films.some((item) => item.id === previous)) filmSelect.value = previous;
      updateStartButtons();
      if (libraryDialog.open) renderLibrarySheet();
    } catch (error) {
      filmsLoaded = false;
      setStatus('读取片库失败：' + (error?.message || String(error)), true);
      if (libraryDialog.open) setLibraryNotice('读取片库失败：' + (error?.message || String(error)), true);
      updateStartButtons();
    }
  }

  async function refreshActiveMedia() {
    const mediaId = activeRoom?.mediaId || solo?.mediaId || null;
    if (!mediaId) {
      media = null;
      durationMs = 0;
      return;
    }
    let item = mediaCache.get(mediaId);
    if (!item) {
      const payload = await fetchJson('/api/media');
      for (const entry of payload.items || []) mediaCache.set(entry.id, entry);
      item = mediaCache.get(mediaId);
    }
    media = item || null;
    durationMs = Number(media?.durationMs) || 0;
  }

  async function loadRoomPreview() {
    previewBanner.hidden = false;
    try {
      const [roomsPayload, mediaPayload, profile] = await Promise.all([
        fetchJson('/api/rooms'),
        fetchJson('/api/media'),
        fetchJson('/api/participants/viewer').catch(() => null)
      ]);
      if (profile) viewerName = profile.name || profile.displayName || 'user';
      const items = (mediaPayload.items || []).filter((item) => item.compatibilityStatus === 'ready' || item.remote);
      for (const item of mediaPayload.items || []) mediaCache.set(item.id, item);
      films = items;
      filmsLoaded = true;
      const ended = (roomsPayload.rooms || [])
        .filter((room) => room.status === 'ended')
        .sort((a, b) => (new Date(b.openedAt || 0).getTime() || 0) - (new Date(a.openedAt || 0).getTime() || 0));
      const archive = ended[0] || null;
      let seedMessages = [];
      const mediaId = archive?.mediaId || items[0]?.id || '';
      const mediaTitle = archive?.mediaTitle || items[0]?.title || '预览影片';
      if (archive) {
        try {
          const payload = await fetchJson(`/api/rooms/${encodeURIComponent(archive.id)}/messages`);
          seedMessages = Array.isArray(payload.messages) ? payload.messages : [];
        } catch { seedMessages = []; }
      }
      if (!seedMessages.length) {
        seedMessages = [
          { id: 'preview-1', senderName: '望', senderKind: 'ai', content: '开房后，这里会显示房间里的聊天记录。', mediaTimeMs: 0 },
          { id: 'preview-2', senderName: viewerName, senderKind: 'user', content: '这是预览消息，不会写入影院记录。', mediaTimeMs: 12000 }
        ];
      }
      activeRoom = {
        ...(archive || {}),
        id: archive?.id || 'preview-room-0000',
        mediaId,
        mediaTitle,
        status: 'active',
        lastPositionMs: Number(archive?.lastPositionMs) || 0,
        playbackState: 'paused',
        seekVersion: 0
      };
      solo = null;
      messages = seedMessages;
      await refreshActiveMedia();
      renderMessages({ scroll: true });
      renderControls();
    } catch (error) {
      setStatus('预览加载失败：' + (error?.message || String(error)), true);
    }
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
      syncScreenState(payload.screen);
      const room = payload.activeRoom || (payload.rooms || []).find((entry) => entry.status === 'active') || null;
      const nextSolo = payload.solo || null;
      await refreshInteractionSettings();
      if (!room) {
        if (activeRoom) {
          activeRoom = null;
          media = null;
          durationMs = 0;
          messages = [];
          historyRoomId = null;
          historyLoadedRoomId = null;
          historyMessages = [];
          historySignature = null;
          lastMessagesRenderKey = '';
        }
        solo = nextSolo;
        if (solo) {
          roomStateAt = Date.now();
          if (!media || media.id !== solo.mediaId) await refreshActiveMedia();
        } else if (media) {
          media = null;
          durationMs = 0;
        }
        syncPastRooms(payload.rooms || []);
        if (historyRoomId && historyLoadedRoomId !== historyRoomId) await loadHistoryMessages(historyRoomId);
        else renderMessages();
        renderControls();
        if (!filmsLoaded) await loadFilms();
        else updateStartButtons();
        return;
      }
      solo = null;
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
      syncPastRooms(payload.rooms || []);
      renderMessages();
      renderControls();
    } catch (error) {
      setStatus('连接影院失败：' + (error?.message || String(error)), true);
      if (!activeRoom && !solo) renderControls();
    } finally {
      pollBusy = false;
    }
  }

  async function postPlayback(patch) {
    if (actionBusy || (!activeRoom && !solo)) return;
    if (previewMode) {
      activeRoom = {
        ...activeRoom,
        lastPositionMs: Math.max(0, Math.round(Number(patch.mediaTimeMs) || 0)),
        playbackState: patch.playbackState === 'playing' ? 'playing'
          : patch.playbackState === 'paused' ? 'paused' : activeRoom.playbackState
      };
      if (patch.seeked === true) activeRoom = { ...activeRoom, seekVersion: (activeRoom.seekVersion || 0) + 1 };
      roomStateAt = Date.now();
      setStatus('');
      renderControls();
      return;
    }
    actionBusy = true;
    try {
      if (activeRoom) {
        const payload = await fetchJson(`/api/rooms/${encodeURIComponent(activeRoom.id)}/playback`, {
          method: 'POST',
          body: JSON.stringify(patch)
        });
        activeRoom = payload.room;
      } else {
        const payload = await fetchJson('/api/solo/playback', {
          method: 'POST',
          body: JSON.stringify({ ...patch, client: 'remote' })
        });
        solo = payload.solo;
      }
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
    const playback = currentPlayback();
    if (!playback) return;
    const playing = playback.playbackState === 'playing';
    const mediaTimeMs = Math.round(estimatePosition());
    await postPlayback({ mediaTimeMs, playbackState: playing ? 'paused' : 'playing', seeked: false });
  }

  async function seekTo(ms) {
    const playback = currentPlayback();
    if (!playback) return;
    let target = Math.max(0, Math.round(ms));
    if (durationMs > 0) target = Math.min(target, durationMs);
    await postPlayback({ mediaTimeMs: target, playbackState: playback.playbackState, seeked: true });
  }

  async function sendMessage(content, interaction = null) {
    const cleanContent = String(content || '').trim();
    if (previewMode) {
      if (!cleanContent) return;
      messages.push({
        id: 'preview-' + Date.now(),
        senderName: viewerName,
        senderKind: 'user',
        content: cleanContent,
        ...(interaction ? { interaction } : {}),
        mediaTimeMs: Math.round(estimatePosition())
      });
      renderMessages({ scroll: true });
      return;
    }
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

  pairButton.addEventListener('click', async () => {
    const mediaId = filmSelect.value;
    if (!mediaId || actionBusy) return;
    actionBusy = true;
    renderControls();
    try {
      const payload = await fetchJson('/api/solo/start', {
        method: 'POST',
        body: JSON.stringify({ mediaId, playbackState: 'playing' })
      });
      activeRoom = null;
      solo = payload.solo;
      roomStateAt = Date.now();
      media = null;
      durationMs = 0;
      await refreshActiveMedia();
      setStatus('');
      renderControls();
    } catch (error) {
      setStatus('配对失败：' + (error?.message || String(error)), true);
    } finally {
      actionBusy = false;
      renderControls();
    }
  });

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
      solo = null;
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

  bringWangButton.addEventListener('click', async () => {
    if (!solo || actionBusy) return;
    const mediaId = solo.mediaId;
    const positionMs = Math.round(estimatePosition());
    actionBusy = true;
    renderControls();
    try {
      const opened = await fetchJson('/api/rooms/open', {
        method: 'POST',
        body: JSON.stringify({ mediaId })
      });
      activeRoom = opened.room;
      solo = null;
      roomStateAt = Date.now();
      media = null;
      durationMs = 0;
      messages = [];
      renderMessages({ scroll: true });
      await refreshActiveMedia();
      if (activeRoom && activeRoom.playbackState !== 'playing') {
        try {
          const started = await fetchJson(`/api/rooms/${encodeURIComponent(activeRoom.id)}/playback`, {
            method: 'POST',
            body: JSON.stringify({ mediaTimeMs: positionMs, playbackState: 'playing', seeked: false })
          });
          activeRoom = started.room;
          roomStateAt = Date.now();
        } catch { /* user can press play manually */ }
      }
      await pollMessages(activeRoom);
      setStatus('已开房，望可以加入了。');
      renderControls();
    } catch (error) {
      setStatus('开房失败：' + (error?.message || String(error)), true);
    } finally {
      actionBusy = false;
      renderControls();
    }
  });

  playButton.addEventListener('click', () => { void togglePlay(); });
  backButton.addEventListener('click', () => { void seekTo(estimatePosition() - 5000); });
  forwardButton.addEventListener('click', () => { void seekTo(estimatePosition() + 5000); });
  progressRange.addEventListener('input', () => {
    dragging = true;
    const value = Number(progressRange.value) || 0;
    currentTimeEl.textContent = formatClock(value);
    const max = Number(progressRange.max) || 1;
    progressRange.style.setProperty('--level', Math.min(100, Math.max(0, value / max * 100)) + '%');
  });
  progressRange.addEventListener('change', () => {
    dragging = false;
    void seekTo(Number(progressRange.value));
  });
  endRoomButton.addEventListener('click', async () => {
    if (previewMode) {
      previewMode = false;
      location.href = location.pathname;
      return;
    }
    if (actionBusy || (!activeRoom && !solo)) return;
    const endingRoom = Boolean(activeRoom);
    const prompt = endingRoom ? '确定要结束当前房间吗？大屏会停止放映。' : '确定要结束配对放映吗？大屏会停止播放。';
    if (!window.confirm(prompt)) return;
    actionBusy = true;
    renderControls();
    try {
      if (endingRoom) {
        await fetchJson(`/api/rooms/${encodeURIComponent(activeRoom.id)}/end`, {
          method: 'POST',
          body: JSON.stringify({ mediaTimeMs: Math.round(estimatePosition()) })
        });
        activeRoom = null;
        historyRoomId = null;
        historyLoadedRoomId = null;
        historyMessages = [];
        historySignature = null;
      } else {
        await fetchJson('/api/solo/stop', { method: 'POST', body: '{}' });
        solo = null;
      }
      media = null;
      durationMs = 0;
      messages = [];
      lastMessagesRenderKey = '';
      renderMessages();
      renderControls();
      void poll();
    } catch (error) {
      setStatus((endingRoom ? '结束房间失败：' : '结束配对放映失败：') + (error?.message || String(error)), true);
    } finally {
      actionBusy = false;
      renderControls();
    }
  });

  screenFullscreenButton.addEventListener('click', async () => {
    if (actionBusy || fullscreenPending) return;
    const action = screenState.fullscreen ? 'exit' : 'enter';
    fullscreenPending = action;
    fullscreenPendingAt = Date.now();
    setStatus('');
    renderControls();
    try {
      const payload = await fetchJson('/api/screen/fullscreen', {
        method: 'POST',
        body: JSON.stringify({ action })
      });
      if (payload?.screen) syncScreenState(payload.screen);
    } catch (error) {
      fullscreenPending = null;
      setStatus('全屏控制失败：' + (error?.message || String(error)), true);
    } finally {
      renderControls();
    }
  });

  historySelect.addEventListener('change', () => {
    if (!historySelect.value) return;
    historyRoomId = historySelect.value;
    historyLoadedRoomId = null;
    historyMessages = [];
    lastMessagesRenderKey = '';
    renderMessages();
    void loadHistoryMessages(historyRoomId);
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

  async function loadViewerNameSetting() {
    try {
      const profile = await fetchJson('/api/participants/viewer');
      settingsViewerName.value = profile?.name || profile?.displayName || '';
      viewerNameStatus.textContent = `当前名字：${profile?.displayName || 'user'}`;
      viewerNameStatus.classList.remove('error');
    } catch (error) {
      viewerNameStatus.textContent = '读取失败：' + (error?.message || String(error));
      viewerNameStatus.classList.add('error');
    }
  }

  async function loadInteractionSetting() {
    try {
      const setting = await fetchJson('/api/interaction-settings');
      interactionsEnabled = Boolean(setting?.enabled);
      settingsInteractions.checked = interactionsEnabled;
      interactionStatus.textContent = interactionsEnabled ? '互动已开启。' : '互动已关闭。';
      interactionStatus.classList.remove('error');
      renderControls();
    } catch (error) {
      interactionStatus.textContent = '读取失败：' + (error?.message || String(error));
      interactionStatus.classList.add('error');
    }
  }

  async function loadThemeSetting() {
    try {
      const payload = await fetchJson('/api/themes');
      const themes = Array.isArray(payload?.themes) ? payload.themes : [];
      settingsThemeSelect.replaceChildren();
      for (const theme of themes) {
        const option = document.createElement('option');
        option.value = theme.id;
        option.textContent = theme.id === 'default' ? '基础外观' : theme.name;
        settingsThemeSelect.append(option);
      }
      const active = themes.some((theme) => theme.id === payload?.activeThemeId) ? payload.activeThemeId : 'default';
      settingsThemeSelect.value = active;
      const current = themes.find((theme) => theme.id === active);
      themeStatus.textContent = `当前：${current?.name || '基础外观'}`;
      themeStatus.classList.remove('error');
    } catch (error) {
      themeStatus.textContent = '读取失败：' + (error?.message || String(error));
      themeStatus.classList.add('error');
    }
  }

  async function openSettingsSheet() {
    showRemoteSettingsPage('name');
    if (!settingsDialog.open) settingsDialog.showModal();
    viewerNameStatus.textContent = '正在读取…'; viewerNameStatus.classList.remove('error');
    interactionStatus.textContent = '正在读取…'; interactionStatus.classList.remove('error');
    themeStatus.textContent = '正在读取…'; themeStatus.classList.remove('error');
    await Promise.all([loadViewerNameSetting(), loadInteractionSetting(), loadThemeSetting()]);
  }

  function showRemoteSettingsPage(page) {
    for (const button of settingsDialog.querySelectorAll('[data-remote-settings-nav]')) {
      button.setAttribute('aria-pressed', String(button.dataset.remoteSettingsNav === page));
    }
    for (const section of settingsDialog.querySelectorAll('[data-remote-settings-page]')) {
      section.hidden = section.dataset.remoteSettingsPage !== page;
    }
  }

  libraryButton.addEventListener('click', () => { void openLibrarySheet(); });
  settingsButton.addEventListener('click', () => { void openSettingsSheet(); });
  librarySearch.addEventListener('input', renderLibrarySheet);
  for (const button of settingsDialog.querySelectorAll('[data-remote-settings-nav]')) {
    button.addEventListener('click', () => showRemoteSettingsPage(button.dataset.remoteSettingsNav));
  }
  for (const button of document.querySelectorAll('[data-close-sheet]')) {
    button.addEventListener('click', () => button.closest('dialog')?.close());
  }
  libraryPairButton.addEventListener('click', () => {
    if (activeRoom || actionBusy) return;
    libraryDialog.close();
    pairButton.click();
  });
  libraryRoomButton.addEventListener('click', () => {
    if (activeRoom || actionBusy) return;
    libraryDialog.close();
    openRoomButton.click();
  });
  saveViewerName.addEventListener('click', async () => {
    saveViewerName.disabled = true;
    viewerNameStatus.textContent = '正在保存…';
    viewerNameStatus.classList.remove('error');
    try {
      const profile = await fetchJson('/api/participants/viewer', {
        method: 'POST',
        body: JSON.stringify({ name: settingsViewerName.value.trim() })
      });
      viewerName = profile?.name || profile?.displayName || 'user';
      viewerNameStatus.textContent = `已保存：${profile?.displayName || viewerName}`;
    } catch (error) {
      viewerNameStatus.textContent = '保存失败：' + (error?.message || String(error));
      viewerNameStatus.classList.add('error');
    } finally {
      saveViewerName.disabled = false;
    }
  });
  settingsInteractions.addEventListener('change', async () => {
    const enabled = settingsInteractions.checked;
    settingsInteractions.disabled = true;
    interactionStatus.textContent = '正在保存…';
    interactionStatus.classList.remove('error');
    try {
      const setting = await fetchJson('/api/interaction-settings', {
        method: 'POST',
        body: JSON.stringify({ enabled })
      });
      interactionsEnabled = Boolean(setting?.enabled);
      settingsInteractions.checked = interactionsEnabled;
      interactionStatus.textContent = interactionsEnabled ? '互动已开启。' : '互动已关闭。';
      renderControls();
    } catch (error) {
      settingsInteractions.checked = !enabled;
      interactionStatus.textContent = '保存失败：' + (error?.message || String(error));
      interactionStatus.classList.add('error');
    } finally {
      settingsInteractions.disabled = false;
    }
  });
  settingsThemeSelect.addEventListener('change', async () => {
    const id = settingsThemeSelect.value;
    if (!id) return;
    settingsThemeSelect.disabled = true;
    themeStatus.textContent = '正在切换…';
    themeStatus.classList.remove('error');
    try {
      const payload = await fetchJson('/api/themes/select', {
        method: 'POST',
        body: JSON.stringify({ id })
      });
      const themes = Array.isArray(payload?.themes) ? payload.themes : [];
      const active = themes.find((theme) => theme.id === payload?.activeThemeId);
      themeStatus.textContent = `已切换到：${active?.name || (payload?.activeThemeId === 'default' ? '基础外观' : payload?.activeThemeId)}`;
    } catch (error) {
      themeStatus.textContent = '切换失败：' + (error?.message || String(error));
      themeStatus.classList.add('error');
      void loadThemeSetting();
    } finally {
      settingsThemeSelect.disabled = false;
    }
  });

  setInterval(() => {
    if (!activeRoom && !solo) return;
    renderControls();
  }, 250);
  setInterval(() => { if (!pollBusy && !previewMode) void poll(); }, 800);
  setPlaybackIcon(playButton, 'play', '播放');
  setPlaybackIcon(backButton, 'back', '后退 5 秒');
  setPlaybackIcon(forwardButton, 'next', '前进 5 秒');
  void refreshViewerName();
  void refreshInteractionSettings(true);
  renderMessages();
  renderControls();
  if (previewMode) void loadRoomPreview();
  else void poll();
})();
