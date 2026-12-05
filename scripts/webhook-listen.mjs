// Webhook listener for trying the subscription API (dev tool, runs on the PC or any LAN host).
// Listens for the engine's event POSTs, subscribes itself, prints each event, and unsubscribes
// on Ctrl+C.
//
//   node scripts/webhook-listen.mjs [engine=http://10.10.42.53:8080] [port=8099] [token]
//
// Subscribes to every cause, every effect list, every channel and the phone. The listener's own
// address is the local IPv4 on the same /24 as the engine (the engine only posts to its LAN).

import http from 'node:http';
import os from 'node:os';

const engine = new URL(process.argv[2] ?? 'http://10.10.42.53:8080');
const port = Number(process.argv[3] ?? 8099);
const token = process.argv[4] ?? process.env.CEE_TOKEN ?? process.env.TARDIS_TOKEN ?? '';
const headers = { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) };

const prefix = engine.hostname.split('.').slice(0, 3).join('.') + '.';
const me = Object.values(os.networkInterfaces()).flat().find((a) => a && (a.family === 'IPv4' || a.family === 4) && a.address.startsWith(prefix))?.address;
if (!me) {
  console.error(`no local address on ${prefix}0/24 — run this on the engine's LAN`);
  process.exit(2);
}

const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', (d) => (body += d));
  req.on('end', () => {
    res.writeHead(204).end();
    try {
      const e = JSON.parse(body);
      const when = new Date(e.ts).toLocaleTimeString();
      const detail = e.state ? `${e.was ?? '?'} → ${e.state}` : e.source ? `from ${e.source}` : '';
      console.log(`${when}  ${e.event.padEnd(10)} ${String(e.name).padEnd(24)} ${detail}`);
    } catch {
      console.log('(not JSON)', body.slice(0, 200));
    }
  });
});
await new Promise((r) => server.listen(port, '0.0.0.0', r));

const sub = await fetch(new URL('/api/subscriptions', engine), {
  method: 'POST', headers,
  body: JSON.stringify({ url: `http://${me}:${port}/hook`, name: 'webhook-listen', events: [{ cause: '*' }, { effectList: '*' }, { channel: '*' }, { phone: true }] }),
});
const s = await sub.json();
if (!sub.ok) {
  console.error(`subscribe failed (${sub.status}): ${s.error}`);
  process.exit(1);
}
console.log(`listening on http://${me}:${port}/hook — subscription ${s.id}; Ctrl+C to unsubscribe and stop`);

process.on('SIGINT', async () => {
  const r = await fetch(new URL(`/api/subscriptions/${s.id}`, engine), { method: 'DELETE', headers }).catch(() => null);
  console.log(`\nunsubscribed (${r?.status ?? 'engine unreachable'})`);
  process.exit(0);
});
