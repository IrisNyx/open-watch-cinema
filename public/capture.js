// 本机陪看采集页：只读跟随当前活动房间的播放进度，静音播放并定时提交 480p 截图。
// 不上报 playback，不修改房间状态；画面证据仍由本机 /api/rooms/:id/evidence-frame 接收。
(() => {
  const video = document.getElementById('captureVideo');
  const statusEl = document.getElementById('status');
  const roomInfoEl = document.getElementById('roomInfo');
  const syncInfoEl = document.getElementById('syncInfo');
  const captureInfoEl = document.getElementById('captureInfo');
  const canvas = document.createElement('canvas');
  const state = {
    roomId: null,
    mediaId: null,
    mediaTitle: '',
    seekVersion: null,
    pollBusy: false,
    captureBusy: false,
    playing: false,
    lastPositionMs: 0
  };

  function setStatus(text, error = false) {
    statusEl.textContent = text;
    statusEl.classList.toggle('error', error);
  }

  function formatClock(ms) {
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

  async function loadMedia(item) {
    const itemId = item.id;
    const streamUrl = item.streamUrl || `/api/media/${encodeURIComponent(itemId)}/stream`;
    video.pause();
    state.mediaId = itemId;
    state.mediaTitle = item.title || itemId;
    state.seekVersion = null;
    state.lastPositionMs = 0;
    video.src = streamUrl;
    video.load();
    setStatus(`已载入《${state.mediaTitle}》，等待房间进度…`);
  }

  function syncVideo(room) {
    const target = Math.max(0, Number(room.lastPositionMs) || 0);
    const seekChanged = state.seekVersion !== null && state.seekVersion !== room.seekVersion;
    state.seekVersion = room.seekVersion;
    state.lastPositionMs = target;
    state.playing = room.playbackState === 'playing';
    if (video.readyState < 1) return;
    const currentMs = Math.round((Number(video.currentTime) || 0) * 1000);
    const driftMs = currentMs - target;
    if (seekChanged || Math.abs(driftMs) > 2500) {
      const next = video.duration > 0 ? Math.min(target / 1000, video.duration) : target / 1000;
      if (Math.abs(video.currentTime - next) > 0.35) video.currentTime = next;
    }
    if (state.playing) {
      if (video.paused) {
        video.play().catch(() => setStatus('浏览器阻止了自动播放，请点击本页面任意处恢复。', true));
      }
    } else if (!video.paused) {
      video.pause();
    }
    syncInfoEl.textContent = `${state.playing ? '跟随播放' : '跟随暂停'} · 房间 ${formatClock(target)} · 本机 ${formatClock(currentMs)} · 漂移 ${(driftMs / 1000).toFixed(1)}s`;
  }

  async function poll() {
    if (state.pollBusy) return;
    state.pollBusy = true;
    try {
      const payload = await fetchJson('/api/rooms');
      const room = (payload.rooms || []).find((entry) => entry.status === 'active');
      if (!room) {
        if (state.roomId) {
          state.roomId = null;
          video.pause();
          roomInfoEl.textContent = '—';
          syncInfoEl.textContent = '—';
        }
        setStatus('未连接：当前没有活动房间。单独看片不会触发陪看截图，请先在影院或手机遥控端开房。');
        return;
      }
      if (state.roomId !== room.id) {
        state.roomId = room.id;
        state.seekVersion = null;
        setStatus('已发现活动房间。');
      }
      roomInfoEl.textContent = `${room.mediaTitle || room.mediaId} · ${room.id.slice(0, 8)}`;
      if (state.mediaId !== room.mediaId) {
        const media = await fetchJson('/api/media');
        const item = (media.items || []).find((entry) => entry.id === room.mediaId);
        if (!item) {
          setStatus('当前房间的影片不在片库中。', true);
          return;
        }
        await loadMedia(item);
      }
      syncVideo(room);
      setStatus('采集运行中：静音跟随房间，不上报播放进度。');
    } catch (error) {
      setStatus('采集连接失败：' + (error?.message || String(error)), true);
    } finally {
      state.pollBusy = false;
    }
  }

  async function captureFrame() {
    if (state.captureBusy || !state.roomId || !state.mediaId) return;
    if (video.readyState < 2 || !video.videoWidth || !video.videoHeight) return;
    try {
      state.captureBusy = true;
      const scale = Math.min(1, 480 / video.videoHeight);
      const width = Math.max(2, Math.round(video.videoWidth * scale));
      const height = Math.max(2, Math.round(video.videoHeight * scale));
      canvas.width = width;
      canvas.height = height;
      const context = canvas.getContext('2d');
      if (!context) return;
      context.drawImage(video, 0, 0, width, height);
      const image = canvas.toDataURL('image/jpeg', 0.72);
      const mediaTimeMs = Math.max(0, Math.round((Number(video.currentTime) || 0) * 1000));
      await fetchJson(`/api/rooms/${encodeURIComponent(state.roomId)}/evidence-frame`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ mediaTimeMs, image })
      });
      captureInfoEl.textContent = `${new Date().toLocaleTimeString()} · ${formatClock(mediaTimeMs)} · ${Math.round(image.length / 1024)} KB`;
    } catch (error) {
      captureInfoEl.textContent = '截图失败：' + (error?.message || String(error));
    } finally {
      state.captureBusy = false;
    }
  }

  let lastAutoCaptureAt = 0;
  function maybeAutoCapture() {
    if (Date.now() - lastAutoCaptureAt < 7500) return;
    lastAutoCaptureAt = Date.now();
    void captureFrame();
  }

  video.addEventListener('loadedmetadata', () => { setStatus('视频已就绪。'); });
  video.addEventListener('error', () => {
    const code = video.error?.code || 'unknown';
    setStatus(`视频加载失败（code ${code}）。请确认影院服务正常、片源仍可用。`, true);
  });
  video.addEventListener('seeked', () => {
    if (state.roomId) setTimeout(() => void captureFrame(), 250);
  });
  // 后台标签页的定时器可能被浏览器降频；播放时用 timeupdate 兜底保持约 8 秒一次的截图。
  video.addEventListener('timeupdate', () => {
    if (state.roomId && state.playing && !video.paused) maybeAutoCapture();
  });
  document.addEventListener('click', () => {
    if (state.playing && video.paused) video.play().catch(() => {});
  });

  setInterval(() => void poll(), 1000);
  setInterval(() => void maybeAutoCapture(), 8000);
  void poll();
})();
