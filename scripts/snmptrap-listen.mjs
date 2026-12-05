#!/usr/bin/env node
// A tiny SNMP trap receiver for bench tests: prints each SNMPv2c trap it gets, decoded.
//   node scripts/snmptrap-listen.mjs [port]      (default 1162; 162 needs admin rights)
// Decodes BER generically (X.690): SEQUENCE / PDU contexts, INTEGER, OCTET STRING, OID, TimeTicks.

import dgram from 'node:dgram';

const port = Number(process.argv[2] ?? 1162);
const TAGS = { 0x02: 'INTEGER', 0x04: 'OCTET STRING', 0x05: 'NULL', 0x06: 'OID', 0x30: 'SEQUENCE', 0x40: 'IpAddress',
  0x41: 'Counter32', 0x42: 'Gauge32', 0x43: 'TimeTicks', 0xa7: 'SNMPv2-Trap-PDU', 0xa4: 'Trap-PDU (v1)' };

function decode(buf, at = 0, end = buf.length) {
  const out = [];
  while (at < end) {
    const tag = buf[at++];
    let len = buf[at++];
    if (len & 0x80) {
      const n = len & 0x7f;
      len = 0;
      for (let i = 0; i < n; i++) len = len * 256 + buf[at++];
    }
    const body = buf.subarray(at, at + len);
    let value;
    if (tag === 0x30 || (tag & 0xa0) === 0xa0) value = decode(buf, at, at + len);
    else if (tag === 0x02 || tag === 0x41 || tag === 0x42 || tag === 0x43) value = body.length ? body.readIntBE(0, Math.min(6, body.length)) : 0;
    else if (tag === 0x04) value = body.toString('utf8');
    else if (tag === 0x06) {
      const arcs = [Math.floor(body[0] / 40), body[0] % 40];
      for (let i = 1, v = 0; i < body.length; i++) {
        v = v * 128 + (body[i] & 0x7f);
        if (!(body[i] & 0x80)) { arcs.push(v); v = 0; }
      }
      value = arcs.join('.');
    } else value = body.toString('hex');
    out.push({ type: TAGS[tag] ?? `0x${tag.toString(16)}`, value });
    at += len;
  }
  return out;
}

const sock = dgram.createSocket('udp4');
sock.on('message', (msg, rinfo) => {
  try {
    const [m] = decode(msg);
    const [version, community, pdu] = m.value;
    const [reqId, , , binds] = pdu.value;
    console.log(`\n${new Date().toISOString()} trap from ${rinfo.address}:${rinfo.port} — ${pdu.type}, v${version.value === 1 ? '2c' : version.value + 1}, community '${community.value}', request ${reqId.value}`);
    for (const b of binds.value) console.log(`  ${b.value[0].value} = ${b.value[1].type} ${b.value[1].value}`);
  } catch (err) {
    console.log(`undecodable datagram from ${rinfo.address}: ${err.message} (${msg.toString('hex')})`);
  }
});
sock.bind(port, () => console.log(`listening for SNMP traps on UDP ${port}`));
