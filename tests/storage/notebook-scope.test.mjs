import assert from 'node:assert/strict';
import test from 'node:test';
import { notebookScopeKey, notebookScopeInfo, isSeasonNotebookKey } from '../../src/storage/notebook-scope.mjs';

test('standalone movie uses its own mediaId as notebook scope', () => {
  const movie = { id: 'a'.repeat(24), title: '流浪地球', collection: '' };
  assert.equal(notebookScopeKey(movie, [movie]), movie.id);
  assert.equal(notebookScopeInfo(movie, [movie]).kind, 'movie');
});

test('movies sharing a collection keep separate notebooks when not episode-like', () => {
  const items = [
    { id: 'm1', title: '千与千寻', collection: '动画电影' },
    { id: 'm2', title: '龙猫', collection: '动画电影' }
  ];
  assert.equal(notebookScopeKey(items[0], items), 'm1');
  assert.equal(notebookScopeKey(items[1], items), 'm2');
});

test('TV season collection shares one season notebook across episodes', () => {
  const items = [
    { id: 'e1', title: '第01集', collection: '某剧 第一季' },
    { id: 'e2', title: '第02集', collection: '某剧 第一季' },
    { id: 'e3', title: '第01集', collection: '某剧 第二季' }
  ];
  const first = notebookScopeKey(items[0], items);
  assert.equal(first, 'season:某剧 第一季');
  assert.equal(notebookScopeKey(items[1], items), first);
  assert.equal(notebookScopeKey(items[2], items), 'season:某剧 第二季');
  assert.equal(isSeasonNotebookKey(first), true);
  assert.equal(notebookScopeInfo(items[0], items).kind, 'season');
});

test('numeric episode titles in a collection without season marker still share a notebook', () => {
  const items = [
    { id: 'e1', title: '01', collection: '某动画' },
    { id: 'e2', title: '02', collection: '某动画' }
  ];
  assert.equal(notebookScopeKey(items[0], items), 'season:某动画');
  assert.equal(notebookScopeKey(items[1], items), 'season:某动画');
});

test('long season collection paths produce a bounded scope key', () => {
  const collection = '很长的目录 第一季/' + 'x'.repeat(400);
  const item = { id: 'e1', title: 'S01E01', collection };
  const key = notebookScopeKey(item, [item]);
  assert.ok(key.startsWith('season:'));
  assert.ok(key.length <= 200);
  assert.equal(key, notebookScopeKey({ ...item, id: 'e2' }, [{ ...item, id: 'e2' }]));
});
