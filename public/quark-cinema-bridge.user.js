// ==UserScript==
// @name         夸克网盘 → Open Watch Cinema 桥接
// @namespace    open-watch-cinema
// @version      0.1.0
// @description  把 Chrome 里夸克网盘正在播放的视频同步到本机影院（只在本机传输，不经过第三方）
// @match        https://pan.quark.cn/*
// @grant        GM_xmlhttpRequest
// @connect      127.0.0.1
// @connect      localhost
// @run-at       document-idle
// ==/UserScript==
(() => {
  'use strict';

  const CINEMA_URL = 'http://127.0.0.1:4182/api/quark/register';
  const VIDEO_EXTENSION = /\.(?:mkv|mp4|m4v|mov|webm|avi|ts)$/i;
  let statusNode = null;
  let statusTimer = null;
  let lastSignature = '';
  let cachedTitleFid = '';
  let cachedTitle = '';
  let retryAfter = 0;
  let sending = false;
  let boundVideo = null;

  function videoPageFid() {
    const match = location.hash.match(/#\/video\/([A-Za-z0-9_-]+)/);
    return match ? match[1] : '';
  }

  function findVideo() {
    return document.querySelector('video');
  }

  function findTitle(fid, video) {
    if (cachedTitleFid === fid && cachedTitle) return cachedTitle;
    let found = '';
    const candidates = [...document.querySelectorAll('h1, h2, [title], [class*="title"], [class*="name"]')];
    for (const node of candidates) {
      const text = (node.getAttribute?.('title') || node.textContent || '').trim();
      if (text && text.length <= 240 && VIDEO_EXTENSION.test(text)) { found = text; break; }
    }
    if (!found) {
      const lines = String(document.body?.innerText || '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
      found = lines.find((value) => value.length <= 240 && VIDEO_EXTENSION.test(value)) || '';
    }
    if (!found) found = video?.getAttribute('title') || `夸克视频 ${fid.slice(0, 8)}`;
    cachedTitleFid = fid;
    cachedTitle = found;
    return found;
  }

  function findPuusCookie() {
    const match = document.cookie.match(/(?:^|;\s*)__puus=([^;]+)/);
    return match ? `__puus=${match[1]}` : '';
  }

  function ensureStatus() {
    if (statusNode) return statusNode;
    statusNode = document.createElement('button');
    statusNode.type = 'button';
    statusNode.style.cssText = [
      'position:fixed', 'right:18px', 'bottom:18px', 'z-index:2147483647',
      'max-width:340px', 'padding:8px 12px', 'border:1px solid rgba(120,180,240,.45)',
      'border-radius:10px', 'background:rgba(16,24,38,.9)', 'color:#e8f2ff',
      'font:12px/1.45 system-ui,-apple-system,"Segoe UI",sans-serif',
      'box-shadow:0 8px 24px rgba(0,0,0,.35)', 'cursor:pointer', 'text-align:left',
      'backdrop-filter:blur(8px)'
    ].join(';');
    statusNode.title = '点击重新同步到本机影院';
    statusNode.addEventListener('click', () => {
      lastSignature = '';
      retryAfter = 0;
      tick();
    });
    document.documentElement.append(statusNode);
    return statusNode;
  }

  function setStatus(text, tone = 'info', timeout = 0) {
    const node = ensureStatus();
    node.textContent = text;
    node.style.borderColor = tone === 'error'
      ? 'rgba(240,120,120,.65)'
      : tone === 'ok' ? 'rgba(120,220,160,.6)' : 'rgba(120,180,240,.45)';
    node.style.color = tone === 'error' ? '#ffd7d7' : tone === 'ok' ? '#d8ffe9' : '#e8f2ff';
    clearTimeout(statusTimer);
    if (timeout > 0) statusTimer = setTimeout(() => node.remove(), timeout);
    if (!node.isConnected) document.documentElement.append(node);
  }

  function removeStatus() {
    clearTimeout(statusTimer);
    statusNode?.remove();
  }

  function sendToCinema(payload) {
    return new Promise((resolve, reject) => {
      GM_xmlhttpRequest({
        method: 'POST',
        url: CINEMA_URL,
        headers: { 'Content-Type': 'application/json' },
        data: JSON.stringify(payload),
        timeout: 20000,
        onload(response) {
          let body = null;
          try { body = JSON.parse(response.responseText || '{}'); } catch { /* ignored */ }
          if (response.status >= 200 && response.status < 300 && body?.ok) resolve(body);
          else reject(new Error(body?.error || `影院返回 HTTP ${response.status}`));
        },
        onerror() { reject(new Error('影院没有启动或无法连接（http://127.0.0.1:4182）')); },
        ontimeout() { reject(new Error('同步影院超时')); }
      });
    });
  }

  async function tick() {
    if (sending || Date.now() < retryAfter) return;
    const fid = videoPageFid();
    if (!fid) { removeStatus(); lastSignature = ''; return; }
    const video = findVideo();
    if (!video) return;
    const streamUrl = video.currentSrc || video.src || '';
    if (!streamUrl || !/^https:\/\//.test(streamUrl)) {
      setStatus('夸克视频还在加载，稍后自动同步到影院…', 'info');
      return;
    }
    const cookie = findPuusCookie();
    if (!cookie) {
      setStatus('未找到夸克登录 cookie（__puus），请确认已登录夸克网盘。', 'error');
      return;
    }
    const title = findTitle(fid, video);
    const durationMs = Number.isFinite(video.duration) && video.duration > 0 ? Math.round(video.duration * 1000) : undefined;
    const signature = [fid, streamUrl, cookie, title, durationMs || 0].join('|');
    if (signature === lastSignature) return;
    sending = true;
    setStatus('正在同步到本机影院…', 'info');
    try {
      const result = await sendToCinema({
        fid,
        title,
        streamUrl,
        cookie,
        durationMs,
        width: video.videoWidth || undefined,
        height: video.videoHeight || undefined,
        pageUrl: location.href
      });
      lastSignature = signature;
      setStatus('已同步到影院：' + (result.media?.title || title), 'ok', 6000);
    } catch (error) {
      retryAfter = Date.now() + 10000;
      setStatus('同步影院失败：' + (error?.message || String(error)) + '（点击重试）', 'error');
    } finally {
      sending = false;
    }
  }

  function bindVideoEvents() {
    const video = findVideo();
    if (!video || video === boundVideo) return;
    boundVideo = video;
    for (const event of ['loadedmetadata', 'canplay', 'play', 'durationchange']) {
      video.addEventListener(event, () => { lastSignature = ''; void tick(); });
    }
  }

  const timer = setInterval(() => {
    bindVideoEvents();
    void tick();
  }, 1200);
  window.addEventListener('hashchange', () => { lastSignature = ''; cachedTitleFid = ''; void tick(); });
  window.addEventListener('popstate', () => { lastSignature = ''; cachedTitleFid = ''; void tick(); });
  window.addEventListener('beforeunload', () => clearInterval(timer), { once: true });
  bindVideoEvents();
  void tick();
})();
