import assert from 'node:assert/strict';
import test from 'node:test';
import { openDatabase } from '../../src/storage/database.mjs';
import {
  COMPANION_DEFAULT_SETTINGS, getCompanionSettings, setCompanionSettings,
  getSeriesSummaries, saveSeriesSummary
} from '../../src/companion/settings.mjs';

test('companion settings default off and validate patches', () => {
  const db = openDatabase(':memory:');
  try {
    assert.deepEqual(getCompanionSettings(db), { ...COMPANION_DEFAULT_SETTINGS });
    const saved = setCompanionSettings(db, {
      enabled: true, gatewayToken: ' tok ', intervalSeconds: 90,
      videoSeconds: 30, videoHeight: 480, videoFps: 8
    });
    assert.equal(saved.enabled, true);
    assert.equal(saved.gatewayToken, 'tok');
    assert.equal(saved.intervalSeconds, 90);
    assert.equal(getCompanionSettings(db).intervalSeconds, 90);
    assert.throws(() => setCompanionSettings(db, { intervalSeconds: 1 }), /intervalSeconds/);
    assert.throws(() => setCompanionSettings(db, { gatewayUrl: 'ftp://x' }), /gatewayUrl/);
    assert.throws(() => setCompanionSettings(db, { bogus: true }), /未知/);
    // 只更新部分字段时保留其余值
    const next = setCompanionSettings(db, { videoEnabled: false });
    assert.equal(next.enabled, true);
    assert.equal(next.gatewayToken, 'tok');
    assert.equal(next.videoEnabled, false);
  } finally { db.close(); }
});

test('series summaries persist per session and replace same episode', () => {
  const db = openDatabase(':memory:');
  try {
    saveSeriesSummary(db, 'wang-cinema-season-abc', { mediaId: 'e1', title: '第1集', summary: '第一集摘要', at: '2026-01-01T00:00:00.000Z' });
    saveSeriesSummary(db, 'wang-cinema-season-abc', { mediaId: 'e2', title: '第2集', summary: '第二集摘要', at: '2026-01-02T00:00:00.000Z' });
    saveSeriesSummary(db, 'wang-cinema-season-abc', { mediaId: 'e1', title: '第1集', summary: '第一集新摘要', at: '2026-01-01T00:00:00.000Z' });
    const list = getSeriesSummaries(db, 'wang-cinema-season-abc');
    assert.equal(list.length, 2);
    assert.equal(list[0].summary, '第一集新摘要');
    assert.equal(list[1].summary, '第二集摘要');
    assert.deepEqual(getSeriesSummaries(db, 'other-session'), []);
  } finally { db.close(); }
});
