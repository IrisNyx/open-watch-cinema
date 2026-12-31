import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createFilmLibrary } from '../../src/media/film-library.mjs';

test('adoptLocalFile converts a downloaded Quark stream into a local film with the same id', async t => {
  const root = await mkdtemp(join(tmpdir(), 'cinema-quark-adopt-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const temp = join(root, '.cinema-download-test');
  await mkdir(temp);
  const source = join(temp, 'source.mp4');
  await writeFile(source, Buffer.from('fake-mp4'));
  const library = createFilmLibrary(root);
  const id = 'a'.repeat(24);
  const snapshot = await library.adoptLocalFile(id, 'My Film.mp4', source, { title: 'My Film' });
  const item = snapshot.items.find(candidate => candidate.id === id);
  assert.ok(item, 'adopted film should appear in the library');
  assert.equal(item.title, 'My Film');
  assert.equal(item.relativePath, 'My Film/My Film.mp4');
  assert.equal(item.extension, '.mp4');
  assert.equal(await readFile(item.absolutePath, 'utf8'), 'fake-mp4');
  const meta = JSON.parse(await readFile(join(item.episodePath, '.cinema.json'), 'utf8'));
  assert.equal(meta.id, id);
  assert.equal(meta.video, 'My Film.mp4');
  await assert.rejects(() => library.adoptLocalFile(id, 'Again.mp4', source, { title: 'Again' }), /本地片源/);
});
