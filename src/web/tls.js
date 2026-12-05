// HTTPS for the web pages (decisions.md 2026-11-24): [plugin.web] https = true. With certFile / keyFile
// those are used; with both empty a self-signed certificate is made once with openssl in
// <stateDir>/web-tls (key readable by the engine's user only) and kept, so the browser's
// "not trusted" warning only has to be accepted once.

import { execFile } from 'node:child_process';
import { readFile, mkdir, chmod, access } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const run = (cmd, args) => new Promise((resolve, reject) => {
  execFile(cmd, args, { timeout: 60000 }, (err, _out, stderr) => (err ? reject(new Error(`${cmd}: ${(stderr || err.message).trim()}`)) : resolve()));
});
const exists = (p) => access(p).then(() => true, () => false);

/** { key, cert } for https.createServer. */
export async function loadTls({ certFile = '', keyFile = '', stateDir, logger, runFn = run, hostname = os.hostname() }) {
  if (certFile || keyFile) {
    if (!certFile || !keyFile) throw new Error('HTTPS: set both certFile and keyFile (or neither, for a self-signed certificate)');
    return { cert: await readFile(certFile), key: await readFile(keyFile) };
  }
  const dir = path.join(stateDir, 'web-tls');
  const key = path.join(dir, 'key.pem');
  const cert = path.join(dir, 'cert.pem');
  if (!(await exists(key)) || !(await exists(cert))) {
    await mkdir(dir, { recursive: true });
    await runFn('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '3650', '-keyout', key, '-out', cert,
      '-subj', `/CN=${hostname}`, '-addext', `subjectAltName=DNS:${hostname},DNS:${hostname}.local`]);
    await chmod(key, 0o600);
    logger.info('web.tlsCreated', { cert, days: 3650, hostname });
  }
  return { cert: await readFile(cert), key: await readFile(key) };
}
