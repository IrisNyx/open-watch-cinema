import { createHash } from 'node:crypto';

// 小本本作用域：
//   - 电影（单独一部）→ 沿用 mediaId（与旧数据完全兼容）
//   - 电视剧的一季 → 该季所在合集（collection 文件夹）共享一本，键为 "season:<collection>"
// 判定：合集路径里有“第X季 / S01 / Season 1”这类季标记，或同一合集里有多部带集数标题的影片。
const SEASON_NAME = /(?:第\s*[0-9零一二三四五六七八九十百]+\s*季|\bS\d{1,2}\b|\bSeason\s*\d{1,2}\b)/i;
const EPISODE_TITLE = /(?:第\s*[0-9零一二三四五六七八九十百]+\s*[集话回]|\bS\d{1,2}E\d{1,2}\b|\bEP?\s*\d{1,3}\b|^\s*\d{1,3}(?:[.、\-_\s]|$))/i;

function cleanCollection(value) {
  return String(value || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
}

export function notebookScopeInfo(item, items = []) {
  if (!item) return { key: '', kind: 'movie', collection: '' };
  const id = String(item.id || item.mediaId || '');
  const collection = cleanCollection(item.collection);
  if (!collection) return { key: id, kind: 'movie', collection: '' };
  const siblings = (Array.isArray(items) ? items : []).filter((other) =>
    cleanCollection(other?.collection) === collection);
  const season = SEASON_NAME.test(collection)
    || (siblings.length > 1 && siblings.some((other) => EPISODE_TITLE.test(String(other?.title || ''))));
  if (!season) return { key: id, kind: 'movie', collection };
  const raw = 'season:' + collection;
  return {
    key: raw.length <= 200 ? raw : 'season:' + createHash('sha256').update(collection).digest('hex').slice(0, 24),
    kind: 'season',
    collection
  };
}

export function notebookScopeKey(item, items = []) {
  return notebookScopeInfo(item, items).key;
}

export function isSeasonNotebookKey(key) {
  return typeof key === 'string' && key.startsWith('season:');
}
