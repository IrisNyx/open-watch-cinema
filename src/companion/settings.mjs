// 观影同伴（网关联动）设置与系列摘要存储。
// 设置与摘要都落在影院已有 settings 表里，不新增表结构。

const SETTINGS_KEY = 'gateway_companion_settings';
const SUMMARIES_KEY = 'gateway_companion_summaries';

export const COMPANION_DEFAULT_SETTINGS = Object.freeze({
  enabled: false,
  gatewayUrl: 'http://127.0.0.1:8080',
  gatewayToken: '',
  intervalSeconds: 60,
  videoEnabled: true,
  videoSeconds: 30,
  videoHeight: 480,
  videoFps: 8,
  includeStoryboards: true,
  enableTools: true,
  maxToolRounds: 4,
  historyTool: true,
  captionEnabled: false,
  minimaxBaseUrl: 'https://api.minimaxi.com/v1',
  minimaxApiKey: '',
  minimaxModel: 'MiniMax-M3',
  captionMaxTokens: 300
});

const ALLOWED_KEYS = new Set(Object.keys(COMPANION_DEFAULT_SETTINGS));

function bool(value, label) {
  if (typeof value !== 'boolean') throw new TypeError(`${label} 必须是 true/false。`);
  return value;
}

function numberIn(value, label, min, max, { integer = false } = {}) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max
      || (integer && !Number.isSafeInteger(value))) {
    throw new TypeError(`${label} 必须在 ${min} 到 ${max} 之间${integer ? '（整数）' : ''}。`);
  }
  return value;
}

function urlString(value, label) {
  if (typeof value !== 'string' || !value.trim() || value.length > 500) {
    throw new TypeError(`${label} 必须是一个 http(s) 地址。`);
  }
  let parsed;
  try {
    parsed = new URL(value.trim());
  } catch {
    throw new TypeError(`${label} 必须是一个 http(s) 地址。`);
  }
  if (!['http:', 'https:'].includes(parsed.protocol)) {
    throw new TypeError(`${label} 必须是一个 http(s) 地址。`);
  }
  return parsed.origin + parsed.pathname.replace(/\/+$/, '');
}

export function normalizeCompanionSettings(input) {
  const src = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  const out = { ...COMPANION_DEFAULT_SETTINGS };
  if (Object.hasOwn(src, 'enabled')) out.enabled = bool(src.enabled, 'enabled');
  if (Object.hasOwn(src, 'gatewayUrl')) out.gatewayUrl = urlString(src.gatewayUrl, 'gatewayUrl');
  if (Object.hasOwn(src, 'gatewayToken')) {
    if (typeof src.gatewayToken !== 'string' || src.gatewayToken.length > 500) {
      throw new TypeError('gatewayToken 必须是字符串。');
    }
    out.gatewayToken = src.gatewayToken.trim();
  }
  if (Object.hasOwn(src, 'intervalSeconds')) {
    out.intervalSeconds = numberIn(src.intervalSeconds, 'intervalSeconds', 5, 1800);
  }
  if (Object.hasOwn(src, 'videoEnabled')) out.videoEnabled = bool(src.videoEnabled, 'videoEnabled');
  if (Object.hasOwn(src, 'videoSeconds')) {
    out.videoSeconds = numberIn(src.videoSeconds, 'videoSeconds', 3, 120);
  }
  if (Object.hasOwn(src, 'videoHeight')) {
    out.videoHeight = numberIn(src.videoHeight, 'videoHeight', 240, 1080, { integer: true });
  }
  if (Object.hasOwn(src, 'videoFps')) {
    out.videoFps = numberIn(src.videoFps, 'videoFps', 2, 15, { integer: true });
  }
  if (Object.hasOwn(src, 'includeStoryboards')) {
    out.includeStoryboards = bool(src.includeStoryboards, 'includeStoryboards');
  }
  if (Object.hasOwn(src, 'enableTools')) out.enableTools = bool(src.enableTools, 'enableTools');
  if (Object.hasOwn(src, 'maxToolRounds')) {
    out.maxToolRounds = numberIn(src.maxToolRounds, 'maxToolRounds', 0, 8, { integer: true });
  }
  if (Object.hasOwn(src, 'historyTool')) out.historyTool = bool(src.historyTool, 'historyTool');
  if (Object.hasOwn(src, 'captionEnabled')) out.captionEnabled = bool(src.captionEnabled, 'captionEnabled');
  if (Object.hasOwn(src, 'minimaxBaseUrl')) out.minimaxBaseUrl = urlString(src.minimaxBaseUrl, 'minimaxBaseUrl');
  if (Object.hasOwn(src, 'minimaxApiKey')) {
    if (typeof src.minimaxApiKey !== 'string' || src.minimaxApiKey.length > 500) {
      throw new TypeError('minimaxApiKey 必须是字符串。');
    }
    out.minimaxApiKey = src.minimaxApiKey.trim();
  }
  if (Object.hasOwn(src, 'minimaxModel')) {
    if (typeof src.minimaxModel !== 'string' || !src.minimaxModel.trim() || src.minimaxModel.length > 120) {
      throw new TypeError('minimaxModel 必须是 1~120 字符的模型名。');
    }
    out.minimaxModel = src.minimaxModel.trim();
  }
  if (Object.hasOwn(src, 'captionMaxTokens')) {
    out.captionMaxTokens = numberIn(src.captionMaxTokens, 'captionMaxTokens', 300, 2000, { integer: true });
  }
  return out;
}

export function getCompanionSettings(db) {
  const row = db.prepare('select value from settings where key=?').get(SETTINGS_KEY);
  if (!row) return { ...COMPANION_DEFAULT_SETTINGS };
  try {
    return normalizeCompanionSettings(JSON.parse(row.value));
  } catch {
    return { ...COMPANION_DEFAULT_SETTINGS };
  }
}

export function setCompanionSettings(db, patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    throw new TypeError('陪看设置必须是 JSON 对象。');
  }
  for (const key of Object.keys(patch)) {
    if (!ALLOWED_KEYS.has(key)) throw new TypeError(`未知的陪看设置字段：${key}`);
  }
  const next = normalizeCompanionSettings({ ...getCompanionSettings(db), ...patch });
  db.prepare('insert into settings(key,value,updated_at) values(?,?,?) '
    + 'on conflict(key) do update set value=excluded.value, updated_at=excluded.updated_at')
    .run(SETTINGS_KEY, JSON.stringify(next), new Date().toISOString());
  return next;
}

function readSummaries(db) {
  const row = db.prepare('select value from settings where key=?').get(SUMMARIES_KEY);
  if (!row) return {};
  try {
    const value = JSON.parse(row.value);
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  } catch {
    return {};
  }
}

function writeSummaries(db, summaries) {
  db.prepare('insert into settings(key,value,updated_at) values(?,?,?) '
    + 'on conflict(key) do update set value=excluded.value, updated_at=excluded.updated_at')
    .run(SUMMARIES_KEY, JSON.stringify(summaries), new Date().toISOString());
}

// 返回某系列 session 按时间倒序（旧→新）保存的分集摘要。
export function getSeriesSummaries(db, sessionId) {
  const list = readSummaries(db)[sessionId];
  return Array.isArray(list) ? list : [];
}

export function saveSeriesSummary(db, sessionId, { mediaId, title, summary, at = new Date().toISOString() }) {
  if (typeof sessionId !== 'string' || !sessionId) throw new TypeError('sessionId is required.');
  if (typeof mediaId !== 'string' || !mediaId) throw new TypeError('mediaId is required.');
  if (typeof summary !== 'string' || !summary.trim()) throw new TypeError('summary is required.');
  const summaries = readSummaries(db);
  const list = Array.isArray(summaries[sessionId]) ? summaries[sessionId] : [];
  const entry = { mediaId, title: String(title || ''), summary: summary.trim(), at };
  const index = list.findIndex((item) => item.mediaId === mediaId);
  if (index >= 0) list[index] = entry; else list.push(entry);
  list.sort((left, right) => String(left.at).localeCompare(String(right.at)));
  summaries[sessionId] = list;
  writeSummaries(db, summaries);
  return entry;
}
