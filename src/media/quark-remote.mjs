// 夸克网盘远程片源注册表。
//
// Chrome 里的夸克播放器会把当前视频解析成一个带签名的 MP4 直链；
// 直链约 10 小时过期，所以本地只把 fid 当作影片身份，把最近的直链和
// __puus cookie 缓存到本机 JSON 文件里，由影院后端代转发 Range 请求。
// cookie 和直链都不进入公开 API，也不会写进小本本或发给模型。
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

const STORE_VERSION = 1;
const FID_PATTERN = /^[A-Za-z0-9_-]{8,128}$/;
const QUARK_HOST_PATTERN = /^(?:[a-z0-9-]+\.)*quark\.cn$/i;
const VIDEO_EXTENSION = /\.(?:mkv|mp4|m4v|mov|webm|avi|ts)$/i;
const MAX_TITLE = 180;

export function normalizeQuarkFid(value) {
  if (typeof value !== 'string') throw new TypeError('缺少夸克文件 ID（fid）。');
  const fid = value.trim();
  if (!FID_PATTERN.test(fid)) throw new TypeError('夸克文件 ID 无效。');
  return fid;
}

export function quarkMediaId(fid) {
  return createHash('sha256').update('quark:' + normalizeQuarkFid(fid)).digest('hex').slice(0, 24);
}

export function normalizeQuarkStreamUrl(value) {
  if (typeof value !== 'string' || !value.trim()) throw new TypeError('缺少夸克播放地址。');
  let parsed;
  try {
    parsed = new URL(value.trim());
  } catch {
    throw new TypeError('夸克播放地址无效。');
  }
  if (parsed.protocol !== 'https:' || !QUARK_HOST_PATTERN.test(parsed.hostname) || parsed.username || parsed.password) {
    throw new TypeError('夸克播放地址必须是 quark.cn 的 https 地址。');
  }
  return parsed.href;
}

export function extractQuarkCookie(value) {
  if (typeof value !== 'string' || !value.trim()) throw new TypeError('缺少夸克登录 cookie（__puus）。');
  const match = value.match(/(?:^|;\s*)__puus=([^;]+)/);
  if (!match || !match[1].trim()) throw new TypeError('夸克登录 cookie 中缺少 __puus。');
  const cookie = `__puus=${match[1].trim()}`;
  if (cookie.length > 4096) throw new TypeError('夸克登录 cookie 过长。');
  return cookie;
}

export function normalizeQuarkTitle(value, fid) {
  let title = typeof value === 'string' ? value.trim() : '';
  title = title.split(/[\\/]/).at(-1) || '';
  title = title.replace(VIDEO_EXTENSION, '').replace(/[\u0000-\u001f\u007f]/g, '').trim().replace(/[ .]+$/u, '');
  if (!title) title = '夸克视频 ' + fid.slice(0, 8);
  return Array.from(title).slice(0, MAX_TITLE).join('');
}

function normalizeQuarkPageUrl(value) {
  if (typeof value !== 'string' || !value.trim()) return '';
  try {
    const parsed = new URL(value.trim());
    if (parsed.protocol !== 'https:' || !QUARK_HOST_PATTERN.test(parsed.hostname)) return '';
    return parsed.href.slice(0, 2048);
  } catch {
    return '';
  }
}

function positiveInteger(value, fallback = null) {
  if (value === undefined || value === null || value === '') return fallback;
  const number = Number(value);
  return Number.isSafeInteger(number) && number > 0 ? number : fallback;
}

function nonNegativeInteger(value, fallback = 0) {
  if (value === undefined || value === null || value === '') return fallback;
  const number = Number(value);
  return Number.isSafeInteger(number) && number >= 0 ? number : fallback;
}

function libraryItem(entry) {
  return {
    id: entry.id,
    title: entry.title,
    relativePath: `夸克网盘/${entry.title} [${entry.fid.slice(0, 8)}].mp4`,
    extension: '.mp4',
    size: entry.size,
    modifiedAt: entry.updatedAt,
    collection: '',
    packagePath: null,
    subtitlesPath: null,
    skipConfig: null,
    effectiveSkipConfig: null,
    skipRanges: [],
    durationMs: entry.durationMs,
    subtitleJob: null,
    subtitleTracks: [],
    aiPackage: null,
    compatibilityStatus: 'ready',
    remote: {
      provider: 'quark',
      fid: entry.fid,
      pageUrl: entry.pageUrl || '',
      updatedAt: entry.updatedAt
    }
  };
}

export function createQuarkRemoteLibrary(filePath) {
  let entries = [];
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
    if (parsed?.version === STORE_VERSION && Array.isArray(parsed.entries)) entries = parsed.entries;
  } catch (error) {
    if (error?.code !== 'ENOENT' && error?.name !== 'SyntaxError') throw error;
  }

  function persist() {
    mkdirSync(dirname(filePath), { recursive: true });
    const temporary = filePath + '.tmp';
    writeFileSync(temporary, JSON.stringify({ version: STORE_VERSION, entries }, null, 2) + '\n', 'utf8');
    renameSync(temporary, filePath);
  }

  function get(id) {
    return entries.find((entry) => entry.id === id) || null;
  }

  function getByFid(fid) {
    return entries.find((entry) => entry.fid === fid) || null;
  }

  function listItems() {
    return entries.map(libraryItem);
  }

  function upsert(input, { now = new Date().toISOString() } = {}) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new TypeError('夸克片源资料无效。');
    const fid = normalizeQuarkFid(input.fid);
    const id = quarkMediaId(fid);
    const existing = get(id);
    const title = normalizeQuarkTitle(input.title, fid);
    const streamUrl = normalizeQuarkStreamUrl(input.streamUrl);
    const cookie = extractQuarkCookie(input.cookie);
    const entry = {
      id,
      provider: 'quark',
      fid,
      title: title || existing?.title || ('夸克视频 ' + fid.slice(0, 8)),
      streamUrl,
      cookie,
      pageUrl: normalizeQuarkPageUrl(input.pageUrl) || existing?.pageUrl || '',
      durationMs: positiveInteger(input.durationMs, existing?.durationMs ?? null),
      width: positiveInteger(input.width, existing?.width ?? null),
      height: positiveInteger(input.height, existing?.height ?? null),
      size: nonNegativeInteger(input.size, existing?.size ?? 0),
      addedAt: existing?.addedAt || now,
      updatedAt: now
    };
    entries = [...entries.filter((entry) => entry.id !== id), entry];
    persist();
    return entry;
  }

  function remove(id) {
    const next = entries.filter((entry) => entry.id !== id);
    if (next.length === entries.length) return false;
    entries = next;
    persist();
    return true;
  }

  function streamSource(id) {
    const entry = get(id);
    if (!entry) return null;
    return { streamUrl: entry.streamUrl, cookie: entry.cookie, title: entry.title, fid: entry.fid };
  }

  return { get, getByFid, listItems, upsert, remove, streamSource };
}

export function publicQuarkInfo(entry) {
  if (!entry) return null;
  return {
    id: entry.id,
    fid: entry.fid,
    title: entry.title,
    pageUrl: entry.pageUrl || '',
    durationMs: entry.durationMs,
    width: entry.width,
    height: entry.height,
    size: entry.size,
    updatedAt: entry.updatedAt
  };
}
