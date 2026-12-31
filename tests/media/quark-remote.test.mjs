import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createQuarkRemoteLibrary, quarkMediaId, publicQuarkInfo,
  normalizeQuarkFid, normalizeQuarkStreamUrl, extractQuarkCookie, normalizeQuarkTitle
} from '../../src/media/quark-remote.mjs';

const FID = 'a'.repeat(32);
const OTHER_FID = 'b'.repeat(32);
const STREAM = 'https://video-play-m4-zb.drive.quark.cn/path/video.mp4?flag=ho&auth_key=1-2-3&token=t';

test('quark remote library keeps stable fid identity, updates temporary stream and hides secrets', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'cinema-quark-remote-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'quark-remote.json');
  const library = createQuarkRemoteLibrary(file);

  const entry = library.upsert({
    fid: FID,
    title: 'Casino.Royale.2006.2160p.mkv',
    streamUrl: STREAM,
    cookie: 'foo=bar; __puus=first-secret; baz=1',
    durationMs: 8673300,
    width: 3840,
    height: 2160,
    size: 6672879557,
    pageUrl: `https://pan.quark.cn/list#/video/${FID}?dolby_vision=1`
  }, { now: '2026-12-31T00:00:00.000Z' });

  assert.equal(entry.id, quarkMediaId(FID));
  assert.match(entry.id, /^[a-f0-9]{24}$/);
  assert.equal(entry.title, 'Casino.Royale.2006.2160p');
  assert.equal(entry.cookie, '__puus=first-secret');
  assert.equal(library.listItems().length, 1);
  const item = library.listItems()[0];
  assert.equal(item.remote.provider, 'quark');
  assert.equal(item.remote.fid, FID);
  assert.equal(item.compatibilityStatus, 'ready');
  assert.equal(item.extension, '.mp4');
  assert.equal(item.packagePath, null);
  assert.ok(!JSON.stringify(item).includes('first-secret'));
  assert.ok(!JSON.stringify(item).includes('auth_key'));

  const updated = library.upsert({
    fid: FID,
    title: 'Casino.Royale.2006.2160p.mkv',
    streamUrl: STREAM + '&refresh=2',
    cookie: '__puus=second-secret'
  }, { now: '2026-12-31T01:00:00.000Z' });
  assert.equal(updated.id, entry.id);
  assert.equal(updated.addedAt, '2026-12-31T00:00:00.000Z');
  assert.equal(updated.updatedAt, '2026-12-31T01:00:00.000Z');
  assert.equal(updated.durationMs, 8673300);
  assert.equal(library.listItems().length, 1);
  assert.equal(library.streamSource(entry.id).streamUrl, STREAM + '&refresh=2');
  assert.equal(library.streamSource(entry.id).cookie, '__puus=second-secret');

  const other = library.upsert({ fid: OTHER_FID, title: 'Other.mkv', streamUrl: STREAM, cookie: '__puus=x' });
  assert.notEqual(other.id, entry.id);
  assert.equal(library.listItems().length, 2);

  const reloaded = createQuarkRemoteLibrary(file);
  assert.equal(reloaded.get(entry.id).title, 'Casino.Royale.2006.2160p');
  assert.equal(reloaded.listItems().length, 2);
  assert.deepEqual(Object.keys(publicQuarkInfo(updated)).sort(), ['durationMs', 'fid', 'height', 'id', 'pageUrl', 'size', 'title', 'updatedAt', 'width']);

  assert.equal(library.remove(entry.id), true);
  assert.equal(library.remove(entry.id), false);
  assert.equal(library.streamSource(entry.id), null);
  assert.equal(createQuarkRemoteLibrary(file).listItems().length, 1);
});

test('quark remote validation rejects foreign URLs and malformed credentials', () => {
  assert.equal(normalizeQuarkFid('  ' + FID + '  '), FID);
  assert.throws(() => normalizeQuarkFid('short'), /文件 ID/);
  assert.equal(normalizeQuarkStreamUrl(STREAM), STREAM);
  assert.throws(() => normalizeQuarkStreamUrl('http://video-play.drive.quark.cn/a.mp4'), /https/);
  assert.throws(() => normalizeQuarkStreamUrl('https://evil.example/a.mp4'), /quark\.cn/);
  assert.throws(() => normalizeQuarkStreamUrl('https://user:pass@video.drive.quark.cn/a'), /https|quark\.cn/);
  assert.equal(extractQuarkCookie('a=1; __puus=abc%3D; b=2'), '__puus=abc%3D');
  assert.throws(() => extractQuarkCookie('a=1; b=2'), /__puus/);
  assert.equal(normalizeQuarkTitle('C:/films/影片.mkv', FID), '影片');
  assert.equal(normalizeQuarkTitle('', FID), '夸克视频 ' + FID.slice(0, 8));
});
