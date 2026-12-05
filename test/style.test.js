import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createStyleService, imageType } from '../src/web/style.js';
import { createWebRegistry, createWebServer } from '../src/web/server.js';
import { createLogger } from '../src/lib/logger.js';

const logger = createLogger({ level: 'ERROR', stream: { write: () => {} } });
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46]);
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0]);

let dir;
before(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'tardis-style-'));
  await writeFile(path.join(dir, 'background.jpg'), JPEG);
  await writeFile(path.join(dir, 'notes.txt'), 'x');
});
after(() => rm(dir, { recursive: true, force: true }));

test('image names: plain files with an image extension only', () => {
  assert.equal(imageType('background.jpg'), 'image/jpeg');
  assert.equal(imageType('My Box 2.PNG'), 'image/png');
  for (const bad of ['../x.jpg', 'a/b.jpg', '.hidden.jpg', 'x.svg', 'x.jpg.exe', 'style.json', '']) assert.equal(imageType(bad), null, bad);
});

test('style: defaults to the engine name, no background; save validates and persists', async () => {
  const sub = await mkdtemp(path.join(dir, 's-'));
  await writeFile(path.join(sub, 'bg.jpg'), JPEG);
  const s = createStyleService({ dir: sub, defaultTitle: 'TARDIS Wellhouse', logger });
  assert.deepEqual(await s.get(), { opacity: 0.6, title: 'TARDIS Wellhouse', titleSet: false, defaultTitle: 'TARDIS Wellhouse', background: '', mode: 'tile', images: ['bg.jpg'] });
  const r = await s.save({ title: '  Bigger on the Inside ', background: 'bg.jpg', mode: 'cover', opacity: 0.45 });
  assert.equal(r.opacity, 0.45);
  assert.equal(r.title, 'Bigger on the Inside');
  assert.equal(r.background, 'bg.jpg');
  assert.deepEqual(JSON.parse(await readFile(path.join(sub, 'style.json'), 'utf8')), { title: 'Bigger on the Inside', background: 'bg.jpg', mode: 'cover', opacity: 0.45 });
  await assert.rejects(s.save({ opacity: 0.1 }), /opacity/);
  await assert.rejects(s.save({ opacity: '0.5' }), /opacity/);
  await assert.rejects(s.save({ title: '<script>' }), /title/);
  await assert.rejects(s.save({ title: 'x'.repeat(61) }), /title/);
  await assert.rejects(s.save({ background: 'nope.jpg' }), /background/);
  await assert.rejects(s.save({ mode: 'stretch' }), /mode/);
  // a background deleted from the folder is simply not shown
  await rm(path.join(sub, 'bg.jpg'));
  assert.equal((await s.get()).background, '');
});

test('upload: the content must match the extension; then it is listed and served', async () => {
  const sub = await mkdtemp(path.join(dir, 'u-'));
  const s = createStyleService({ dir: sub, defaultTitle: 'T', logger });
  await assert.rejects(s.saveImage('a.png', JPEG), /isn't a PNG/);
  await assert.rejects(s.saveImage('../a.png', PNG), /image name/);
  assert.deepEqual((await s.saveImage('a.png', PNG)).images, ['a.png']);
  assert.ok((await s.readImage('a.png')).data.equals(PNG));
  assert.equal(await s.readImage('../background.jpg'), null);
});

test('web: /api/style and /style/<image> open; /style and saving need the admin login', async () => {
  const style = createStyleService({ dir, defaultTitle: 'TARDIS Wellhouse', logger });
  const server = createWebServer({ cfg: { port: 0, interface: '', adminUser: 'admin', adminPassword: 'pw' }, registry: createWebRegistry(),
    logger, host: '127.0.0.1', getState: () => ({ engine: { name: 'TARDIS Wellhouse' } }), style });
  await server.start();
  const { port } = server.address();
  const req = (method, p, { headers = {}, body } = {}) => new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port, method, path: p, headers: { Host: `127.0.0.1:${port}`, ...headers } }, (res) => {
      const chunks = [];
      res.on('data', (d) => chunks.push(d));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    r.on('error', reject);
    if (body) r.write(body);
    r.end();
  });
  const auth = { Authorization: `Basic ${Buffer.from('admin:pw').toString('base64')}` };
  try {
    const st = await req('GET', '/api/style');
    assert.equal(st.status, 200);
    assert.equal(JSON.parse(st.body).title, 'TARDIS Wellhouse');
    const img = await req('GET', '/style/background.jpg');
    assert.deepEqual([img.status, img.headers['content-type']], [200, 'image/jpeg']);
    assert.ok(img.body.equals(JPEG));
    assert.equal((await req('GET', '/style/notes.txt')).status, 404);
    assert.equal((await req('GET', '/style/..%2Fstyle.json')).status, 404);
    assert.equal((await req('GET', '/theme.js')).status, 200); // every page loads it

    assert.equal((await req('GET', '/style')).status, 401);
    assert.equal((await req('GET', '/style', { headers: auth })).status, 200);
    const body = JSON.stringify({ title: 'My Box', background: 'background.jpg', mode: 'tile' });
    assert.equal((await req('POST', '/api/admin/style', { headers: { 'Content-Type': 'application/json' }, body })).status, 401);
    const ok = await req('POST', '/api/admin/style', { headers: { ...auth, 'Content-Type': 'application/json' }, body });
    assert.equal(ok.status, 200);
    assert.equal(JSON.parse((await req('GET', '/api/style')).body).title, 'My Box');
    const bad = await req('POST', '/api/admin/style', { headers: { ...auth, 'Content-Type': 'application/json' }, body: JSON.stringify({ mode: 'x' }) });
    assert.equal(bad.status, 400);

    // upload: image/* only (a cross-site form can't send it), content checked
    assert.equal((await req('POST', '/api/admin/style/image?name=p.png', { headers: { ...auth, 'Content-Type': 'text/plain' }, body: PNG })).status, 415);
    const up = await req('POST', '/api/admin/style/image?name=p.png', { headers: { ...auth, 'Content-Type': 'image/png' }, body: PNG });
    assert.equal(up.status, 200);
    assert.ok(JSON.parse(up.body).images.includes('p.png'));
  } finally {
    server.stop();
  }
});
