// Install folders (src/lib/paths.js; decisions.md 2026-11-25): baseDir, relative paths, the state folder,
// the secrets file before / after the rename, and the names the web pages answer to.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { underBase, defaultSecretsFile, defaultHostnames } from '../src/lib/paths.js';
import { loadConfig } from '../src/core/configLoader.js';

const fixtures = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'config');

test('underBase: absolute paths kept, relative ones under the base, empty stays empty', () => {
  assert.equal(underBase('/srv/cee', '/var/x'), '/var/x');
  assert.equal(underBase('/srv/cee', 'sounds'), path.join('/srv/cee', 'sounds'));
  assert.equal(underBase('/srv/cee', ''), '');
});

test('secrets file: /etc/cee, unless only the old /etc/tardis one exists', () => {
  assert.equal(defaultSecretsFile(() => false), '/etc/cee/secrets.ini');
  assert.equal(defaultSecretsFile((p) => p === '/etc/tardis/secrets.ini'), '/etc/tardis/secrets.ini');
  assert.equal(defaultSecretsFile(() => true), '/etc/cee/secrets.ini');
});

test('web host names come from the machine name', () => {
  assert.deepEqual(defaultHostnames('Wellhouse'), ['wellhouse', 'wellhouse.local']);
  assert.deepEqual(defaultHostnames('box.local'), ['box', 'box.local']);
});

test('loader: relative paths count from baseDir; stateDir from STATE_DIRECTORY, else <baseDir>/state', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'cee-paths-'));
  try {
    const pl = (await readFile(path.join(fixtures, 'plugins.ini'), 'utf8'))
      .replace(/^soundDir\s*=.*$/m, 'baseDir = /srv/show\nsoundDir = snd');
    await writeFile(path.join(dir, 'plugins.ini'), pl);
    await writeFile(path.join(dir, 'mappings.ini'), await readFile(path.join(fixtures, 'mappings.ini'), 'utf8'));
    const base = path.resolve('/srv/show');
    const saved = process.env.STATE_DIRECTORY;
    try {
      delete process.env.STATE_DIRECTORY;
      let c = await loadConfig(dir, { secretsFile: null });
      assert.equal(c.engine.baseDir, base);
      assert.equal(c.engine.soundDir, path.join(base, 'snd'));
      assert.equal(c.engine.pluginDir, path.join(base, 'plugins'));
      assert.equal(c.engine.stateDir, path.join(base, 'state'));
      assert.equal(c.plugins.web.styleDir, path.join(base, 'web'));
      assert.equal(c.plugins.file.writeDir, path.join(base, 'out'));
      process.env.STATE_DIRECTORY = '/var/lib/cee';
      c = await loadConfig(dir, { secretsFile: null });
      assert.equal(c.engine.stateDir, '/var/lib/cee');
    } finally {
      if (saved === undefined) delete process.env.STATE_DIRECTORY;
      else process.env.STATE_DIRECTORY = saved;
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
