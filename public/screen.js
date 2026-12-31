// 大屏放映端：只负责播放、字幕、弹幕和互动；播放控制来自房间状态（手机遥控端）。
// 它会把实际播放头回报给房间，用来给手机端显示进度。本机打开时还会顺便承担陪看采集。
(() => {
  const video = document.getElementById('screenVideo');
  const subtitleLayer = document.getElementById('subtitleLayer');
  const danmakuLayer = document.getElementById('danmakuLayer');
  const interactionLayer = document.getElementById('interactionLayer');
  const titleEl = document.getElementById('screenTitle');
  const statusEl = document.getElementById('statusText');
  const idleOverlay = document.getElementById('idleOverlay');
  const startOverlay = document.getElementById('startOverlay');
  const topBar = document.getElementById('topBar');
  const audioSelect = document.getElementById('screenAudioSelect');
  const fullscreenButton = document.getElementById('screenFullscreenButton');
  const soloExitButton = document.getElementById('soloExitButton');
  const soloFilmSelect = document.getElementById('soloFilmSelect');
  const soloPlayButton = document.getElementById('soloPlayButton');
  const isLocalHost = ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(location.hostname);
  const INTERACTIONS = {
    popcorn: { icon: '🍿', verb: '递来一桶爆米花' },
    cola: { icon: '🥤', verb: '递来一杯可乐' },
    cheers: { icon: '🥂', verb: '轻轻碰杯，一起看下去' }
  };
  const LANGUAGE_NAMES = {
    eng: '英语', chi: '中文', zho: '中文', zh: '中文', cmn: '国语', yue: '粤语',
    jpn: '日语', kor: '韩语', fra: '法语', fre: '法语', spa: '西班牙语', deu: '德语',
    ger: '德语', ita: '意大利语', rus: '俄语', por: '葡萄牙语', tha: '泰语'
  };

  let activeRoom = null;
  let loadedRoomId = null;
  let media = null;
  let appliedSeekVersion = null;
  let pendingSeekMs = null;
  let applyingSeek = false;
  let pollBusy = false;
  let lastMessageId = 0;
  let messageBaselineReady = false;
  let audioTracks = [];
  let selectedAudio = 0;
  let subtitleCues = [];
  let subtitleTrackToken = 0;
  let lastSubtitleText = '';
  let lastReportAt = 0;
  let lastCaptureAt = 0;
  let captureBusy = false;
  let laneIndex = 0;
  let controlsHideTimer = null;
  let appliedFullscreenCommandId = null;
  let soloMode = false;
  let soloState = null;
  let appliedSoloSeekVersion = null;
  let appliedSoloStateVersion = null;
  let lastSoloReportAt = 0;
  let soloStartBusy = false;
  let soloFilms = [];
  let soloFilmsLoaded = false;
  let soloFilmsLoading = false;
  let soloFilmsRetryAt = 0;
  const captureCanvas = document.createElement('canvas');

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

  function streamUrlWithAudio(streamUrl, index) {
    try {
      const url = new URL(streamUrl, location.origin);
      url.searchParams.set('audio', String(index));
      return url.pathname + url.search;
    } catch {
      return streamUrl;
    }
  }

  function showControlsBriefly() {
    topBar.classList.remove('auto-hidden');
    if (controlsHideTimer) clearTimeout(controlsHideTimer);
    if (!video.paused) {
      controlsHideTimer = setTimeout(() => {
        if (startOverlay.hidden && idleOverlay.hidden) topBar.classList.add('auto-hidden');
      }, 4500);
    }
  }

  document.addEventListener('pointermove', showControlsBriefly);
  document.addEventListener('pointerdown', showControlsBriefly);

  // ---- subtitles ----
  function parseVtt(text) {
    const cues = [];
    const lines = String(text || '').replace(/\r\n?/g, '\n').split('\n');
    let index = 0;
    const timeToMs = (value) => {
      const match = /(?:(\d+):)?(\d{1,2}):(\d{2})(?:[.,](\d{1,3}))?/.exec(value.trim());
      if (!match) return null;
      const hours = Number(match[1] || 0);
      const minutes = Number(match[2]);
      const seconds = Number(match[3]);
      const ms = Number((match[4] || '0').padEnd(3, '0').slice(0, 3));
      return ((hours * 60 + minutes) * 60 + seconds) * 1000 + ms;
    };
    while (index < lines.length) {
      const line = lines[index].trim();
      if (!line) { index += 1; continue; }
      if (line.startsWith('WEBVTT') || line.startsWith('NOTE') || line.startsWith('STYLE')) { index += 1; continue; }
      const timeLine = line.includes('-->') ? line : lines[index + 1]?.trim();
      if (!timeLine || !timeLine.includes('-->')) { index += 1; continue; }
      const [left, right] = timeLine.split('-->');
      const startMs = timeToMs(left);
      const endMs = timeToMs((right || '').trim().split(/\s+/)[0]);
      if (startMs === null || endMs === null) { index += 1; continue; }
      if (timeLine === line) index += 1; else index += 2;
      const textLines = [];
      while (index < lines.length && lines[index].trim()) {
        textLines.push(lines[index].replace(/<[^>]+>/g, '').trim());
        index += 1;
      }
      const cueText = textLines.filter(Boolean).join('\n');
      if (cueText) cues.push({ startMs, endMs, text: cueText });
    }
    cues.sort((a, b) => a.startMs - b.startMs);
    return cues;
  }

  function renderSubtitles() {
    const timeMs = Math.round((Number(video.currentTime) || 0) * 1000);
    const active = subtitleCues.filter((cue) => timeMs >= cue.startMs && timeMs < cue.endMs);
    const text = active.map((cue) => cue.text).join('\n');
    if (text === lastSubtitleText) return;
    lastSubtitleText = text;
    subtitleLayer.replaceChildren();
    if (!text) return;
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      const node = document.createElement('div');
      node.className = 'subtitle-line';
      node.textContent = line;
      subtitleLayer.append(node);
    }
  }

  async function setupSubtitles(item) {
    const token = ++subtitleTrackToken;
    subtitleCues = [];
    lastSubtitleText = '';
    subtitleLayer.replaceChildren();
    if (!item) return;
    const tracks = Array.isArray(item.subtitleTracks) ? item.subtitleTracks : [];
    const track = tracks.find((entry) => entry.default) || tracks[0];
    if (!track?.url) return;
    try {
      const response = await fetch(track.url, { headers: { accept: 'text/vtt' } });
      if (!response.ok) return;
      const text = await response.text();
      if (token !== subtitleTrackToken) return;
      subtitleCues = parseVtt(text);
    } catch { /* subtitle failure never stops playback */ }
  }

  // ---- danmaku and interactions ----
  function spawnDanmaku(message) {
    if (!message || message.interaction) return;
    const node = document.createElement('div');
    node.className = `danmaku ${message.senderKind === 'ai' ? 'from-ai' : 'from-user'}`;
    const sender = document.createElement('b');
    sender.textContent = `${message.senderName || (message.senderKind === 'ai' ? '望' : '夜鸢')}:`;
    const text = document.createElement('span');
    text.textContent = message.content || '';
    node.append(sender, text);
    node.style.top = `${5 + (laneIndex % 6) * 11}%`;
    laneIndex += 1;
    const length = String(message.content || '').length;
    node.style.animationDuration = `${Math.min(16, Math.max(9, 9 + length * 0.08))}s`;
    node.addEventListener('animationend', () => node.remove(), { once: true });
    danmakuLayer.append(node);
    while (danmakuLayer.childElementCount > 40) danmakuLayer.firstElementChild?.remove();
  }

  function showInteraction(message) {
    const item = INTERACTIONS[message.interaction];
    if (!item) return;
    const effect = document.createElement('div');
    effect.className = 'interaction-effect';
    const icon = document.createElement('span');
    icon.className = 'interaction-icon';
    icon.textContent = item.icon;
    const caption = document.createElement('span');
    caption.className = 'interaction-caption';
    caption.textContent = `${message.senderName || (message.senderKind === 'ai' ? '望' : '夜鸢')} · ${item.verb}`;
    effect.append(icon, caption);
    interactionLayer.replaceChildren(effect);
    setTimeout(() => effect.remove(), 2500);
  }

  function presentMessage(message) {
    if (message.interaction) showInteraction(message);
    else spawnDanmaku(message);
  }

  async function initializeMessages(roomId) {
    const payload = await fetchJson(`/api/rooms/${encodeURIComponent(roomId)}/messages`);
    if (loadedRoomId !== roomId) return;
    const list = Array.isArray(payload.messages) ? payload.messages : [];
    lastMessageId = list.reduce((max, message) => Math.max(max, Number(message.id) || 0), 0);
    messageBaselineReady = true;
  }

  async function pollMessages(room) {
    if (!room || room.id !== loadedRoomId || !messageBaselineReady) return;
    const payload = await fetchJson(`/api/rooms/${encodeURIComponent(room.id)}/messages`);
    if (loadedRoomId !== room.id) return;
    const list = Array.isArray(payload.messages) ? payload.messages : [];
    for (const message of list) {
      const id = Number(message.id) || 0;
      if (id <= lastMessageId) continue;
      lastMessageId = id;
      presentMessage(message);
    }
  }

  // ---- audio tracks ----
  function audioLabel(track, index, duplicates) {
    const raw = String(track.language || '').toLowerCase();
    const language = LANGUAGE_NAMES[raw] || (raw && raw !== 'und' ? raw.toUpperCase() : '');
    const channels = Number(track.channels);
    const layout = channels === 6 ? '5.1' : channels === 2 ? '立体声' : channels === 1 ? '单声道' : channels > 0 ? `${channels} 声道` : '';
    let label = language || `音轨 ${index + 1}`;
    if (layout) label += ` · ${layout}`;
    if (duplicates > 1) label += ` · #${index + 1}`;
    return label;
  }

  async function loadAudioTracks(item) {
    audioSelect.hidden = true;
    audioSelect.replaceChildren();
    audioTracks = [];
    try {
      const payload = await fetchJson(`/api/media/${encodeURIComponent(item.id)}/audio-tracks`);
      if (media?.id !== item.id) return;
      audioTracks = Array.isArray(payload.tracks) ? payload.tracks : [];
      if (audioTracks.length <= 1) return;
      const bases = audioTracks.map((track, index) => audioLabel(track, index, 1));
      const counts = new Map();
      for (const base of bases) counts.set(base, (counts.get(base) || 0) + 1);
      audioTracks.forEach((track, index) => {
        const option = document.createElement('option');
        option.value = String(index);
        option.textContent = audioLabel(track, index, counts.get(bases[index]) || 1);
        audioSelect.append(option);
      });
      selectedAudio = Math.min(Math.max(0, selectedAudio), audioTracks.length - 1);
      audioSelect.value = String(selectedAudio);
      audioSelect.hidden = false;
    } catch { /* keep default track */ }
  }

  function changeAudioTrack(index) {
    if (!media) return;
    const selected = Math.min(Math.max(0, Number(index) || 0), Math.max(0, audioTracks.length - 1));
    selectedAudio = selected;
    try { localStorage.setItem('owc-audio-track:' + media.id, String(selected)); } catch { /* ignore */ }
    const resumeMs = Math.round((Number(video.currentTime) || 0) * 1000);
    const resumeSoloPlayback = soloMode && !video.paused;
    applyingSeek = true;
    pendingSeekMs = resumeMs;
    appliedSeekVersion = activeRoom?.seekVersion ?? appliedSeekVersion;
    video.src = streamUrlWithAudio(media.streamUrl, selected);
    video.load();
    audioSelect.value = String(selected);
    if (resumeSoloPlayback) video.play().catch(() => { startOverlay.hidden = false; });
  }

  audioSelect.addEventListener('change', () => changeAudioTrack(audioSelect.value));

  // ---- solo playback (no room) ----
  function resetOverlayLayers() {
    subtitleTrackToken += 1;
    subtitleCues = [];
    lastSubtitleText = '';
    subtitleLayer.replaceChildren();
    danmakuLayer.replaceChildren();
    interactionLayer.replaceChildren();
    messageBaselineReady = false;
    lastMessageId = 0;
  }

  async function ensureSoloFilms() {
    if (soloFilmsLoaded || soloFilmsLoading) return;
    if (Date.now() < soloFilmsRetryAt) return;
    soloFilmsLoading = true;
    try {
      const payload = await fetchJson('/api/media');
      soloFilms = (payload.items || []).filter((item) => item.compatibilityStatus === 'ready' || item.remote);
      soloFilmSelect.replaceChildren();
      if (!soloFilms.length) {
        const option = document.createElement('option');
        option.value = '';
        option.textContent = '片库暂无可用影片';
        soloFilmSelect.append(option);
        soloPlayButton.disabled = true;
      } else {
        for (const item of soloFilms) {
          const option = document.createElement('option');
          option.value = item.id;
          option.textContent = item.title || item.id;
          soloFilmSelect.append(option);
        }
        soloPlayButton.disabled = false;
      }
      soloFilmsLoaded = true;
    } catch {
      soloFilmsRetryAt = Date.now() + 5000;
    } finally {
      soloFilmsLoading = false;
    }
  }

  async function enterSoloMedia(solo) {
    const payload = await fetchJson('/api/media');
    const item = (payload.items || []).find((entry) => entry.id === solo.mediaId);
    if (!item) {
      soloMode = false;
      media = null;
      setStatus('当前单人放映的影片不在片库中。', true);
      return;
    }
    soloMode = true;
    activeRoom = null;
    loadedRoomId = null;
    media = item;
    soloState = solo;
    appliedSoloSeekVersion = solo.seekVersion;
    appliedSoloStateVersion = solo.stateVersion;
    pendingSeekMs = Math.max(0, Number(solo.lastPositionMs) || 0);
    applyingSeek = true;
    resetOverlayLayers();
    titleEl.textContent = item.title || solo.mediaTitle || '';
    idleOverlay.hidden = true;
    startOverlay.hidden = true;
    soloExitButton.hidden = false;
    video.controls = false;
    let stored = 0;
    try {
      const raw = Number(localStorage.getItem('owc-audio-track:' + item.id));
      if (Number.isInteger(raw) && raw >= 0) stored = raw;
    } catch { /* ignore */ }
    selectedAudio = stored;
    audioTracks = [];
    audioSelect.hidden = true;
    audioSelect.replaceChildren();
    void setupSubtitles(item);
    void loadAudioTracks(item);
    video.pause();
    video.src = streamUrlWithAudio(item.streamUrl, selectedAudio);
    video.load();
    setStatus('配对放映中 · 可由手机遥控端控制进度');
  }

  function clearSoloLocal({ showIdle = true } = {}) {
    soloMode = false;
    soloState = null;
    activeRoom = null;
    loadedRoomId = null;
    media = null;
    appliedSoloSeekVersion = null;
    appliedSoloStateVersion = null;
    appliedSeekVersion = null;
    pendingSeekMs = null;
    applyingSeek = false;
    resetOverlayLayers();
    video.pause();
    video.removeAttribute('src');
    video.load();
    video.controls = false;
    audioTracks = [];
    audioSelect.replaceChildren();
    audioSelect.hidden = true;
    soloExitButton.hidden = true;
    titleEl.textContent = '等待配对或开房…';
    setStatus('');
    if (showIdle) {
      startOverlay.hidden = true;
      idleOverlay.hidden = false;
      void ensureSoloFilms();
    }
  }

  function applySoloState(solo) {
    if (!soloMode || !media || media.id !== solo.mediaId) return;
    soloState = solo;
    const targetMs = Math.max(0, Number(solo.lastPositionMs) || 0);
    const playing = solo.playbackState === 'playing';
    if (appliedSoloSeekVersion === null) appliedSoloSeekVersion = solo.seekVersion;
    if (solo.seekVersion !== appliedSoloSeekVersion) {
      appliedSoloSeekVersion = solo.seekVersion;
      applyingSeek = true;
      pendingSeekMs = targetMs;
      if (video.readyState >= 1 && !video.seeking) applyPendingSeek();
    }
    appliedSoloStateVersion = solo.stateVersion;
    if (playing) {
      if (video.paused && video.readyState >= 1) {
        video.play().then(() => { startOverlay.hidden = true; showControlsBriefly(); })
          .catch(() => { startOverlay.hidden = false; });
      }
    } else if (!video.paused) {
      video.pause();
    }
    showControlsBriefly();
  }

  async function reportSoloPlayback({ force = false } = {}) {
    if (!soloMode || !soloState || !media || video.readyState < 1 || video.seeking || applyingSeek) return;
    if (!force && video.paused) return;
    const now = Date.now();
    if (!force && now - lastSoloReportAt < 1800) return;
    lastSoloReportAt = now;
    try {
      const payload = await fetchJson('/api/solo/playback', {
        method: 'POST',
        body: JSON.stringify({
          mediaTimeMs: Math.max(0, Math.round((Number(video.currentTime) || 0) * 1000)),
          playbackState: video.paused ? 'paused' : 'playing',
          seeked: false,
          client: 'screen',
          stateVersion: appliedSoloStateVersion
        })
      });
      if (payload?.accepted && payload.solo) {
        appliedSoloStateVersion = payload.solo.stateVersion;
        if (soloState) soloState = { ...soloState, ...payload.solo };
      }
    } catch { /* the next phone poll will reconcile */ }
  }

  async function startSolo(item) {
    if (!item || soloStartBusy) return;
    soloStartBusy = true;
    soloPlayButton.disabled = true;
    try {
      const payload = await fetchJson('/api/solo/start', {
        method: 'POST',
        body: JSON.stringify({ mediaId: item.id, playbackState: 'playing' })
      });
      soloState = payload.solo;
      await enterSoloMedia(payload.solo);
      applySoloState(payload.solo);
    } catch (error) {
      setStatus('开始单人放映失败：' + (error?.message || String(error)), true);
    } finally {
      soloStartBusy = false;
      soloPlayButton.disabled = false;
    }
  }

  // ---- room/media sync ----
  async function loadMediaForRoom(room) {
    const payload = await fetchJson('/api/media');
    const item = (payload.items || []).find((entry) => entry.id === room.mediaId);
    if (!item) {
      setStatus('当前房间的影片不在片库中。', true);
      media = null;
      return;
    }
    media = item;
    soloMode = false;
    soloState = null;
    appliedSoloSeekVersion = null;
    appliedSoloStateVersion = null;
    soloExitButton.hidden = true;
    video.controls = false;
    titleEl.textContent = item.title || room.mediaTitle || '';
    idleOverlay.hidden = true;
    startOverlay.hidden = true;
    subtitleCues = [];
    lastSubtitleText = '';
    subtitleLayer.replaceChildren();
    void setupSubtitles(item);
    let stored = 0;
    try {
      const raw = Number(localStorage.getItem('owc-audio-track:' + item.id));
      if (Number.isInteger(raw) && raw >= 0) stored = raw;
    } catch { /* ignore */ }
    selectedAudio = stored;
    audioTracks = [];
    audioSelect.hidden = true;
    void loadAudioTracks(item);
    video.pause();
    appliedSeekVersion = room.seekVersion;
    pendingSeekMs = Math.max(0, Number(room.lastPositionMs) || 0);
    applyingSeek = true;
    video.src = streamUrlWithAudio(item.streamUrl, selectedAudio);
    video.load();
    setStatus('');
  }

  function applyPendingSeek() {
    if (pendingSeekMs === null) return;
    const targetMs = Math.max(0, Number(pendingSeekMs) || 0);
    pendingSeekMs = null;
    try {
      const limit = Number.isFinite(video.duration) && video.duration > 0 ? Math.max(0, video.duration - 0.2) : targetMs / 1000;
      const next = Math.min(targetMs / 1000, limit);
      if (Math.abs((Number(video.currentTime) || 0) - next) < 0.05) {
        applyingSeek = false;
        return;
      }
      video.currentTime = next;
    } catch {
      applyingSeek = false;
    }
  }

  function applyRoomState(room) {
    if (!media) return;
    const targetMs = Math.max(0, Number(room.lastPositionMs) || 0);
    const playing = room.playbackState === 'playing';
    if (appliedSeekVersion === null) appliedSeekVersion = room.seekVersion;
    const seekChanged = room.seekVersion !== appliedSeekVersion;
    if (seekChanged) {
      appliedSeekVersion = room.seekVersion;
      applyingSeek = true;
      pendingSeekMs = targetMs;
      if (video.readyState >= 1 && !video.seeking) applyPendingSeek();
    } else if (!applyingSeek && video.readyState >= 1 && !video.seeking) {
      const currentMs = Math.round((Number(video.currentTime) || 0) * 1000);
      if (Math.abs(currentMs - targetMs) > 2500) {
        applyingSeek = true;
        pendingSeekMs = targetMs;
        applyPendingSeek();
      }
    }
    if (playing) {
      if (video.paused && video.readyState >= 1) {
        video.play().then(() => { startOverlay.hidden = true; showControlsBriefly(); })
          .catch(() => { startOverlay.hidden = false; });
      }
    } else if (!video.paused) {
      video.pause();
    }
    showControlsBriefly();
  }

  async function reportPlayback() {
    if (!activeRoom || !media || video.readyState < 1 || video.seeking || applyingSeek) return;
    const desiredPaused = activeRoom.playbackState !== 'playing';
    if (video.paused !== desiredPaused) return;
    const now = Date.now();
    if (now - lastReportAt < 1800) return;
    lastReportAt = now;
    try {
      await fetchJson(`/api/rooms/${encodeURIComponent(activeRoom.id)}/playback`, {
        method: 'POST',
        body: JSON.stringify({
          mediaTimeMs: Math.max(0, Math.round((Number(video.currentTime) || 0) * 1000)),
          playbackState: video.paused ? 'paused' : 'playing',
          seeked: false
        })
      });
    } catch { /* next poll will reconcile */ }
  }

  async function captureLocalFrame() {
    if (!isLocalHost || !activeRoom || !media) return;
    if (captureBusy || video.readyState < 2 || !video.videoWidth || !video.videoHeight) return;
    if (Date.now() - lastCaptureAt < 7500) return;
    lastCaptureAt = Date.now();
    try {
      captureBusy = true;
      const scale = Math.min(1, 480 / video.videoHeight);
      const width = Math.max(2, Math.round(video.videoWidth * scale));
      const height = Math.max(2, Math.round(video.videoHeight * scale));
      captureCanvas.width = width;
      captureCanvas.height = height;
      const context = captureCanvas.getContext('2d');
      if (!context) return;
      context.drawImage(video, 0, 0, width, height);
      const image = captureCanvas.toDataURL('image/jpeg', 0.72);
      await fetchJson(`/api/rooms/${encodeURIComponent(activeRoom.id)}/evidence-frame`, {
        method: 'POST',
        body: JSON.stringify({ mediaTimeMs: Math.max(0, Math.round((Number(video.currentTime) || 0) * 1000)), image })
      });
    } catch { /* evidence capture is best effort */ } finally {
      captureBusy = false;
    }
  }

  async function reportFullscreenState() {
    try {
      await fetchJson('/api/screen/fullscreen-state', {
        method: 'POST',
        body: JSON.stringify({ fullscreen: Boolean(document.fullscreenElement) })
      });
    } catch { /* the phone will keep the last known state */ }
  }

  async function applyFullscreenCommand(action) {
    try {
      if (action === 'exit') {
        if (document.fullscreenElement) await document.exitFullscreen();
      } else if (action === 'enter') {
        if (!document.fullscreenElement) await document.documentElement.requestFullscreen();
      }
      setStatus('');
    } catch {
      if (action === 'enter') {
        setStatus('浏览器阻止了远程全屏，请在大屏页面点一下右上角的「全屏」。', true);
        showControlsBriefly();
      }
    }
  }

  function handleScreenCommand(screen) {
    const command = screen?.command;
    if (!command || command.id === appliedFullscreenCommandId) return;
    appliedFullscreenCommandId = command.id;
    void applyFullscreenCommand(command.action);
  }

  async function poll() {
    if (pollBusy) return;
    pollBusy = true;
    try {
      const payload = await fetchJson('/api/rooms');
      handleScreenCommand(payload.screen);
      const room = payload.activeRoom || (payload.rooms || []).find((entry) => entry.status === 'active') || null;
      const nextSolo = payload.solo || null;
      if (!room) {
        activeRoom = null;
        loadedRoomId = null;
        if (nextSolo) {
          if (!soloMode || media?.id !== nextSolo.mediaId) {
            resetOverlayLayers();
            await enterSoloMedia(nextSolo);
          }
          if (soloMode && media?.id === nextSolo.mediaId) applySoloState(nextSolo);
          return;
        }
        if (soloMode) clearSoloLocal({ showIdle: false });
        if (media || audioTracks.length) {
          media = null;
          resetOverlayLayers();
          video.pause();
          video.removeAttribute('src');
          video.load();
          video.controls = false;
          audioTracks = [];
          audioSelect.replaceChildren();
          audioSelect.hidden = true;
          soloExitButton.hidden = true;
          titleEl.textContent = '等待配对或开房…';
          idleOverlay.hidden = false;
          startOverlay.hidden = true;
          setStatus('');
        } else if (idleOverlay.hidden) {
          idleOverlay.hidden = false;
          titleEl.textContent = '等待配对或开房…';
        }
        void ensureSoloFilms();
        return;
      }
      if (soloMode) clearSoloLocal({ showIdle: false });
      soloState = null;
      appliedSoloSeekVersion = null;
      appliedSoloStateVersion = null;
      const previousMediaId = media?.id || null;
      const roomChanged = room.id !== loadedRoomId || room.mediaId !== previousMediaId;
      activeRoom = room;
      if (roomChanged) {
        loadedRoomId = room.id;
        lastMessageId = 0;
        messageBaselineReady = false;
        await loadMediaForRoom(room);
        if (loadedRoomId === room.id) await initializeMessages(room.id);
      } else {
        applyRoomState(room);
      }
      if (messageBaselineReady) await pollMessages(room);
      if (media) await captureLocalFrame();
    } catch (error) {
      setStatus('连接影院失败：' + (error?.message || String(error)), true);
    } finally {
      pollBusy = false;
    }
  }

  video.addEventListener('loadedmetadata', () => {
    if (pendingSeekMs !== null) {
      applyingSeek = true;
      applyPendingSeek();
    }
    const wantPlaying = activeRoom ? activeRoom.playbackState === 'playing' : soloState?.playbackState === 'playing';
    if (wantPlaying) {
      video.play().then(() => { startOverlay.hidden = true; }).catch(() => { startOverlay.hidden = false; });
    }
  });
  video.addEventListener('seeked', () => {
    applyingSeek = false;
    pendingSeekMs = null;
    const wantPlaying = activeRoom ? activeRoom.playbackState === 'playing' : soloState?.playbackState === 'playing';
    if (wantPlaying && video.paused) {
      video.play().then(() => { startOverlay.hidden = true; }).catch(() => { startOverlay.hidden = false; });
    }
    if (isLocalHost) void captureLocalFrame();
    if (soloMode) void reportSoloPlayback({ force: true });
  });
  video.addEventListener('error', () => {
    if (!media) return;
    setStatus('视频加载失败，请检查片源或稍后重试。', true);
  });
  video.addEventListener('timeupdate', () => {
    if (isLocalHost && activeRoom && media && !video.paused) void captureLocalFrame();
  });

  startOverlay.addEventListener('click', () => {
    startOverlay.hidden = true;
    video.play().catch(() => { startOverlay.hidden = false; });
  });
  video.addEventListener('play', () => {
    showControlsBriefly();
    if (soloMode) void reportSoloPlayback({ force: true });
  });
  video.addEventListener('pause', () => {
    if (soloMode) void reportSoloPlayback({ force: true });
  });
  soloPlayButton.addEventListener('click', () => {
    const item = soloFilms.find((entry) => entry.id === soloFilmSelect.value);
    if (!item) return;
    void startSolo(item);
  });
  soloExitButton.addEventListener('click', async () => {
    try { await fetchJson('/api/solo/stop', { method: 'POST', body: '{}' }); } catch { /* local reset below */ }
    clearSoloLocal({ showIdle: true });
  });
  fullscreenButton.addEventListener('click', async () => {
    try {
      if (document.fullscreenElement) await document.exitFullscreen();
      else if (document.documentElement.requestFullscreen) await document.documentElement.requestFullscreen();
      else if (video.webkitEnterFullscreen) video.webkitEnterFullscreen();
    } catch { /* iPad Safari may not allow element fullscreen */ }
    fullscreenButton.blur();
  });
  document.addEventListener('fullscreenchange', () => { void reportFullscreenState(); });
  void reportFullscreenState();

  setInterval(() => { if (media) renderSubtitles(); }, 200);
  setInterval(() => { void reportPlayback(); }, 2000);
  setInterval(() => { if (soloMode) void reportSoloPlayback(); }, 2000);
  setInterval(() => { if (!pollBusy) void poll(); }, 900);
  void poll();
})();
