import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import {
  inspectLocalMp4AudioTracks, buildAudioTrackPatches, applyBytePatches, createPatchTransform
} from '../../src/media/mp4-audio-tracks.mjs';

function makeTwoAudioMp4(dir) {
  const output = join(dir, 'two-audio.mp4');
  const result = spawnSync('ffmpeg', [
    '-y', '-v', 'error',
    '-f', 'lavfi', '-i', 'color=c=black:s=320x180:d=2',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2',
    '-f', 'lavfi', '-i', 'sine=frequency=880:duration=2',
    '-map', '0:v:0', '-map', '1:a:0', '-map', '2:a:0',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac',
    '-metadata:s:a:0', 'language=eng', '-metadata:s:a:1', 'language=chi',
    '-movflags', '+faststart', output
  ], { encoding: 'utf8' });
  if (result.status !== 0) return null;
  return output;
}

test('MP4 audio track inspector reads tracks and patches default/enabled flags', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'owc-audio-tracks-'));
  try {
    const source = makeTwoAudioMp4(dir);
    if (!source) {
      // ffmpeg not available in some minimal environments; parser still covered by live smoke tests.
      return;
    }
    const tracks = await inspectLocalMp4AudioTracks(source);
    assert.equal(tracks.length, 2);
    assert.deepEqual(tracks.map((track) => track.language), ['eng', 'chi']);
    assert.deepEqual(tracks.map((track) => track.channels), [1, 1]);

    const patchesForSecond = buildAudioTrackPatches(tracks, 1);
    const original = await readFile(source);
    const patched = Buffer.from(original);
    for (const patch of patchesForSecond) applyBytePatches(patched, 0, [patch]);
    const patchedPath = join(dir, 'patched.mp4');
    await writeFile(patchedPath, patched);
    const after = await inspectLocalMp4AudioTracks(patchedPath);
    assert.equal(after.length, 2);
    assert.equal(after[0].originalFlags & 1, 0);
    assert.equal(after[1].originalFlags & 1, 1);

    // Streaming transform applies the same patch across arbitrary chunk boundaries.
    const patchesForFirst = buildAudioTrackPatches(tracks, 0);
    const target = patchesForFirst[0].offset + 1;
    const chunks = [original.subarray(0, target - 1), original.subarray(target - 1, target + 1), original.subarray(target + 1, Math.min(original.length, target + 16))];
    const output = [];
    await new Promise((resolve, reject) => {
      Readable.from(chunks)
        .pipe(createPatchTransform(0, patchesForFirst))
        .on('data', (chunk) => output.push(chunk))
        .on('end', resolve)
        .on('error', reject);
    });
    const combined = Buffer.concat(output);
    const expected = Buffer.from(original.subarray(0, Math.min(original.length, target + 16)));
    applyBytePatches(expected, 0, patchesForFirst);
    assert.deepEqual(combined, expected);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
