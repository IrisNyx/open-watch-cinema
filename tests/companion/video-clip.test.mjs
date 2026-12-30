import assert from 'node:assert/strict';
import test from 'node:test';
import { writeFile } from 'node:fs/promises';
import { videoClipArgs, extractVideoClip, formatFilmTime } from '../../src/companion/video-clip.mjs';

test('video clip args cut an accurate low-bitrate 480p mp4', () => {
  const args = videoClipArgs({ input: 'C:/films/ep1.mp4', output: 'C:/tmp/out.mp4', fromMs: 90000, toMs: 120000, height: 480, fps: 8 });
  assert.equal(args[args.indexOf('-ss') + 1], '90.000');
  assert.equal(args[args.indexOf('-i') + 1], 'C:/films/ep1.mp4');
  assert.equal(args[args.indexOf('-t') + 1], '30.000');
  assert.equal(args[args.indexOf('-vf') + 1], 'fps=8,scale=-2:480');
  assert.equal(args[args.indexOf('-crf') + 1], '30');
  assert.equal(args.at(-1), 'C:/tmp/out.mp4');
  assert.throws(() => videoClipArgs({ input: 'x', output: 'y', fromMs: 5000, toMs: 5000 }), /时长/);
});

test('extractVideoClip returns bytes and cleans temporary files', async () => {
  let outputPath = '';
  const runner = async (binary, args) => {
    assert.equal(binary, 'ffmpeg');
    outputPath = args.at(-1);
    await writeFile(outputPath, Buffer.from('fake-mp4-bytes'));
  };
  const buffer = await extractVideoClip({ input: 'in.mp4', fromMs: 0, toMs: 30000, runner });
  assert.equal(buffer.toString(), 'fake-mp4-bytes');
  assert.ok(outputPath.endsWith('clip.mp4'));
  await assert.rejects(() => extractVideoClip({ input: 'in.mp4', fromMs: 0, toMs: 30000, runner: async () => { throw new Error('boom'); } }), /boom/);
});

test('formatFilmTime formats movie-time captions', () => {
  assert.equal(formatFilmTime(65000), '1:05');
  assert.equal(formatFilmTime(6500), '0:06.500');
});
