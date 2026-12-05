// SNMP trap plugin — the worked example of a third-party plugin (docs/plugins.md).
//
// Adds the snmptrap conduit (pick it as a sub-effect's channel) with one command:
//     SNMP_TRAP oid=<trap OID> [<varbind OID>=<value> …]
// OIDs starting with "." are relative to [plugin.snmptrap] enterprise (e.g. oid=.1 →
// 1.3.6.1.4.1.32473.1). A value is sent as an INTEGER when it is a whole number, otherwise as an
// OCTET STRING; quote text with spaces: .2="pump ran 5 times". {sys.var.x} / {sys.time.hour} in a value fill in when
// the step runs, like EMAIL text.
//
// Sends an SNMPv2c SNMPv2-Trap-PDU (RFC 3416 §4.2.6, PDU tag [7] = 0xA7) over UDP:
//   Message ::= SEQUENCE { version INTEGER (1 = v2c), community OCTET STRING, data PDU }
//   PDU ::= [7] { request-id, error-status 0, error-index 0, variable-bindings }
// variable-bindings start with sysUpTime.0 (TimeTicks) and snmpTrapOID.0 (RFC 3416 §4.2.6).
// No dependencies: the BER encoder below is the whole of it (X.690 definite-length encoding).

import dgram from 'node:dgram';

// ------------------------------------------------------------------ BER (X.690)

function len(n) {
  if (n < 0x80) return Buffer.from([n]);
  const bytes = [];
  for (let v = n; v > 0; v >>= 8) bytes.unshift(v & 0xff);
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}
const tlv = (tag, content) => Buffer.concat([Buffer.from([tag]), len(content.length), content]);

/** INTEGER: two's complement, shortest form. */
function int(n, tag = 0x02) {
  const bytes = [];
  let v = BigInt(n);
  // Take low bytes until what is left is pure sign extension of the top byte's sign bit.
  do {
    bytes.unshift(Number(v & 0xffn));
    v >>= 8n;
  } while (!((v === 0n && (bytes[0] & 0x80) === 0) || (v === -1n && (bytes[0] & 0x80) !== 0)));
  return tlv(tag, Buffer.from(bytes));
}
/** Unsigned 32-bit application types (TimeTicks = 0x43): a leading 0 keeps them positive. */
const uint32 = (n, tag) => int(BigInt(n) & 0xffffffffn, tag);
const octets = (s) => tlv(0x04, Buffer.from(String(s), 'utf8'));

/** OBJECT IDENTIFIER: first two arcs as 40·a + b, every arc base-128 with continuation bits. */
function oid(dotted) {
  const arcs = dotted.split('.').map(Number);
  const out = [];
  const arc = (v) => {
    const b = [v & 0x7f];
    for (v = Math.floor(v / 128); v > 0; v = Math.floor(v / 128)) b.unshift((v & 0x7f) | 0x80);
    out.push(...b);
  };
  arc(arcs[0] * 40 + arcs[1]);
  for (const a of arcs.slice(2)) arc(a);
  return tlv(0x06, Buffer.from(out));
}
const seq = (...parts) => tlv(0x30, Buffer.concat(parts));

const SYS_UPTIME = '1.3.6.1.2.1.1.3.0';
const SNMP_TRAP_OID = '1.3.6.1.6.3.1.1.4.1.0';

/**
 * The whole UDP payload of an SNMPv2c trap.
 * @param {{ community: string, requestId: number, uptimeCs: number, trapOid: string, varbinds: [string, string|number][] }} t
 */
export function encodeTrap({ community, requestId, uptimeCs, trapOid, varbinds = [] }) {
  const vb = (o, value) => seq(oid(o), value);
  const binds = seq(
    vb(SYS_UPTIME, uint32(uptimeCs ?? 0, 0x43)),
    vb(SNMP_TRAP_OID, oid(trapOid)),
    ...varbinds.map(([o, v]) => vb(o, typeof v === 'number' ? int(v) : octets(v))),
  );
  const pdu = tlv(0xa7, Buffer.concat([int(requestId), int(0), int(0), binds]));
  return seq(int(1), octets(community), pdu);
}

// ------------------------------------------------------------------ the SNMP_TRAP step

const OID_RE = /^\.?\d+(\.\d+)*$/;

/** Parse "SNMP_TRAP oid=… [k=v …]" → { trapOid, varbinds }; errors carry the 1-based column. */
function parse(text, { StepError }) {
  const kw = 'SNMP_TRAP';
  const pairs = [];
  const re = /\s*([^\s=]+)=("([^"]*)"|\S+)/gy;
  let pos = kw.length;
  while (pos < text.length) {
    if (/^\s*$/.test(text.slice(pos))) break;
    re.lastIndex = pos;
    const m = re.exec(text);
    if (!m) throw new StepError('expected <oid>=<value> pairs, e.g. SNMP_TRAP oid=.1 .2="pump ran"', pos + 2);
    pairs.push({ key: m[1], value: m[3] ?? m[2], column: m.index + m[0].length - m[0].trimStart().length + 1 });
    pos = re.lastIndex;
  }
  const head = pairs.shift();
  if (!head || head.key !== 'oid') throw new StepError('SNMP_TRAP needs oid=<trap OID> first', (head?.column ?? kw.length + 2));
  if (!OID_RE.test(head.value)) throw new StepError(`'${head.value}' is not an OID (digits and dots)`, head.column + 4);
  for (const p of pairs) if (!OID_RE.test(p.key)) throw new StepError(`'${p.key}' is not an OID (digits and dots)`, p.column);
  return { trapOid: head.value, varbinds: pairs.map((p) => [p.key, p.value]) };
}

// ------------------------------------------------------------------ the plugin

export const plugin = {
  id: 'snmptrap',
  name: 'SNMP traps (SNMPv2c)',
  apiVersion: 1,
  // The editor's Help popup: what the plugin does, and each setting (docs/plugins.md §Schema).
  help: 'Sends SNMPv2c traps to a network monitoring system: SNMP_TRAP in a sub-effect on channel snmptrap.',
  // [plugin.snmptrap] settings. Field descriptors are plain objects (docs/plugins.md §Schema).
  schema: {
    fields: {
      enabled: { type: 'bool', default: false, help: 'Ticked: the plugin is loaded. Unticked: it is not loaded at all.' },
      target: { type: 'string', default: '', requiredWhenEnabled: true, help: 'The trap receiver: a host name or address.' }, // the trap receiver (host or address)
      port: { type: 'int', default: 162, min: 1, max: 65535, help: 'The receiver\'s UDP port (162 is standard).' },
      community: { type: 'string', secret: true, requiredWhenEnabled: true, help: 'The SNMP community string, in the secrets file.' }, // in the secrets file
      // Base for relative OIDs. 32473 is IANA's example enterprise number (RFC 5612): use your own.
      enterprise: { type: 'string', default: '1.3.6.1.4.1.32473', pattern: /^\d+(\.\d+)+$/, patternMessage: 'a dotted OID',
        help: 'The OID that OIDs starting with "." are under. 1.3.6.1.4.1.32473 is the example number from RFC 5612: use your own.' },
    },
  },
  // A conduit: sub-effects on channel = snmptrap use SNMP_TRAP (+ the common logic steps).
  provides: () => ({ inputs: [], channels: [{ name: 'snmptrap', kind: 'snmptrap', conduit: true, label: 'SNMP traps' }] }),
  steps: [{ kind: 'snmpTrap', keyword: 'SNMP_TRAP', channelKinds: ['snmptrap'], instant: true, parse,
    // For the editor's script helper: {arg} = a value to fill in, [ … ] = optional.
    help: { syntax: 'SNMP_TRAP oid={oid} [{varOid}={value}]', description: 'Send an SNMPv2c trap to [plugin.snmptrap] target. OIDs starting with "." are under the enterprise OID; add more OID=value pairs as needed.', args: { oid: 'trap OID, e.g. .1', varOid: 'e.g. .2', value: 'text or a whole number' } } }],
};

export function create(ctx) {
  const cfg = ctx.config;
  const started = Date.now();
  const abs = (o) => (o.startsWith('.') ? `${cfg.enterprise}${o}` : o);
  let socket = null;
  let requestId = Math.floor(Math.random() * 0x7fffffff);

  function send(run, step) {
    const trap = {
      community: cfg.community ?? '',
      requestId: (requestId = (requestId + 1) & 0x7fffffff),
      uptimeCs: Math.floor((Date.now() - started) / 10) >>> 0,
      trapOid: abs(step.trapOid),
      varbinds: step.varbinds.map(([o, v]) => {
        const text = run.interpolate ? run.interpolate(v) : v;
        return [abs(o), /^-?\d+$/.test(text) ? Number(text) : text];
      }),
    };
    const fields = { trapOid: trap.trapOid, target: `${cfg.target}:${cfg.port}`, varbinds: trap.varbinds.length };
    if (ctx.simulate) return ctx.logger.info('snmp.trap', { ...fields, simulated: true }); // simulated: nothing sent
    socket.send(encodeTrap(trap), cfg.port, cfg.target, (err) => {
      if (err) ctx.logger.warn('snmp.sendFailed', { ...fields, message: err.message });
      else ctx.logger.info('snmp.trap', fields);
    });
  }

  return {
    init() {
      if (!ctx.simulate) {
        socket = dgram.createSocket('udp4');
        socket.on('error', (err) => ctx.logger.warn('snmp.socketError', { message: err.message }));
        socket.unref(); // never keeps the engine alive
      }
    },
    attach({ executor }) {
      executor.registerStepRuntime('snmpTrap', { onEnter: (run, step) => void send(run, step) });
    },
    stop() {
      socket?.close();
    },
  };
}
