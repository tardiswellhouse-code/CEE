// Video screen (HDMI) — built in, off by default ([plugin.video] enabled = false), like the motor
// HAT: a base capability for props with a screen (decisions.md 2026-11-24). Written only against
// the public plugin API (docs/plugins.md).
//
// One channel, kind screen (default name `screen`): SHOW, PLAY_VIDEO, BLANK, DISPLAY ON|OFF
// (steps.js). It is contested like a light: one effect list at a time owns the screen.
// Player: mpv, kept running full screen straight on the display (no desktop needed), controlled
// over its IPC socket (mpv.js). Install it once on the Pi: sudo apt install mpv.
// Inputs:
//   video.connected  logic   the display is plugged in (the DRM connector's status)
//   video.playback   event   value started | ended | stopped | error, file
// Sound of videos (audio =): '' none; hdmi (the display's speakers); alsa (the same mixed output
// as the engine's sounds, [plugin.alsa] device); or any mpv audio-device.
// HDMI-CEC (cec = true): DISPLAY ON / OFF through cec-ctl (v4l-utils).
// Simulated: no player; what would be shown is logged, a video "plays" for 5 s.

import { execFile } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { createScreen } from './screen.js';
import { createMpvTransport, createSimulatedTransport, mpvArgs } from './mpv.js';
import { videoRuntimes } from './steps.js';

const NAME = /^[A-Za-z][A-Za-z0-9_]*$/;

export const plugin = {
  id: 'video',
  name: 'Video screen (HDMI)',
  apiVersion: 1,
  // The editor's Help popup (decisions.md 2026-12-04).
  help: 'A screen on the HDMI port: scripts on its channel show pictures and play videos (SHOW, PLAY_VIDEO). Inputs '
    + 'tell whether a display is plugged in and when a video starts or ends.',
  schema: {
    fields: {
      enabled: { type: 'bool', default: false, help: 'Ticked: the plugin is loaded. Unticked: it is not loaded at all.' },
      channel: { type: 'string', default: 'screen', nonEmpty: true, pattern: NAME, patternMessage: 'a channel name: letters, digits and _', help: 'The screen\'s channel name in sub-effects.' },
      mediaDir: { type: 'string', default: 'media', nonEmpty: true, path: true, hint: 'images and videos (SHOW / PLAY_VIDEO names are relative to it)', help: 'The folder of pictures and videos; SHOW / PLAY_VIDEO names count from it.' },
      idleImage: { type: 'string', default: '', hint: 'shown when the screen is blank (empty: black)', help: 'The picture shown when nothing is playing (empty = black).' },
      audio: { type: 'string', default: '', hint: "videos' sound: empty = none, hdmi, alsa (the engine's sound output), or an mpv audio-device", help: 'Where a video\'s sound goes: empty = nowhere; hdmi = the screen; alsa = the box\'s sound output; or an mpv audio device name.' },
      player: { type: 'string', default: 'mpv', nonEmpty: true, help: 'The video player program (mpv).' },
      playerArgs: { type: 'string', default: '', hint: 'extra mpv options (they override the built-in ones)', help: 'Extra options for the player.' },
      connector: { type: 'string', default: 'HDMI-A-1', nonEmpty: true, hint: 'the display connector (Discover lists them)', help: 'Which display connector (Discover lists them).' },
      cec: { type: 'bool', default: false, help: 'Let scripts switch the TV on and off over HDMI-CEC (DISPLAY ON / OFF; needs cec-ctl from v4l-utils).' },
      cecDevice: { type: 'string', default: '/dev/cec0', help: 'The CEC device (/dev/cec0 on a Pi).' },
    },
  },
  provides: (v) => ({
    channels: [{ name: v.channel, kind: 'screen', label: 'Screen (HDMI)' }],
    inputs: [
      { name: 'connected', kind: 'logic', label: `Display plugged in (${v.connector})` },
      { name: 'playback', kind: 'event', label: 'Video started, ended, stopped, error', fields: ['value', 'file'] },
    ],
  }),
  // Discover: the display connectors, and whether mpv / cec-ctl are installed.
  async discover(env) {
    if (env.simulate) return { found: [], notes: ['simulated hardware: nothing to discover'] };
    const found = [];
    const notes = [];
    try {
      for (const d of (await env.readdir('/sys/class/drm')).filter((n) => /^card\d+-/.test(n) && !/-Writeback-/.test(n))) {
        const name = d.replace(/^card\d+-/, '');
        const status = (await env.readFile(`/sys/class/drm/${d}/status`).catch(() => '?')).trim();
        found.push({ key: name, label: `display ${name}`, detail: status, configured: name === env.config.connector,
          suggest: name === env.config.connector ? null : { connector: name } });
      }
    } catch (err) {
      notes.push(`display connectors: ${err.message}`);
    }
    for (const [tool, pkg] of [[env.config.player || 'mpv', 'mpv'], ['cec-ctl', 'v4l-utils']]) {
      const r = await env.run('which', [tool]);
      if (!r.stdout.trim()) notes.push(`${tool} is not installed (sudo apt install ${pkg})`);
    }
    return { found, notes };
  },
};

export function create(ctx) {
  const cfg = ctx.config;
  const log = ctx.logger;
  let transport = null;
  let screen = null;
  let poll = null;
  let physAddr = null;

  const cecCtl = (args) => new Promise((resolve) => {
    execFile('cec-ctl', ['-d', cfg.cecDevice, ...args], { timeout: 5000 }, (err, stdout) => {
      if (err) log.warn('video.cecFailed', { args: args.join(' '), message: err.message.split('\n')[0] });
      resolve(err ? null : stdout);
    });
  });
  async function cec(on) {
    if (!cfg.cec) return log.info('video.cecOff', { display: on ? 'on' : 'off', reason: 'cec = false' });
    if (ctx.simulate) return log.info('video.simulated', { action: on ? 'display on' : 'display off' });
    await cecCtl(['--to', '0', on ? '--image-view-on' : '--standby']);
    if (on && physAddr) await cecCtl(['--active-source', `phys-addr=${physAddr}`]); // switch the TV to us
  }

  function readConnector(input) {
    try {
      const dir = readdirSync('/sys/class/drm').find((n) => /^card\d+-/.test(n) && n.endsWith(`-${cfg.connector}`));
      if (!dir) return input.stale(true, `no display connector ${cfg.connector}`);
      input.update(readFileSync(`/sys/class/drm/${dir}/status`, 'utf8').trim() === 'connected' ? 1 : 0);
    } catch (err) {
      input.stale(true, err.message);
    }
  }

  return {
    async init() {
      const rows = ctx.fullConfig?.plugins?.alsa?.sound ?? [];
      const alsaDevice = (rows.find((r) => r.key === 'audio') ?? rows[0])?.device ?? '';
      transport = ctx.simulate
        ? createSimulatedTransport({ logger: log })
        : createMpvTransport({ binary: cfg.player, logger: log,
          args: (socket) => mpvArgs({ socket, audio: cfg.audio, alsaDevice, extraArgs: cfg.playerArgs }) });
      const playback = ctx.input('playback');
      screen = createScreen({ transport, mediaDir: cfg.mediaDir, idleImage: cfg.idleImage, logger: log, onPlayback: (e) => playback.event(e) });
      if (cfg.idleImage) transport.on('up', () => screen.blank()); // the idle image whenever the player (re)starts
      if (cfg.cec && !ctx.simulate) { // become a CEC playback device; remember our HDMI address
        const out = await cecCtl(['--playback', '--osd-name', 'Engine']);
        physAddr = /Physical Address\s*:\s*([0-9a-f.]+)/i.exec(out ?? '')?.[1] ?? null;
      }
      log.info('video.open', { channel: cfg.channel, mediaDir: cfg.mediaDir, audio: cfg.audio || 'none', cec: cfg.cec, ...(ctx.simulate ? { simulated: true } : {}) });
    },
    attach({ executor }) {
      for (const [kind, rt] of Object.entries(videoRuntimes({ screen, cec }))) executor.registerStepRuntime(kind, rt);
      // terminate "| OFF" blanks the screen when the sub-effect ends (not when another list takes it over)
      executor.onRunEnd((run) => {
        if (run.channel === cfg.channel && run.term?.off && run.endReason !== 'preempted') screen.blank();
      });
    },
    async start() {
      const connected = ctx.input('connected');
      if (ctx.simulate) connected.update(1);
      else {
        readConnector(connected);
        poll = setInterval(() => readConnector(connected), 2000);
      }
    },
    async stop() {
      clearInterval(poll);
      await transport?.close();
    },
  };
}
