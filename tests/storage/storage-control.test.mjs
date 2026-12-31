import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { directoryUsage, tempDownloadUsage, removeTempDownloadDirs } from '../../src/storage/storage-control.mjs';

test('directoryUsage sums nested files and tolerates missing directories', async () => {
  const root = await mkdtemp(join(tmpdir(), 'owc-storage-'));
  try {
    await mkdir(join(root, 'a', 'b'), { recursive: true });
    await writeFile(join(root, 'a', 'one.txt'), '12345');
    await writeFile(join(root, 'a', 'b', 'two.txt'), '1234567');
    assert.deepEqual(await directoryUsage(join(root, 'a')), { bytes: 12, files: 2 });
    assert.deepEqual(await directoryUsage(join(root, 'missing')), { bytes: 0, files: 0 });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('temp download cache cleanup removes only .cinema-download-* dirs', async () => {
  const root = await mkdtemp(join(tmpdir(), 'owc-media-'));
  try {
    await mkdir(join(root, '.cinema-download-old', 'nested'), { recursive: true });
    await writeFile(join(root, '.cinema-download-old', 'nested', 'part.bin'), '123456789');
    await mkdir(join(root, '.cinema-release-active'), { recursive: true });
    await writeFile(join(root, '.cinema-release-active', 'receipt.json'), '{}');
    await mkdir(join(root, '正片'), { recursive: true });
    await writeFile(join(root, '正片', 'movie.mp4'), 'source-video');

    assert.deepEqual(await tempDownloadUsage(root), { bytes: 9, dirs: 1 });
    assert.deepEqual(await removeTempDownloadDirs(root), { bytes: 9, dirs: 1 });
    assert.deepEqual(await tempDownloadUsage(root), { bytes: 0, dirs: 0 });

    // Never touches release recovery dirs, film folders, or source files.
    assert.deepEqual(await directoryUsage(join(root, '.cinema-release-active')), { bytes: 2, files: 1 });
    assert.deepEqual(await directoryUsage(join(root, '正片')), { bytes: 12, files: 1 });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
