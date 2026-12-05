// Config version 5 → 6 (decisions.md 2026-12-04): listen rows. In plugins.ini:
//   [plugin.syslog] bindAddress = A / udpPort = P  →  listen.main.address = A / listen.main.port = P
//   [plugin.web]    interface = I   / port = P     →  listen.main.address = I / listen.main.port = P
// Each key is renamed in place (its comment kept). A section without the address gets the old default
// (syslog 0.0.0.0, web 127.0.0.1), so it listens exactly where it did. The port line is written only if set.

const RENAME = {
  'plugin.syslog': { bindaddress: 'listen.main.address', udpport: 'listen.main.port', def: '0.0.0.0' },
  'plugin.web': { interface: 'listen.main.address', port: 'listen.main.port', def: '127.0.0.1' },
};

export function listenRows(text) {
  const nl = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = text.split(/\r?\n/);
  const out = [];
  let sec = null;
  let headerAt = -1;
  let sawAddress = false;
  const close = () => {
    if (sec && !sawAddress) out.splice(headerAt + 1, 0, `listen.main.address = ${RENAME[sec].def}   # was the default (scripts/migrate-listen.mjs)`);
  };
  for (const line of lines) {
    const h = /^\s*\[([^\]]+)\]/.exec(line);
    if (h) {
      close();
      const name = h[1].trim().toLowerCase();
      sec = RENAME[name] ? name : null;
      sawAddress = false;
      out.push(line);
      headerAt = out.length - 1;
      continue;
    }
    const kv = sec && /^(\s*)([A-Za-z]+)(\s*=\s*)(.*)$/.exec(line);
    const to = kv && RENAME[sec][kv[2].toLowerCase()];
    if (to) {
      let value = kv[4];
      let eq = kv[3];
      if (to.endsWith('.address')) {
        sawAddress = true;
        if (/^\s*(#.*)?$/.test(value)) { // interface = (empty) meant loopback
          value = `${RENAME[sec].def}${value ? `   ${value.trim()}` : ''}`;
          eq = ' = ';
        }
      }
      out.push(`${kv[1]}${to}${eq}${value}`);
      continue;
    }
    out.push(line);
  }
  close();
  return out.join(nl);
}
