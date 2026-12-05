// SDP offer/answer for one audio stream (RFC 4566, RFC 3264). We only ever answer: the HT801
// offers in its INVITE, we accept PCMU (static payload type 0, RFC 3551) and, if offered,
// telephone-event (RFC 4733) with the payload type the offer chose.

export class SdpError extends Error {}

/** → { address, port, payloads: number[], rtpmap: {pt: 'name/rate'}, telephoneEvent: pt|null, direction } */
export function parseSdp(body) {
  const lines = String(body).split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  let sessionAddr = null;
  let media = null; // the first m=audio section
  let sessionDir = 'sendrecv';
  let inAudio = false;
  let seenMedia = false;
  for (const line of lines) {
    const type = line[0];
    const value = line.slice(2);
    if (line[1] !== '=') continue;
    if (type === 'm') {
      seenMedia = true;
      inAudio = false;
      const m = /^audio (\d+)(?:\/\d+)? (\S+) ([\d ]+)$/.exec(value);
      if (m && !media) {
        media = { port: Number(m[1]), proto: m[2], payloads: m[3].trim().split(/\s+/).map(Number), address: null, rtpmap: {}, fmtp: {}, direction: null };
        inAudio = true;
      }
      continue;
    }
    if (type === 'c') {
      const m = /^IN IP4 (\d+\.\d+\.\d+\.\d+)/.exec(value);
      if (!m) continue;
      if (!seenMedia) sessionAddr = m[1];
      else if (inAudio) media.address = m[1];
      continue;
    }
    if (type === 'a') {
      const dir = /^(sendrecv|sendonly|recvonly|inactive)$/.exec(value)?.[1];
      if (dir) {
        if (!seenMedia) sessionDir = dir;
        else if (inAudio) media.direction = dir;
        continue;
      }
      if (!inAudio) continue;
      let m = /^rtpmap:(\d+) (\S+)$/.exec(value);
      if (m) media.rtpmap[Number(m[1])] = m[2];
      m = /^fmtp:(\d+) (.*)$/.exec(value);
      if (m) media.fmtp[Number(m[1])] = m[2];
    }
  }
  if (!media) throw new SdpError('no m=audio line');
  const address = media.address ?? sessionAddr;
  if (!address) throw new SdpError('no IPv4 c= line');
  const te = media.payloads.find((pt) => /^telephone-event\/8000$/i.test(media.rtpmap[pt] ?? ''));
  return {
    address, port: media.port, proto: media.proto, payloads: media.payloads, rtpmap: media.rtpmap,
    telephoneEvent: te ?? null, direction: media.direction ?? sessionDir,
  };
}

/** PCMU offered? (PT 0 is static; an rtpmap for it, if any, must say PCMU/8000.) */
export function offersPcmu(offer) {
  if (offer.proto !== 'RTP/AVP' || offer.port === 0) return false;
  if (!offer.payloads.includes(0)) return false;
  const map = offer.rtpmap[0];
  return !map || /^PCMU\/8000/i.test(map);
}

/** Our answer: PCMU (+ telephone-event if offered), 20 ms, sendrecv. */
export function buildAnswer({ address, port, sessionId, version = 1, telephoneEvent = null }) {
  const pts = [0, ...(telephoneEvent !== null ? [telephoneEvent] : [])];
  return [
    'v=0',
    `o=cee ${sessionId} ${version} IN IP4 ${address}`,
    's=cee',
    `c=IN IP4 ${address}`,
    't=0 0',
    `m=audio ${port} RTP/AVP ${pts.join(' ')}`,
    'a=rtpmap:0 PCMU/8000',
    ...(telephoneEvent !== null ? [`a=rtpmap:${telephoneEvent} telephone-event/8000`, `a=fmtp:${telephoneEvent} 0-15`] : []),
    'a=ptime:20',
    'a=sendrecv',
    '',
  ].join('\r\n');
}
