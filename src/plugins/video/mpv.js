// Player transports for the screen (screen.js): mpv kept running full screen on the display, driven
// over its JSON IPC socket (https://mpv.io/manual/stable/#json-ipc), and a simulated one for PCs and
// tests. Both: { send(command[]) → Promise<reply>, on('event' | 'down' | 'up', fn), close() }.
//
// mpv runs with no window system (Raspberry Pi OS Lite): straight to the display through DRM/KMS.
// It idles on black between files (--idle --force-window), holds images (--image-display-duration=inf)
// and goes back to idle when a video ends (--keep-open=no). If it exits it is started again after 2 s.
// [VERIFY on hardware] the default output options on a Pi with a screen (decisions.md 2026-11-24).

import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';

export const HDMI_AUDIO = 'alsa/hdmi:CARD=vc4hdmi,DEV=0';

/** mpv's command line for the plugin settings. audio: '' (none) | 'hdmi' | 'alsa' | an mpv audio-device. */
export function mpvArgs({ socket, audio = '', alsaDevice = '', extraArgs = '' }) {
  const out = [
    '--idle=yes', '--force-window=yes', '--fullscreen', '--no-terminal', '--really-quiet',
    '--no-osc', '--no-osd-bar', '--osd-level=0', '--no-input-default-bindings', '--input-vo-keyboard=no',
    '--cursor-autohide=always', '--image-display-duration=inf', '--keep-open=no',
    '--vo=gpu', '--gpu-context=drm', '--hwdec=auto-safe', `--input-ipc-server=${socket}`,
  ];
  if (!audio) out.push('--aid=no');
  else if (audio === 'hdmi') out.push(`--audio-device=${HDMI_AUDIO}`);
  else if (audio === 'alsa') out.push(`--audio-device=alsa/${alsaDevice}`);
  else out.push(`--audio-device=${audio}`);
  return [...out, ...String(extraArgs).trim().split(/\s+/).filter(Boolean)]; // later options win in mpv
}

/** Lines from mpv's socket → replies (by request_id) and events. */
export function createIpcCodec(onReply, onEvent) {
  let buf = '';
  return (chunk) => {
    buf += chunk;
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      if (msg.event) onEvent(msg);
      else if (msg.request_id != null) onReply(msg);
    }
  };
}

export function createMpvTransport({ binary = 'mpv', args, logger, restartMs = 2000 }) {
  const ev = new EventEmitter();
  const socket = path.join(os.tmpdir(), `cee-mpv-${process.pid}.sock`);
  const pending = new Map(); // request_id → { resolve, reject, timer }
  let nextId = 1;
  let child = null;
  let conn = null;
  let closing = false;
  let restartTimer = null;

  const failAll = (why) => {
    for (const p of pending.values()) {
      clearTimeout(p.timer);
      p.reject(new Error(why));
    }
    pending.clear();
  };
  const onReply = (msg) => {
    const p = pending.get(msg.request_id);
    if (!p) return;
    pending.delete(msg.request_id);
    clearTimeout(p.timer);
    if (msg.error && msg.error !== 'success') p.reject(new Error(`mpv: ${msg.error}`));
    else p.resolve(msg);
  };

  function connect(triesLeft) {
    const c = net.createConnection(socket);
    c.setEncoding('utf8');
    c.on('connect', () => {
      conn = c;
      logger.info('video.playerUp', { socket });
      ev.emit('up');
    });
    c.on('data', createIpcCodec(onReply, (m) => ev.emit('event', m)));
    c.on('error', () => {
      if (conn !== c && triesLeft > 0 && !closing && child) setTimeout(() => connect(triesLeft - 1), 100);
    });
    c.on('close', () => {
      if (conn === c) conn = null;
    });
  }

  function launch() {
    restartTimer = null;
    try {
      fs.rmSync(socket, { force: true });
    } catch { /* not there */ }
    child = spawn(binary, args(socket), { stdio: ['ignore', 'ignore', 'pipe'] });
    let errText = '';
    child.stderr.on('data', (d) => { errText = (errText + d).slice(-500); });
    child.on('error', (err) => logger.error('video.playerFailed', { binary, message: err.message }));
    child.on('exit', (code, signal) => {
      child = null;
      conn?.destroy();
      conn = null;
      failAll('player stopped');
      ev.emit('down');
      if (closing) return;
      logger.error('video.playerExited', { code, signal, stderr: errText.trim() || undefined, restartInSec: restartMs / 1000 });
      restartTimer = setTimeout(launch, restartMs);
    });
    connect(50); // mpv makes the socket a moment after it starts
  }

  launch();
  return {
    on: (name, fn) => ev.on(name, fn),
    send(command) {
      if (!conn) return Promise.reject(new Error('player not running'));
      const id = nextId++;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`mpv: no reply to ${command[0]}`));
        }, 5000);
        pending.set(id, { resolve, reject, timer });
        conn.write(`${JSON.stringify({ command, request_id: id })}\n`);
      });
    },
    async close() {
      closing = true;
      clearTimeout(restartTimer);
      failAll('closing');
      const c = child;
      if (!c) return;
      await new Promise((resolve) => {
        const t = setTimeout(() => { c.kill('SIGKILL'); resolve(); }, 2000);
        c.once('exit', () => { clearTimeout(t); resolve(); });
        c.kill('SIGTERM');
      });
      try {
        fs.rmSync(socket, { force: true });
      } catch { /* gone */ }
    },
  };
}

/**
 * The simulated player: answers like mpv, logs what would be shown. A video "plays" for
 * videoSec seconds (a looped one until stopped); images stay until replaced.
 */
export function createSimulatedTransport({ logger, videoSec = 5, isVideo = (f) => VIDEO_EXT.test(f) }) {
  const ev = new EventEmitter();
  let entry = 0;
  let loop = false;
  let playing = null; // { id, timer }
  const end = (reason) => {
    if (!playing) return;
    clearTimeout(playing.timer);
    const id = playing.id;
    playing = null;
    queueMicrotask(() => ev.emit('event', { event: 'end-file', reason, playlist_entry_id: id }));
  };
  return {
    on: (name, fn) => ev.on(name, fn),
    async send(command) {
      const [cmd, a, b] = command;
      if (cmd === 'set_property' && a === 'loop-file') loop = b === 'inf';
      if (cmd === 'stop') {
        end('stop');
        logger.info('video.simulated', { action: 'blank' });
      }
      if (cmd === 'loadfile') {
        end('stop');
        const id = ++entry;
        const video = isVideo(a);
        logger.info('video.simulated', { action: video ? 'play' : 'show', file: a, ...(video && loop ? { loop: true } : {}) });
        playing = { id, timer: video && !loop ? setTimeout(() => end('eof'), videoSec * 1000) : null };
        queueMicrotask(() => ev.emit('event', { event: 'start-file', playlist_entry_id: id }));
        return { request_id: 0, error: 'success', data: { playlist_entry_id: id } };
      }
      return { request_id: 0, error: 'success' };
    },
    async close() {
      if (playing) clearTimeout(playing.timer);
      playing = null;
    },
  };
}

export const VIDEO_EXT = /\.(mp4|m4v|mkv|mov|webm|avi|ts|mpg|mpeg)$/i;
