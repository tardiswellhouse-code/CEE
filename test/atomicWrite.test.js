import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { writeFileAtomic } from '../src/lib/atomicWrite.js';

let dir;
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'tardis-atomic-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

test('creates a new file', async () => {
  const target = path.join(dir, 'hardware.ini');
  await writeFileAtomic(target, '[system]\nname = TARDIS\n');
  assert.equal(await readFile(target, 'utf8'), '[system]\nname = TARDIS\n');
  assert.deepEqual(await readdir(dir), ['hardware.ini']);
});

test('replaces an existing file and leaves no temp file', async () => {
  const target = path.join(dir, 'outputs.ini');
  await writeFile(target, 'old');
  await writeFileAtomic(target, 'new');
  assert.equal(await readFile(target, 'utf8'), 'new');
  assert.deepEqual(await readdir(dir), ['outputs.ini']);
});

test('on failure the old content survives and the temp file is removed', async () => {
  const target = path.join(dir, 'mappings.ini');
  await writeFile(target, 'old');
  // A number is not valid file data: writeFile throws after the temp file is created.
  await assert.rejects(writeFileAtomic(target, 12345), TypeError);
  assert.equal(await readFile(target, 'utf8'), 'old');
  assert.deepEqual(await readdir(dir), ['mappings.ini']);
});

test('fails cleanly when the directory does not exist', async () => {
  await assert.rejects(writeFileAtomic(path.join(dir, 'missing', 'x.ini'), 'x'), { code: 'ENOENT' });
});
