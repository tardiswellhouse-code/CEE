// Listen rows (decisions.md 2026-12-04): a service listens on one row per address — listen.<name>.address
// and .port, as the SIP listeners do. address: an IPv4 address of the box, 0.0.0.0 (every interface), or an
// interface's name (wlan0): that one follows the interface's address when it changes (DHCP, Wi-Fi setup).
// Used by [plugin.syslog] and [plugin.web].

import os from 'node:os';

const IPV4 = /^(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$/;
const IFACE = /^[A-Za-z][A-Za-z0-9_.-]{0,14}$/;
export const isIpv4 = (s) => IPV4.test(String(s ?? ''));
const v4 = (a) => a && (a.family === 'IPv4' || a.family === 4);

/** A row's address now: an IPv4 address (or 0.0.0.0) as written; an interface name → its IPv4 address, or null. */
export function resolveAddress(address, nets = os.networkInterfaces()) {
  if (isIpv4(address)) return address;
  return (nets[address] ?? []).find(v4)?.address ?? null;
}

/** What is wrong with a service's listen rows (config check). */
export function listenProblems(rows) {
  const out = [];
  for (const l of rows) {
    if (!isIpv4(l.address) && !IFACE.test(l.address)) out.push(`listen.${l.key}.address '${l.address}' is neither an IPv4 address (0.0.0.0 = all) nor an interface name`);
  }
  rows.forEach((l, i) => {
    for (const o of rows.slice(0, i)) {
      if (o.port !== l.port) continue;
      if (o.address === l.address) out.push(`listen.${l.key}: ${l.address}:${l.port} is already listen.${o.key}`);
      else if (o.address === '0.0.0.0' || l.address === '0.0.0.0') out.push(`listen.${l.key} and listen.${o.key}: 0.0.0.0 on port ${l.port} takes every interface — use another port for the other row`);
    }
  });
  return out;
}

/** Discover: the box's IPv4 interfaces (and "all"), each offered as a listen row on `port`. */
export function discoverListen(rows, port, nets = os.networkInterfaces()) {
  const mine = new Set((rows ?? []).map((l) => l.address));
  const found = [];
  for (const [name, addrs] of Object.entries(nets)) {
    for (const a of addrs ?? []) {
      if (!v4(a) || a.internal) continue;
      const key = name.replace(/[^A-Za-z0-9_]/g, '_').replace(/^[^A-Za-z]+/, '') || 'if';
      const configured = mine.has(a.address) || mine.has(name);
      found.push({ key, label: `${name} ${a.address}`, detail: `${a.cidr ?? a.netmask}${a.mac ? ` · ${a.mac}` : ''}`,
        configured, suggest: configured ? null : { address: a.address, port } });
    }
  }
  found.push({ key: 'all', label: 'all interfaces', detail: '0.0.0.0 — every interface (no other row on the same port)',
    configured: mine.has('0.0.0.0'), suggest: mine.has('0.0.0.0') ? null : { address: '0.0.0.0', port } });
  return { found, notes: ['Add a row per address to listen on. An address from DHCP (Wi-Fi) can change: write the '
    + 'interface\'s name instead (e.g. wlan0) to follow it.'] };
}
