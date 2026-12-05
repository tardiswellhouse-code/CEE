// Security settings (decisions.md 2026-11-24): HTTPS selectable.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile, mkdir, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import https from 'node:https';
import path from 'node:path';
import { loadTls } from '../src/web/tls.js';
import { createWebServer, createWebRegistry } from '../src/web/server.js';
import { createLogger } from '../src/lib/logger.js';

const logger = createLogger({ level: 'ERROR', stream: { write: () => {} } });

test('loadTls: both files or neither; neither → a self-signed certificate made once and kept', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'tardis-tls-'));
  const calls = [];
  const runFn = async (cmd, args) => { // stand-in for openssl: write the two files
    calls.push(cmd);
    await writeFile(args[args.indexOf('-keyout') + 1], 'KEY');
    await writeFile(args[args.indexOf('-out') + 1], 'CERT');
  };
  const a = await loadTls({ stateDir: dir, logger, runFn, hostname: 'tardis' });
  assert.deepEqual([String(a.key), String(a.cert)], ['KEY', 'CERT']);
  await loadTls({ stateDir: dir, logger, runFn, hostname: 'tardis' });
  assert.equal(calls.length, 1); // kept, not made again
  if (process.platform !== 'win32') assert.equal((await stat(path.join(dir, 'web-tls', 'key.pem'))).mode & 0o777, 0o600);
  await assert.rejects(loadTls({ certFile: '/x.pem', stateDir: dir, logger }), /set both certFile and keyFile/);
  await rm(dir, { recursive: true, force: true });
});

let hasOpenssl = true;
try { execFileSync('openssl', ['version'], { stdio: 'ignore' }); } catch { hasOpenssl = false; }

test('HTTPS: the pages are served over TLS with the self-signed certificate', { skip: hasOpenssl ? false : 'no openssl on this machine' }, async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'tardis-https-'));
  const tls = await loadTls({ stateDir: dir, logger, hostname: 'localhost' });
  const server = createWebServer({ cfg: { port: 0, interface: '' }, registry: createWebRegistry(), logger, host: '127.0.0.1', getState: () => ({ engine: {} }), tls });
  await server.start();
  const { port } = server.address();
  const status = await new Promise((resolve, reject) => {
    https.get({ host: '127.0.0.1', port, path: '/control', rejectUnauthorized: false, headers: { Host: `127.0.0.1:${port}` } }, (res) => { res.resume(); resolve(res.statusCode); }).on('error', reject);
  });
  assert.equal(status, 200);
  server.stop();
  await rm(dir, { recursive: true, force: true });
});
