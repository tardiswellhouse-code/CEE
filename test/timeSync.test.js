import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createTimeSync } from '../src/lib/timeSync.js';

test('not required, or not Linux: synced immediately', async () => {
  assert.equal(createTimeSync({ required: false, platform: 'linux' }).isSynced(), true);
  const ts = createTimeSync({ required: true, platform: 'win32' });
  assert.equal(ts.isSynced(), true);
  await ts.whenSynced();
});

test('waits for the timesyncd flag file, then resolves and emits once', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'tardis-ts-'));
  const flagPath = path.join(dir, 'synchronized');
  try {
    const ts = createTimeSync({ required: true, platform: 'linux', flagPath, pollMs: 10 });
    let events = 0;
    ts.on('synced', () => events++);
    await ts.start();
    assert.equal(ts.isSynced(), false);
    await writeFile(flagPath, '');
    await ts.whenSynced();
    assert.equal(ts.isSynced(), true);
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(events, 1);
    ts.stop();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('flag already present at start: synced on the first check', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'tardis-ts-'));
  const flagPath = path.join(dir, 'synchronized');
  try {
    await writeFile(flagPath, '');
    const ts = createTimeSync({ required: true, platform: 'linux', flagPath, pollMs: 60000 });
    await ts.start();
    assert.equal(ts.isSynced(), true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
