// 夸克 MP4 直链的 Range 转发与探测。
import { Readable } from 'node:stream';
import { createPatchTransform } from './mp4-audio-tracks.mjs';

const BROWSER_USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36';

export function quarkUpstreamHeaders(source, extra = {}) {
  return {
    'User-Agent': BROWSER_USER_AGENT,
    Referer: 'https://pan.quark.cn/list',
    Cookie: source.cookie,
    ...extra
  };
}

export async function probeQuarkStream(source, { fetchImpl = globalThis.fetch, timeoutMs = 8000 } = {}) {
  let response;
  try {
    response = await fetchImpl(source.streamUrl, {
      method: 'HEAD',
      headers: quarkUpstreamHeaders(source),
      redirect: 'follow',
      signal: AbortSignal.timeout(timeoutMs)
    });
  } catch (error) {
    throw new Error('无法连接夸克播放地址：' + (error?.message || String(error)));
  }
  await response.body?.cancel?.();
  if (!response.ok) throw new Error(`夸克播放地址不可用（HTTP ${response.status}）。请在夸克页面重新同步。`);
  const size = Number(response.headers.get('content-length'));
  return {
    size: Number.isSafeInteger(size) && size > 0 ? size : null,
    contentType: response.headers.get('content-type') || 'video/mp4'
  };
}

function writeText(response, statusCode, message) {
  if (response.headersSent) {
    response.destroy();
    return;
  }
  const body = Buffer.from(message, 'utf8');
  response.writeHead(statusCode, {
    'content-type': 'text/plain; charset=utf-8',
    'content-length': body.length,
    'cache-control': 'no-store'
  });
  response.end(body);
}

export async function proxyQuarkStream(request, response, source, { fetchImpl = globalThis.fetch, patches = [] } = {}) {
  const controller = new AbortController();
  const abort = () => {
    controller.abort();
    if (!response.writableEnded && !response.destroyed) response.destroy();
  };
  request.on('aborted', abort);
  request.on('error', abort);
  response.on('error', abort);
  response.on('close', () => { if (!response.writableEnded) abort(); });
  const extra = {};
  if (request.headers.range) extra.Range = request.headers.range;
  if (request.headers['if-range']) extra['If-Range'] = request.headers['if-range'];
  let upstream;
  try {
    upstream = await fetchImpl(source.streamUrl, {
      method: request.method === 'HEAD' ? 'HEAD' : 'GET',
      headers: quarkUpstreamHeaders(source, extra),
      redirect: 'follow',
      signal: controller.signal
    });
  } catch (error) {
    if (error?.name === 'AbortError') return;
    writeText(response, 502, '无法连接夸克播放地址，请检查网络后重试。');
    return;
  }
  if (![200, 206, 416].includes(upstream.status)) {
    await upstream.body?.cancel?.();
    const expired = [401, 403, 404, 410, 412].includes(upstream.status);
    writeText(response, expired ? 410 : 502, expired
      ? '夸克播放地址已过期，请在夸克 Chrome 页面重新同步。'
      : `夸克播放地址返回 HTTP ${upstream.status}。`);
    return;
  }
  const headers = { 'cache-control': 'private, no-store' };
  for (const name of ['content-type', 'content-length', 'content-range', 'accept-ranges', 'etag', 'last-modified']) {
    const value = upstream.headers.get(name);
    if (value) headers[name] = value;
  }
  if (!headers['accept-ranges']) headers['accept-ranges'] = 'bytes';
  let rangeStart = 0;
  if (upstream.status === 206) {
    const match = /^bytes (\d+)-/.exec(upstream.headers.get('content-range') || '');
    if (match) rangeStart = Number(match[1]);
  }
  response.writeHead(upstream.status, headers);
  if (request.method === 'HEAD' || !upstream.body) {
    await upstream.body?.cancel?.();
    response.end();
    return;
  }
  const body = Readable.fromWeb(upstream.body);
  const patcher = Array.isArray(patches) && patches.length ? createPatchTransform(rangeStart, patches) : null;
  body.on('error', (error) => {
    if (!response.destroyed) response.destroy(error);
  });
  patcher?.on('error', (error) => {
    if (!response.destroyed) response.destroy(error);
  });
  response.on('close', () => {
    if (!body.destroyed) body.destroy();
    if (patcher && !patcher.destroyed) patcher.destroy();
  });
  if (patcher) {
    body.pipe(patcher).pipe(response);
  } else {
    body.pipe(response);
  }
}
