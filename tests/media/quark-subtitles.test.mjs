import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { createReadStream } from 'node:fs';
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  extractQuarkSubtitles, cuesToWebVtt, cuesInRange, createQuarkDialogueStore
} from '../../src/media/quark-subtitles.mjs';

async function serveFileWithRange(filePath) {
  const file = await stat(filePath);
  const server = http.createServer((request, response) => {
    const range = /^bytes=(\d+)-(\d*)$/.exec(request.headers.range || '');
    if (!range) {
      response.writeHead(200, { 'content-type': 'video/mp4', 'content-length': file.size, 'accept-ranges': 'bytes' });
      createReadStream(filePath).pipe(response);
      return;
    }
    const start = Number(range[1]);
    const end = range[2] ? Math.min(Number(range[2]), file.size - 1) : file.size - 1;
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start || start >= file.size) {
      response.writeHead(416); response.end(); return;
    }
    response.writeHead(206, {
      'content-type': 'video/mp4',
      'content-length': end - start + 1,
      'content-range': `bytes ${start}-${end}/${file.size}`,
      'accept-ranges': 'bytes'
    });
    createReadStream(filePath, { start, end }).pipe(response);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { server, url: `http://127.0.0.1:${server.address().port}/film.mp4` };
}

test('extractQuarkSubtitles reads mov_text track over HTTP Range and builds VTT', { timeout: 30000 }, async t => {
  if (spawnSync('ffmpeg', ['-version']).status !== 0) return t.skip('FFmpeg unavailable');
  const dir = await mkdtemp(join(tmpdir(), 'cinema-quark-subs-'));
  const srt = join(dir, 'subs.srt');
  const input = join(dir, 'film.mp4');
  await writeFile(srt, [
    '1',
    '00:00:00,500 --> 00:00:01,200',
    '第一句对白',
    '',
    '2',
    '00:00:01,500 --> 00:00:02,300',
    'Second line',
    ''
  ].join('\r\n'));
  const generated = spawnSync('ffmpeg', [
    '-v', 'error', '-f', 'lavfi', '-i', 'color=c=black:s=64x36:d=3',
    '-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=stereo', '-i', srt,
    '-t', '3', '-c:v', 'libx264', '-preset', 'ultrafast', '-c:a', 'aac', '-c:s', 'mov_text',
    '-map', '0:v:0', '-map', '1:a:0', '-map', '2:s:0', '-shortest', input
  ], { encoding: 'utf8' });
  assert.equal(generated.status, 0, generated.stderr);

  const { server, url } = await serveFileWithRange(input);
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    await rm(dir, { recursive: true, force: true });
  });

  const result = await extractQuarkSubtitles({ streamUrl: url, cookie: '__puus=local-test' });
  assert.equal(result.status, 'ready');
  assert.equal(result.cues.length, 2);
  assert.match(result.cues[0].text, /第一句对白/);
  assert.match(result.cues[1].text, /Second line/);
  assert.ok(result.cues[0].fromMs >= 400 && result.cues[0].fromMs <= 700);
  assert.ok(result.cues[1].toMs >= 2200 && result.cues[1].toMs <= 2400);
  assert.match(result.vtt, /^WEBVTT/);
  assert.match(result.vtt, /第一句对白/);
  assert.ok(result.stats.chunks > 0);

  assert.match(cuesToWebVtt(result.cues), /00:00:00\./);
  assert.equal(cuesInRange(result.cues, 0, 1000).length, 1);
  assert.equal(cuesInRange(result.cues, 1400, 3000).length, 1);
  assert.equal(cuesInRange(result.cues, 3000, 4000).length, 0);

  const store = createQuarkDialogueStore(join(dir, 'cache'));
  await store.write('movie-id', { status: 'ready', cues: result.cues });
  const loaded = await createQuarkDialogueStore(join(dir, 'cache')).read('movie-id');
  assert.equal(loaded.cues.length, 2);
});

test('Quark dialogue store lists and removes cached subtitle files', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'quark-dialogue-cache-'));
  try {
    const store = createQuarkDialogueStore(join(dir, 'cache'));
    await store.write('a'.repeat(24), { status: 'ready', cues: [] });
    await store.write('b'.repeat(24), { status: 'ready', cues: [] });
    const listed = await store.list();
    assert.equal(listed.length, 2);
    assert.deepEqual(listed.map((entry) => entry.id).sort(), ['a'.repeat(24), 'b'.repeat(24)]);
    await store.remove('a'.repeat(24));
    assert.deepEqual((await store.list()).map((entry) => entry.id), ['b'.repeat(24)]);
    assert.equal(await store.read('a'.repeat(24)), null);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
