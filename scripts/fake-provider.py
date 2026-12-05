#!/usr/bin/env python3
"""A fake SIP provider for testing the engine's trunks (decisions.md 2026-11-18) — standard library
only, no Asterisk needed. Run on the PC; point a [plugin.sip] trunk.<name> row at it.

  py -3 scripts/fake-provider.py --user tardis --password secret            # provider on UDP 5070
  py -3 scripts/fake-provider.py ... --call 5551234                         # also call the Pi on that DID

What it does (RFC 3261 behaviour as a registrar / proxy-ish UAS would show it):
  REGISTER  without valid credentials → 401 with WWW-Authenticate (SHA-256, then MD5; qop="auth",
            RFC 7616 / 8760); with them → 200 with the Contact and ;expires=<--expires>.
  INVITE    from the trunk → 407 with Proxy-Authenticate first (like many providers); with valid
            Proxy-Authorization → 100, 180, then 200 + SDP after --answer-delay; the audio is echoed
            back (you hear yourself through the trunk). BYE / CANCEL handled; non-2xx ACKs absorbed.
  --call D  once registered (or at once with --to HOST:PORT): INVITE sip:D@<the trunk's contact>,
            plays a 440 Hz tone (PCMU) for --hold seconds, then BYE.
Retransmitted requests get the same response again. Windows may ask to let Python through the
firewall: allow it on the private network, or the Pi's packets never arrive.
"""

import argparse
import hashlib
import math
import os
import random
import re
import socket
import struct
import threading
import time

p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
p.add_argument('--bind', default='0.0.0.0')
p.add_argument('--port', type=int, default=5070)
p.add_argument('--address', help='our address in Contact / SDP (default: the one facing the Pi)')
p.add_argument('--realm', default='pbx')
p.add_argument('--user', default='tardis', help='the trunk account (its auth user)')
p.add_argument('--password', default='secret')
p.add_argument('--algorithms', default='SHA-256,MD5', help='offered, in order (SHA-256,MD5 | MD5 | SHA-256)')
p.add_argument('--expires', type=int, default=120)
p.add_argument('--no-invite-auth', action='store_true', help='accept INVITEs without a 407 challenge')
p.add_argument('--answer-delay', type=float, default=2.0)
p.add_argument('--call', metavar='DID', help='place a call to the Pi on this number')
p.add_argument('--to', metavar='HOST:PORT', help='where to send --call (default: the registered contact)')
p.add_argument('--hold', type=float, default=15.0, help='seconds of tone on --call before BYE')
a = p.parse_args()

HASH = {'SHA-256': hashlib.sha256, 'MD5': hashlib.md5}
OFFER = [x.strip().upper() for x in a.algorithms.split(',') if x.strip().upper() in HASH]
sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
sock.bind((a.bind, a.port))
lock = threading.Lock()
cache = {}            # (branch, method) -> (response bytes, addr): retransmissions
registered = {}       # contact uri -> (addr, expires_at)
calls = {}            # call-id -> dict
nonces = set()


import queue

_log_q = queue.Queue()


def _printer():
    # Printing happens here, not in the SIP loop: a Windows console paused by a mouse selection
    # (QuickEdit "Select") blocks print(), and must never stop the provider answering.
    while True:
        print(*_log_q.get(), flush=True)


threading.Thread(target=_printer, daemon=True).start()


def log(*args):
    _log_q.put((time.strftime('%H:%M:%S'), *args))


# ------------------------------------------------------------------ messages

def parse(data):
    text = data.decode('utf-8', 'replace')
    head, _, body = text.partition('\r\n\r\n')
    lines = head.split('\r\n')
    first = lines[0]
    headers = []
    for ln in lines[1:]:
        if ln[:1] in (' ', '\t') and headers:
            headers[-1] = (headers[-1][0], headers[-1][1] + ' ' + ln.strip())
        elif ':' in ln:
            k, v = ln.split(':', 1)
            headers.append((k.strip().lower(), v.strip()))
    compact = {'v': 'via', 'f': 'from', 't': 'to', 'i': 'call-id', 'm': 'contact', 'l': 'content-length', 'c': 'content-type'}
    headers = [(compact.get(k, k), v) for k, v in headers]
    m = {'first': first, 'headers': headers, 'body': body}
    if first.startswith('SIP/2.0'):
        m['status'] = int(first.split()[1])
    else:
        m['method'], m['uri'] = first.split()[0], first.split()[1]
    return m


def hget(m, name, default=None):
    for k, v in m['headers']:
        if k == name:
            return v
    return default


def hall(m, name):
    return [v for k, v in m['headers'] if k == name]


def build(first, headers, body=''):
    out = [first] + [f'{k}: {v}' for k, v in headers]
    out.append(f'Content-Length: {len(body.encode())}')
    return ('\r\n'.join(out) + '\r\n\r\n' + body).encode()


def respond(req, addr, status, reason, extra=(), body='', to_tag=None):
    to = hget(req, 'to')
    if to_tag and ';tag=' not in to:
        to += f';tag={to_tag}'
    vias = hall(req, 'via')
    if vias:  # RFC 3581: fill rport / received on the top Via
        top = vias[0]
        top = re.sub(r';rport(?=;|$)', f';rport={addr[1]}', top)
        if f'received=' not in top:
            top += f';received={addr[0]}'
        vias = [top] + vias[1:]
    hs = [('Via', v) for v in vias] + [('From', hget(req, 'from')), ('To', to), ('Call-ID', hget(req, 'call-id')), ('CSeq', hget(req, 'cseq'))]
    hs += list(extra)
    if body:
        hs.append(('Content-Type', 'application/sdp'))
    data = build(f'SIP/2.0 {status} {reason}', hs, body)
    sock.sendto(data, addr)
    branch = re.search(r'branch=([^;\s]+)', vias[0]).group(1) if vias else ''
    cache[(branch, req['method'])] = (data, addr)
    log('->', addr, status, reason, req['method'])
    return data


# ------------------------------------------------------------------ digest (RFC 7616 / 8760)

def challenge(header_name):
    nonce = os.urandom(12).hex()
    nonces.add(nonce)
    return [(header_name, f'Digest realm="{a.realm}", nonce="{nonce}", algorithm={alg}, qop="auth"') for alg in OFFER]


def params(value):
    return {k.lower(): (q if q is not None and q != '' else t) for k, q, t in re.findall(r'([A-Za-z0-9_-]+)\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^\s,]+))', value)}


def verify(req, header_name):
    for value in hall(req, header_name):
        if not value.lower().startswith('digest'):
            continue
        c = params(value[6:])
        alg = (c.get('algorithm') or 'MD5').upper()
        if alg not in HASH or c.get('realm') != a.realm or c.get('nonce') not in nonces:
            continue
        H = lambda s: HASH[alg](s.encode()).hexdigest()
        ha1 = H(f"{c.get('username')}:{a.realm}:{a.password}")
        ha2 = H(f"{req['method']}:{c.get('uri')}")
        if c.get('qop') == 'auth':
            want = H(f"{ha1}:{c['nonce']}:{c.get('nc')}:{c.get('cnonce')}:auth:{ha2}")
        else:
            want = H(f"{ha1}:{c['nonce']}:{ha2}")
        ok = c.get('username') == a.user and c.get('response', '').lower() == want
        log('   credentials', 'OK' if ok else 'WRONG', f"user={c.get('username')} alg={alg} qop={c.get('qop')}")
        return ok
    return None  # none for our realm


# ------------------------------------------------------------------ media

def ulaw(sample):
    """16-bit linear PCM → G.711 mu-law (the standard segment encoder)."""
    bias, clip = 0x84, 32635
    sign = 0x80 if sample < 0 else 0
    sample = min(abs(sample), clip) + bias
    exp = 7
    mask = 0x4000
    while exp > 0 and not (sample & mask):
        exp -= 1
        mask >>= 1
    mant = (sample >> (exp + 3)) & 0x0F
    return ~(sign | (exp << 4) | mant) & 0xFF


TONE = bytes(ulaw(int(8000 * math.sin(2 * math.pi * 440 * n / 8000))) for n in range(8000))  # 1 s of 440 Hz


def rtp_socket():
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    for port in range(30000, 30100, 2):
        try:
            s.bind((a.bind, port))
            return s, port
        except OSError:
            continue
    raise SystemExit('no free RTP port')


def echo(call):
    """Send every RTP packet back where it came from (you hear yourself)."""
    s = call['rtp']
    s.settimeout(0.5)
    n = 0
    while not call.get('ended'):
        try:
            data, src = s.recvfrom(2048)
        except socket.timeout:
            continue
        except OSError:
            break
        s.sendto(data, src)
        n += 1
    log('   echo stopped after', n, 'packets')


def tone(call, dest, seconds):
    s = call['rtp']
    seq, ts, ssrc = random.randint(0, 65535), random.randint(0, 2**31), random.randint(0, 2**31)
    t0 = time.time()
    k = 0
    while not call.get('ended') and time.time() - t0 < seconds:
        payload = TONE[(k * 160) % 8000:(k * 160) % 8000 + 160]
        s.sendto(struct.pack('!BBHII', 0x80, 0x80 if k == 0 else 0, seq & 0xFFFF, ts & 0xFFFFFFFF, ssrc) + payload, dest)
        seq, ts, k = seq + 1, ts + 160, k + 1
        time.sleep(max(0, t0 + k * 0.02 - time.time()))


def sdp(port):
    return '\r\n'.join(['v=0', f'o=fake 1 1 IN IP4 {ME}', 's=fake provider', f'c=IN IP4 {ME}', 't=0 0',
                        f'm=audio {port} RTP/AVP 0 101', 'a=rtpmap:0 PCMU/8000', 'a=rtpmap:101 telephone-event/8000', 'a=fmtp:101 0-15', 'a=sendrecv', ''])


def sdp_dest(body):
    c = re.search(r'^c=IN IP4 (\S+)', body, re.M)
    m = re.search(r'^m=audio (\d+)', body, re.M)
    return (c.group(1), int(m.group(1))) if c and m else None


# ------------------------------------------------------------------ requests

def on_request(m, addr):
    method = m['method']
    vias = hall(m, 'via')
    branch = re.search(r'branch=([^;\s]+)', vias[0]).group(1) if vias else ''
    if (branch, method) in cache and method != 'ACK':
        data, to = cache[(branch, method)]
        sock.sendto(data, to)
        log('   (retransmission: same response again)')
        return
    if method == 'REGISTER':
        ok = verify(m, 'authorization')
        if not ok:
            return respond(m, addr, 401, 'Unauthorized', challenge('WWW-Authenticate'), to_tag='reg')
        contact = re.search(r'<([^>]+)>', hget(m, 'contact', '')).group(1)
        exp = int(hget(m, 'expires', a.expires))
        if exp == 0:
            registered.pop(contact, None)
            log('   unregistered', contact)
        else:
            exp = min(exp, a.expires)
            registered[contact] = (addr, time.time() + exp)
            log('   registered', contact, 'for', exp, 's')
        return respond(m, addr, 200, 'OK', [('Contact', f'<{contact}>;expires={exp}')] if exp else [], to_tag='reg')
    if method == 'OPTIONS':
        return respond(m, addr, 200, 'OK', to_tag='opt')
    if method == 'INVITE':
        cid = hget(m, 'call-id')
        if ';tag=' in hget(m, 'to'):  # re-INVITE: keep the session
            call = calls.get(cid)
            return respond(m, addr, 200, 'OK', [('Contact', f'<sip:pbx@{ME}:{a.port}>')], sdp(call['rtp_port']) if call else '', to_tag=call['tag'] if call else 'x')
        if not a.no_invite_auth:
            ok = verify(m, 'proxy-authorization')
            if not ok:
                return respond(m, addr, 407, 'Proxy Authentication Required', challenge('Proxy-Authenticate'), to_tag='auth')
        dest = sdp_dest(m['body'])
        s, port = rtp_socket()
        call = {'tag': os.urandom(4).hex(), 'rtp': s, 'rtp_port': port, 'remote': dest, 'addr': addr, 'invite': m}
        calls[cid] = call
        log('   call to', m['uri'], 'from', hget(m, 'from'), '— media', dest)
        respond(m, addr, 100, 'Trying')
        respond(m, addr, 180, 'Ringing', to_tag=call['tag'])

        def answer():
            if call.get('ended'):
                return
            respond(m, addr, 200, 'OK', [('Contact', f'<sip:pbx@{ME}:{a.port}>')], sdp(port), to_tag=call['tag'])
            threading.Thread(target=echo, args=(call,), daemon=True).start()
        threading.Timer(a.answer_delay, answer).start()
        return
    if method == 'ACK':
        return  # 2xx ACK or the ACK of our 401/407: nothing to do
    if method == 'CANCEL':
        call = calls.get(hget(m, 'call-id'))
        respond(m, addr, 200, 'OK', to_tag='c')
        if call and not call.get('ended'):
            call['ended'] = True
            respond(call['invite'], call['addr'], 487, 'Request Terminated', to_tag=call['tag'])
        return
    if method == 'BYE':
        call = calls.pop(hget(m, 'call-id'), None)
        if call:
            call['ended'] = True
            call['rtp'].close()
            log('   call ended by the far end')
        return respond(m, addr, 200 if call else 481, 'OK' if call else 'Call Does Not Exist')
    respond(m, addr, 501, 'Not Implemented', to_tag='x')


# ------------------------------------------------------------------ our call to the Pi (--call)

def call_pi(did):
    if a.to:
        host, port = a.to.split(':')
        target = (host, int(port))
        ruri = f'sip:{did}@{host}:{port}'
    else:
        log('waiting for the trunk to register before calling', did, '...')
        while not registered:
            time.sleep(0.5)
        contact, (addr, _) = next(iter(registered.items()))
        target = addr
        ruri = re.sub(r'^sip:[^@]*@', f'sip:{did}@', contact)
    s, rport = rtp_socket()
    call = {'rtp': s, 'rtp_port': rport, 'tag': os.urandom(4).hex()}
    cid = f'{os.urandom(6).hex()}@fake'
    calls[cid] = call
    branch = 'z9hG4bK' + os.urandom(6).hex()
    hs = [('Via', f'SIP/2.0/UDP {ME}:{a.port};branch={branch};rport'), ('Max-Forwards', '70'),
          ('From', f'"Outside world" <sip:+15559876@{ME}>;tag={call["tag"]}'), ('To', f'<{ruri}>'), ('Call-ID', cid),
          ('CSeq', '1 INVITE'), ('Contact', f'<sip:+15559876@{ME}:{a.port}>'), ('Content-Type', 'application/sdp')]
    inv = build(f'INVITE {ruri} SIP/2.0', hs, sdp(rport))
    call.update(invite_hs=hs, ruri=ruri, target=target, waiting=True, branch=branch)
    log('calling', ruri, 'at', target)
    for wait in (0.5, 1, 2, 4, 4, 4):
        if not call.get('waiting'):
            break
        sock.sendto(inv, target)
        time.sleep(wait)


def on_response(m, addr):
    cid = hget(m, 'call-id')
    call = calls.get(cid)
    cseq = hget(m, 'cseq', '')
    log('<-', addr, m['status'], cseq)
    if not call or 'INVITE' not in cseq or 'invite_hs' not in call:
        return
    call['waiting'] = False
    if m['status'] < 200:
        return
    to = hget(m, 'to')
    # ACK of a non-2xx final: the INVITE's own branch (same transaction, RFC 3261 §17.1.1.3); of a 2xx: a new one (§13.2.2.4)
    ack_branch = call['branch'] if m['status'] >= 300 else 'z9hG4bK' + os.urandom(6).hex()
    ack_hs = [('Via', f'SIP/2.0/UDP {ME}:{a.port};branch={ack_branch};rport'), ('Max-Forwards', '70'),
              ('From', dict(call['invite_hs'])['From']), ('To', to), ('Call-ID', cid), ('CSeq', '1 ACK')]
    contact = re.search(r'<([^>]+)>', hget(m, 'contact', f'<{call["ruri"]}>')).group(1)
    sock.sendto(build(f'ACK {contact if m["status"] < 300 else call["ruri"]} SIP/2.0', ack_hs), call['target'])
    if m['status'] >= 300 or call.get('answered'):
        return
    call['answered'] = True
    dest = sdp_dest(m['body'])
    log('   answered; tone for', a.hold, 's to', dest)

    def run():
        tone(call, dest, a.hold)
        if not call.get('ended'):
            call['ended'] = True
            bye_hs = [('Via', f'SIP/2.0/UDP {ME}:{a.port};branch=z9hG4bK{os.urandom(6).hex()};rport'), ('Max-Forwards', '70'),
                      ('From', dict(call['invite_hs'])['From']), ('To', to), ('Call-ID', cid), ('CSeq', '2 BYE')]
            sock.sendto(build(f'BYE {contact} SIP/2.0', bye_hs), call['target'])
            log('   BYE sent')
    threading.Thread(target=run, daemon=True).start()


# ------------------------------------------------------------------ main

def our_address():
    if a.address:
        return a.address
    probe = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        probe.connect(((a.to or '10.10.42.53:5060').split(':')[0], 5060))
        return probe.getsockname()[0]
    finally:
        probe.close()


ME = our_address()
log(f'fake provider on {ME}:{a.port} (bound {a.bind}) - realm "{a.realm}", account "{a.user}", digest {"/".join(OFFER)}'
    + ('' if not a.no_invite_auth else ', INVITEs unchallenged'))
if a.call:
    threading.Thread(target=call_pi, args=(a.call,), daemon=True).start()
while True:
    data, addr = sock.recvfrom(65535)
    if len(data) < 10 or not data.strip():
        continue  # keep-alive
    try:
        msg = parse(data)
    except Exception as e:  # noqa: BLE001 — a test tool: report and carry on
        log('bad message from', addr, e)
        continue
    log('<-', addr, msg['first']) if 'method' in msg else None
    with lock:
        (on_request if 'method' in msg else on_response)(msg, addr)
