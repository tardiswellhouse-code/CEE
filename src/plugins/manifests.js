// Built-in plugin manifests (engine v2): what each plugin is, its [plugin.<id>] settings in
// plugins.ini, and the resources those settings provide. Pure data + functions — the config
// loader reads these without opening any hardware; src/plugins/builtin.js adds create().
//
//   schema    { fields, groups, check }  (src/core/schema.js; keyed groups for pins, channels…)
//   provides(values) → { channels: [{ name, kind, …, line }], inputs: [{ name, kind, unit, …, line }] }
//   reserves(values) → ['gpio:17', 'udp:0.0.0.0:5140', …]  two plugins claiming one = config error
//
// Input ids are "<plugin>.<name>" (gpio.pir, onewire.well, file.fan, syslog.messages).

import os from 'node:os';
import { f } from '../core/schema.js';
import { plugin as motorhatPlugin } from './motorhat/index.js';
import { plugin as videoPlugin } from './video/index.js';
import { plugin as mqttPlugin } from './mqtt/index.js';
import { mixerProblems } from '../effects/mixer.js';
import { AOR_RE } from '../sip/credentials.js';
import { listenProblems, discoverListen } from '../lib/listen.js';
import { sourceProblems, SEVERITIES } from '../drivers/syslog.js';
import { parseGpioinfo, parseAsoundCards, parseAlsaDevices, w1Devices } from '../core/discovery.js';

const PORT = { min: 1, max: 65535 };
const NAME = /^[A-Za-z][A-Za-z0-9_]*$/;
const name = (o = {}) => f.string({ pattern: NAME, patternMessage: 'letters, digits and _, starting with a letter', ...o });
const lineOf = (row) => row.line ?? 0;
/** A listen group (decisions.md 2026-12-04): listen.<name>.address / .port — src/lib/listen.js. */
const listenGroup = (port, portHelp) => ({
  keyed: NAME, keyMessage: 'the listener name: letters, digits and _', label: 'Listen on — one row per address (Discover lists this box\'s addresses)',
  fields: {
    address: f.string({ required: true, nonEmpty: true, hint: 'an IPv4 address of this box, 0.0.0.0 for all, or an interface name (wlan0)',
      help: 'An IPv4 address of this box; 0.0.0.0 = every interface; or an interface\'s name (e.g. wlan0), which follows the address that interface has (one from DHCP can change).' }),
    port: f.int({ default: port, ...PORT, help: portHelp }),
  },
});
const enabled = (def = false) => f.bool({ default: def, help: "Ticked: the plugin is loaded. Unticked: it is not loaded at all, and causes or effects that use it become config errors." });

/** The engine's own settings: [engine] (was [system] in hardware.ini). */
// help: the editor's Help popups (decisions.md 2026-12-04): a plugin's `help`, each field's `help`.
export const ENGINE = {
  // Removed 2026-12-04 (decisions.md): the loader names the replacement.
  retiredKeys: {
    bootcompleteeffect: 'pick the effect list sys.startup starts instead (Config → Engine → engine events)',
    logfile: 'the engine logs to the system log (journalctl -u cee); for data over time use APPEND_FILE',
    logretentiondays: 'the system log keeps its own history (journald settings)',
  },
  help: 'The engine\'s own settings: its name, where its files are, logging, and how it starts.',
  fields: {
    name: f.string({ default: 'CEE', help: 'The box\'s name, shown at the top of every page and in emails.' }),
    // The install's folder (decisions.md 2026-11-25): relative paths here and in plugin settings marked
    // path: true count from it. Empty = the folder that holds the engine's folder (~/cee for ~/cee/engine).
    baseDir: f.string({ default: '',
      help: 'The install\'s folder; folder settings that are not a full path count from it. Empty = the folder that holds the engine\'s folder.' }),
    soundDir: f.string({ default: 'sounds', path: true, help: 'Where the sound files are (the folder the editor lists sounds from).' }),
    // Engine-written state (mail spool, SIP bindings and credentials): keep it off any file share.
    // Empty = systemd's StateDirectory ($STATE_DIRECTORY, /var/lib/cee), else <baseDir>/state.
    stateDir: f.string({ default: '', path: true,
      help: 'Where the engine keeps its own files (unsent mail, phone registrations, phone passwords). Keep it off any network share. Empty = /var/lib/cee.' }),
    logLevel: f.enum(['DEBUG', 'INFO', 'WARN', 'ERROR'], { default: 'INFO',
      help: 'How much goes in the log: DEBUG = everything; INFO = normal; WARN = problems only; ERROR = failures only.' }),
    bootDelaySec: f.number({ default: 0, min: 0, max: 300, help: 'Seconds to wait after the engine starts, before any plugin opens its hardware: for a device that is slow to appear after power-up (a USB sound card, a board on the network). 0 = none.' }),
    // No RTC on the Pi: hold chimes and time masks until NTP has synced (setup-notes §12).
    requireTimeSync: f.bool({ default: true,
      help: 'Hold everything with a time mask, and cron causes, until the clock has been set from the internet. A box with no clock battery starts with the wrong time.' }),
    // Hardware plugins run on simulated hardware (PC development, tests); also --simulate. Not shown in the
    // editor (owner 2026-12-04): a development switch, set in the file.
    simulate: f.bool({ default: false, editor: false }),
    // Third-party plugins: one folder each (docs/plugins.md). On the Samba share by owner decision.
    pluginDir: f.string({ default: 'plugins', nonEmpty: true, path: true, // on the share: easy to install (decisions.md 2026-11-25)
      help: 'Where add-on plugins are installed, one folder each.' }),
  },
};

const m = (id, label, o) => ({ id, name: label, apiVersion: 1, ...o });

export const system = m('system', 'System (time sync, SoC temperature, network, power)', {
  help: "The Pi itself: the processor's temperature (input system.socTemp), whether the network is up (system.network) and whether the power supply is too low (system.underVoltage, from the Pi's own monitor). Network and power changes also fire engine events: sys.network.lost / sys.network.back, sys.power.low / sys.power.ok; and sys.clock.synced once the clock is right.",
  schema: { fields: {
    enabled: enabled(true),
    socTempPollSec: f.number({ default: 30, min: 1, help: 'Seconds between temperature readings.' }), // 0 isn't allowed: the input always exists
    // Engine events (decisions.md 2026-12-04)
    networkCheckSec: f.number({ default: 30, min: 0, max: 3600,
      help: 'Seconds between network checks: up = the router (the default gateway) answers. Two checks in a row decide a change, so an outage is noticed in about twice this. 0 = no check.' }),
    powerCheckSec: f.number({ default: 10, min: 0, max: 3600,
      help: "Seconds between checks of the Pi's under-voltage warning (a weak power supply or a long thin cable). 0 = no check." }),
  } },
  provides: (v) => ({ channels: [], inputs: [
    { name: 'socTemp', kind: 'value', unit: '°C', label: 'SoC temperature' },
    ...(v.networkCheckSec > 0 ? [{ name: 'network', kind: 'logic', label: 'Network up (the router answers)' }] : []),
    ...(v.powerCheckSec > 0 ? [{ name: 'underVoltage', kind: 'logic', label: 'Power supply too low (Pi under-voltage)' }] : []),
  ] }),
});

const BCM_PIN = /^([0-9]|1[0-9]|2[0-7])$/;
// Hardware-PWM pins (PWM0/PWM1 on 12/13 and 18/19): left alone — owner decision 2026-11-17.
export const HW_PWM_PINS = [12, 13, 18, 19];
export const gpio = m('gpio', 'Raspberry Pi GPIO', {
  help: "The Pi's GPIO pins: each pin row is an input (a PIR, a switch, a light sensor → a logic input), an on / off output (a relay, a lamp → a channel), or a dimmable PWM output (an LED → a channel). Discover lists every pin and who is using it.",
  schema: {
    fields: {
      enabled: enabled(),
      chip: f.string({ default: 'gpiochip0', nonEmpty: true , help: "The GPIO chip (gpiochip0 on a Raspberry Pi)." }),
      // Pins nothing may use. Default: I²C (2, 3), 1-Wire (4), I²S (18–21) — setup-notes §1.1.
      reservedPins: f.intList({ default: [2, 3, 4, 18, 19, 20, 21], min: 0, max: 27 , help: "Pins nothing here may use, because other hardware needs them: 2, 3 = I²C; 4 = 1-Wire; 18–21 = the sound HAT (I²S)." }),
    },
    groups: {
      // input  → a logic input (bias, activeState, debounceMs)
      // output → an onoff channel (activeState LOW = inverted, safeValue)
      // pwm    → a pwm channel: software PWM from the kernel's pwm-gpio overlay
      //          (dtoverlay=pwm-gpio,gpio=<n> in config.txt; frequency, gamma, maxValue, safeValue)
      pin: { keyed: BCM_PIN, keyMessage: 'a BCM GPIO number 0–27', fields: {
        role: f.enum(['input', 'output', 'pwm'], { default: 'input', help: "input = read it (a logic input); output = switch it on / off (a channel); pwm = dim it (a channel; needs a line in config.txt, shown above)." }),
        name: name({ required: true, nonEmpty: true, help: "The name causes and scripts use: gpio.<name> for an input, <name> for a channel." }),
        label: f.string({ default: '', help: "A friendlier name for the pages (optional)." }),
        // showFor: the editor shows a field only for these roles
        bias: f.enum(['NONE', 'PULL_UP', 'PULL_DOWN'], { default: 'NONE', showFor: ['input'] , help: "The Pi's built-in resistor: PULL_UP for a switch to ground, PULL_DOWN for a switch to 3.3 V, NONE when the device drives the pin itself (most PIRs)." }),
        activeState: f.enum(['HIGH', 'LOW'], { default: 'HIGH' , help: "Which level means active / on: HIGH = 3.3 V; LOW = 0 V (a switch to ground, or a relay board that switches on at 0 V)." }), // LOW: 0 V = active / on
        debounceMs: f.int({ default: 0, min: 0, max: 10000, showFor: ['input'] , help: "Ignore changes shorter than this many milliseconds (a bouncing switch contact). 0 = none." }), // kernel debounce (gpiomon -p)
        frequency: f.int({ default: 200, min: 1, max: 10000, showFor: ['pwm'] , help: "How many times a second the output flicks on and off to dim. 200 Hz is fine for lights." }), // Hz (hrtimer-driven; fine for lights)
        gamma: f.number({ default: 1.0, min: 0.1, max: 5, showFor: ['pwm'] , help: "Brightness curve: 1 = straight; about 2.2 makes a fade look even to the eye." }),
        maxValue: f.int({ default: 4095, min: 1, max: 4095, showFor: ['pwm'] , help: "The brightest it may go, out of 4095 (a cap, e.g. to protect an LED)." }), // duty cap, in 1/4095
        safeValue: f.number({ default: 0, min: 0, max: 1, showFor: ['output', 'pwm'] , help: "The level it is set to when the engine starts and stops (0 = off, 1 = full)." }), // at engine start and stop
      } },
    },
    check: (v) => [
      ...v.pin.filter((p) => v.reservedPins.includes(Number(p.key))).map((p) => `GPIO ${p.key} ('${p.name}') is reserved (reservedPins)`),
      ...v.pin.filter((p) => HW_PWM_PINS.includes(Number(p.key)) && !v.reservedPins.includes(Number(p.key)))
        .map((p) => `GPIO ${p.key} is a hardware-PWM pin and is left alone (use another pin)`),
      ...dupes(v.pin.map((p) => p.name)).map((n) => `two pins are named '${n}'`),
    ],
  },
  provides: (v) => ({
    channels: v.pin.filter((p) => p.role !== 'input').map((p) => ({
      name: p.name, kind: p.role === 'pwm' ? 'pwm' : 'onoff', pin: Number(p.key), label: p.label || p.name,
      activeState: p.activeState, safeValue: p.safeValue,
      ...(p.role === 'pwm' ? { frequency: p.frequency, gamma: p.gamma, maxValue: p.maxValue } : {}), line: lineOf(p) })),
    inputs: v.pin.filter((p) => p.role === 'input').map((p) => ({ name: p.name, kind: 'logic', label: p.label || `GPIO ${p.key}`, pin: Number(p.key),
      bias: p.bias, activeState: p.activeState, debounceMs: p.debounceMs, line: lineOf(p) })),
  }),
  reserves: (v) => v.pin.map((p) => `gpio:${p.key}`),
  // Every BCM pin 0–27: who holds it now (kernel I²C / I²S / 1-Wire, us, nobody), reserved, configured.
  async discover(e) {
    if (e.simulate) return { found: [], notes: ['simulated hardware: nothing to discover'] };
    const r = await e.run('gpioinfo', ['-c', e.config.chip ?? 'gpiochip0']);
    if (r.error) return { found: [], notes: [`gpioinfo failed: ${r.error}`] };
    const configured = new Map((e.config.pin ?? []).map((p) => [Number(p.key), p]));
    // A serial console (console=ttyS0 / serial0 / ttyAMA0) owns the UART pins 14 / 15 even though
    // gpioinfo shows them as free inputs (they are in their UART alt function).
    const cmdline = await e.readFile('/proc/cmdline').catch(() => '');
    const serial = /console=(ttyS0|serial0|ttyAMA0)\b/.test(cmdline);
    // On gpiochip0 the line offset is the BCM number (lines 0 / 1 are named ID_SDA / ID_SCL).
    const found = parseGpioinfo(r.stdout).filter((l) => l.line <= 27).map((l) => ({ ...l, pin: l.line })).map((l) => {
      const mine = configured.get(l.pin);
      const reserved = (e.config.reservedPins ?? []).includes(l.pin);
      const owner = l.consumer && !/^gpio(mon|set)$/.test(l.consumer) ? l.consumer : null;
      const idPin = l.pin <= 1; // ID_SDA / ID_SCL: the HAT ID EEPROM, left alone
      const uart = serial && (l.pin === 14 || l.pin === 15);
      return {
        key: String(l.pin), label: `GPIO ${l.pin}`,
        detail: [l.direction, ...l.flags, owner ? `held by ${owner}` : null].filter(Boolean).join(', '),
        configured: Boolean(mine), inUse: owner ? (owner === 'kernel' ? 'kernel' : `kernel (${owner})`) : idPin ? 'HAT ID EEPROM' : uart ? 'serial console (UART)' : null,
        reserved, hwPwm: HW_PWM_PINS.includes(l.pin),
        suggest: mine || owner || idPin || uart || reserved || HW_PWM_PINS.includes(l.pin) ? null : { name: `gpio${l.pin}`, role: 'input' },
      };
    });
    return { found };
  },
});

export const onewire = m('onewire', 'Raspberry Pi 1-Wire (DS18B20)', {
  help: "DS18B20 temperature probes on the 1-Wire bus: one device row per probe, each a value input (onewire.<name>, °C). Discover lists the probes found, with a reading each.",
  schema: {
    fields: { enabled: enabled(), pollSec: f.number({ default: 60, min: 1 , help: "Seconds between readings." }) },
    groups: {
      device: { keyed: /^28-[0-9a-f]{12}$/, keyMessage: 'a DS18B20 id: 28- and 12 hex digits', fields: {
        name: name({ required: true, nonEmpty: true, help: "The input name: onewire.<name>." }),
        label: f.string({ default: '', help: "A friendlier name for the pages (optional)." }),
        offset: f.number({ default: 0, help: "Calibration: added to every reading, e.g. -0.3." }), // calibration, added to the reading (setup-notes §6B)
      } },
    },
    check: (v) => dupes(v.device.map((d) => d.name)).map((n) => `two devices are named '${n}'`),
  },
  provides: (v) => ({
    channels: [],
    inputs: v.device.map((d) => ({ name: d.name, kind: 'value', unit: '°C', label: d.label || d.key, device: d.key,
      offset: d.offset, line: lineOf(d) })),
  }),
});

// What a watch row's input is: text and lines → event; number → value; json → its kind (decisions.md 2026-12-04).
const watchKind = (w) => (w.format === 'json' ? w.kind : w.format === 'number' ? 'value' : 'event');
export const file = m('file', 'Files (inputs read from files; WRITE_FILE / APPEND_FILE; graphs)', {
  help: 'Reads files as inputs, one watch row each, and lets scripts write files (WRITE_FILE / APPEND_FILE on channel file). '
    + 'A graph row draws a data log that APPEND_FILE writes (a line per reading) on the System page. '
    + 'A watched file is either a status file another program keeps rewriting (format text, number or json: the input is its '
    + 'current contents) or a log another program adds lines to (format lines: each new line is an event, which an event '
    + 'cause tests, e.g. with a pattern).',
  schema: {
    fields: {
      enabled: enabled(true),
      // WRITE_FILE / APPEND_FILE write here only (a plain file name each). On the share by default.
      writeDir: f.string({ default: 'out', nonEmpty: true, path: true, help: 'The only folder WRITE_FILE / APPEND_FILE may write to (scripts give a plain file name).' }),
    },
    groups: {
      watch: { keyed: NAME, keyMessage: 'the input name: letters, digits and _', fields: {
        path: f.string({ required: true, nonEmpty: true, help: 'The file to read: a full path.' }),
        format: f.enum(['text', 'number', 'json', 'lines'], { default: 'text',
          help: 'text: the whole file is the value, and each change is an event. number: the whole file is a number (a value input). '
            + 'json: JSON, and field picks the value. lines: follow a log — each line added to the file is an event (old lines are '
            + 'not replayed after a restart; a file that is replaced or emptied is read again from its start).' }),
        // showWhen: the editor shows a row field only for those values of another field of the row
        field: f.string({ default: '', showWhen: { format: ['json'] }, help: "The value's path in the JSON, e.g. fan or status.state; empty = the whole document." }),
        kind: f.enum(['event', 'value'], { default: 'event', showWhen: { format: ['json'] },
          help: 'What the JSON value is: event = text (an event cause tests it); value = a number (a value cause tests it: above, below …).' }),
        unit: f.string({ default: '', help: 'The unit shown with a number, e.g. °C.' }),
        label: f.string({ default: '', help: 'A friendlier name for the pages (optional).' }),
        pollSec: f.number({ default: 5, min: 0.5, help: 'Seconds between reads (lines: between checks for new lines).' }),
        // Stale: the file missing, unreadable or not modified for staleSec (0 = never stale by age).
        staleSec: f.number({ default: 0, min: 0,
          help: 'The input counts as stale when the file is missing, unreadable, or not changed for this many seconds (0 = never by age). '
            + 'For lines: no new line for that long. An event cause can fire on stale (emitOnStale).' }),
      } },
      // Graphs of data logs (decisions.md 2026-12-08): a file APPEND_FILE writes, drawn on the System page.
      graph: { keyed: NAME, keyMessage: 'the graph name: letters, digits and _', fields: {
        file: f.string({ required: true, nonEmpty: true, help: 'The data log: a file name in writeDir that APPEND_FILE writes, e.g. wellTemp.csv.' }),
        show: f.bool({ default: true, help: 'Ticked: the System page\'s Graphs card offers this graph.' }),
        label: f.string({ default: '', help: 'The name the System page shows (empty = the row name).' }),
        unit: f.string({ default: '', help: 'The unit of the Y values, e.g. °C.' }),
        separator: f.enum(['comma', 'tab', 'semicolon', 'space'], { default: 'comma',
          help: 'What separates the columns on a line. (space: a date and time written with a space between count as two columns.)' }),
        x: f.int({ default: 1, min: 0, max: 50,
          help: 'The column for X (1 = the first). A date and time makes a time axis (a date column followed by a time column, {sys.time.date},{sys.time.clock}, counts as one); numbers make a number axis. 0 = no X column: the lines in order.' }),
        y: f.int({ default: 0, min: 0, max: 50,
          help: 'The column for Y, a number (1 = the first). 0 = the last column, e.g. a log of just the value.' }),
        maxLines: f.int({ default: 5000, min: 10, max: 100000, help: 'Draw at most this many of the last lines.' }),
      } },
    },
    check: (v) => [
      ...v.watch.flatMap((w) => (w.path.startsWith('/') || /^[A-Za-z]:[\\/]/.test(w.path) ? [] : [`watch.${w.key}.path must be an absolute path`])),
      ...(v.graph ?? []).flatMap((g) => (/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(g.file) && !g.file.includes('..') ? []
        : [`graph.${g.key}.file must be a plain file name in writeDir (letters, digits, . _ -), not a path`])),
    ],
  },
  provides: (v) => ({
    channels: [{ name: 'file', kind: 'file', conduit: true, label: 'Files (WRITE_FILE, APPEND_FILE)' }],
    inputs: v.watch.map((w) => ({ name: w.key, kind: watchKind(w), unit: w.unit, label: w.label || w.path, path: w.path,
      ...(watchKind(w) === 'event' ? { fields: ['value'] } : {}),
      format: w.format, field: w.field, pollSec: w.pollSec, staleSec: w.staleSec, line: lineOf(w) })),
  }),
});

const channelRow = (o) => ({ name: name({ required: true, nonEmpty: true, help: "The channel name sub-effects use." }), label: f.string({ default: '', help: "A friendlier name for the pages (optional)." }), ...o });
export const pca9685 = m('pca9685', 'PCA9685 16-channel PWM board (I²C)', {
  help: "A 16-channel dimmer board on I²C (e.g. for LED lights): one ch row per output used, each a channel. Discover finds the board's address.",
  schema: {
    fields: {
      enabled: enabled(),
      i2cBus: f.int({ default: 1, min: 0 , help: "The I²C bus (1 on a Raspberry Pi)." }),
      i2cAddr: f.int({ default: 0x40, min: 0x03, max: 0x77, hex: true , help: "The board's address, set by its solder jumpers (0x40 with none). Discover lists what answers." }),
      frequency: f.int({ default: 1000, min: 24, max: 1526 , help: "The dimming frequency in Hz (24–1526)." }), // PCA9685 limits
    },
    groups: {
      ch: { keyed: /^([0-9]|1[0-5])$/, keyMessage: 'a channel number 0–15', fields: channelRow({
        mode: f.enum(['pwm', 'onoff'], { default: 'pwm' , help: "pwm = dimmable; onoff = just on or off." }),
        maxValue: f.int({ default: 4095, min: 1, max: 4095 , help: "The brightest it may go, out of 4095 (a cap)." }), // pwm: also the duty cap
        gamma: f.number({ default: 1.0, min: 0.1, max: 5 , help: "Brightness curve: 1 = straight; about 2.2 makes a fade look even to the eye." }), // pwm: perceptual curve (setup-notes §12)
        safeValue: f.number({ default: 0, min: 0, max: 1 , help: "The level it is set to when the engine starts and stops (0 = off, 1 = full; onoff: 0.5 or more = on)." }), // at engine start and stop (A9); onoff: ≥ 0.5 = on
      }) },
    },
  },
  provides: (v) => ({
    inputs: [],
    channels: v.ch.map((c) => ({ name: c.name, kind: c.mode, channel: Number(c.key), label: c.label || c.name,
      ...(c.mode === 'pwm' ? { maxValue: c.maxValue, gamma: c.gamma } : {}), safeValue: c.safeValue, line: lineOf(c) })),
  }),
  reserves: (v) => [`i2c:${v.i2cBus}:0x${v.i2cAddr.toString(16)}`],
});

// The Motor HAT plugin is written against the public plugin API only (the worked hardware example).
export const motorhat = motorhatPlugin;
export const video = videoPlugin; // HDMI screen, off by default (src/plugins/video)
export const mqtt = mqttPlugin; // MQTT, off by default, provisional (src/plugins/mqtt)

// Sound outputs (decisions.md 2026-11-24): one sound.<name> row per output the hardware can play at the same
// time (a HAT, HDMI, a USB card) — each is its own channel (kind audio, a pool of maxStreams sounds) with its own
// ALSA device and its own mixer settings, applied at start. A script names the channel: channel = <name>.
export const alsa = m('alsa', 'ALSA sound', {
  discoverRow: 'sound', // Discover's Add makes a sound.<name> row
  help: "Sound output: one sound row per output (a sound HAT, HDMI, a USB card), each a channel that PLAY uses. Several sounds can play at once on one output. Discover lists the sound cards.",
  schema: {
    fields: {
      enabled: enabled(),
      // Seconds of every sound kept in memory from the start (src/effects/soundCache.js), shared by every output:
      // a PLAY starts without reading the SD card (decisions.md 2026-11-19). 0 = off.
      cacheSeconds: f.number({ default: 8, min: 0, max: 60 , help: "Seconds from the start of every sound kept in memory, so a sound starts at once without waiting for the SD card. 0 = off." }),
    },
    groups: {
      sound: { keyed: NAME, keyMessage: 'the channel name: letters, digits and _', label: 'Sound outputs — one row per output (a channel each)', fields: {
        // ALSA PCM for sox: a dmix by card name (never an index) so sounds mix, e.g. dmix:CARD=wm8960soundcard,DEV=0
        device: f.string({ required: true, nonEmpty: true , help: "The ALSA output, e.g. dmix:CARD=wm8960soundcard,DEV=0 (dmix lets sounds mix; name the card, not its number). Discover suggests it." }),
        card: f.string({ default: '', help: "The sound card's name, for the mixer settings." }), // for the mixer (amixer -c)
        // Mixer controls set at start, "control=value; control=value" (amixer cset names). Empty = none.
        mixer: f.string({ default: '', ui: 'mixer', help: "Mixer controls set when the engine starts: \"control=value; control=value\". The volume is here: e.g. Headphone Playback Volume=127 on the WM8960 HAT (127 = the top; each step is 1 dB)." }),
        channels: f.int({ default: 2, min: 1, max: 2 , help: "1 = mono, 2 = stereo." }),
        maxStreams: f.int({ default: 3, min: 1, max: 8 , help: "How many sounds may play at once on this output; another one bumps the least important." }), // sounds mixed at once on this output
        mixHeadroomDb: f.number({ default: -6, min: -30, max: 0 , help: "Every sound is turned down this many dB, so two playing together do not distort. Raise the mixer volume to make up for it." }), // on every PLAY: no dmix clipping
        // sox --buffer (bytes): larger rides out short stalls (decisions.md 2026-11-18)
        soxBufferBytes: f.int({ default: 65536, min: 1024, max: 1048576, help: "Playback buffer in bytes: larger rides out short stalls (a busy SD card) without a dropout." }),
        label: f.string({ default: '', help: "A friendlier name for the pages (optional)." }),
      } },
    },
    check: (v) => [
      ...(v.enabled && !v.sound.length ? ['at least one sound.<name>.device row is needed (e.g. sound.audio.device = dmix:CARD=wm8960soundcard,DEV=0)'] : []),
      ...v.sound.filter((r) => r.mixer && !r.card).map((r) => `sound.${r.key}: mixer needs card (the ALSA card name for amixer)`),
      ...v.sound.flatMap((r) => mixerProblems(r.mixer).map((m) => `sound.${r.key}.mixer: ${m}`)),
    ],
  },
  provides: (v) => ({ inputs: [], channels: v.sound.map((r) => ({ name: r.key, kind: 'audio', maxStreams: r.maxStreams, label: r.label || `Sound (${r.key})`, line: lineOf(r) })) }),
});

// Email (decisions.md 2026-12-04; replaces smtp + pop3): one account row per mailbox. Each account is a
// channel (an email conduit): a sub-effect on it sends from that account (SEND_EMAIL). An account with
// inbox = true is also an event input email.<account>: each new email. Contacts give addresses a name.
const EMAIL_RE = /^[^\s@,;]+@[^\s@,;]+$/;
/** "Name <a@b>" or "a@b" → a@b (null if neither). */
export const bareAddress = (s) => {
  const m = /^\s*(?:[^<>]*<\s*([^<>\s]+)\s*>|([^<>\s]+))\s*$/.exec(String(s ?? ''));
  const a = m?.[1] ?? m?.[2];
  return a && EMAIL_RE.test(a) ? a : null;
};
const INBOX = { inbox: ['true'] }; // showWhen: only for an account whose inbox is checked
export const email = m('email', 'Email (send and receive: one row per account)', {
  help: 'Email accounts, one row each. Each account is a channel: a sub-effect on it sends mail from that account '
    + '(SEND_EMAIL to=… subject=… body=…). Mail that cannot be sent (no network) waits and is retried. An account '
    + 'whose inbox is checked is also an input, email.<account>: each new email is an event (subject, from, body …). '
    + 'Contacts give addresses a name, so a script says to=owner instead of the address.',
  schema: {
    fields: {
      enabled: enabled(),
      spoolMaxAgeHours: f.number({ default: 24, min: 1, max: 720, help: 'Mail that could not be sent is retried for this many hours, then dropped.' }),
    },
    groups: {
      account: { keyed: NAME, keyMessage: 'the account (channel) name: letters, digits and _', label: 'Accounts — one row per email account (a channel each)', fields: {
        address: f.string({ default: '', required: true, nonEmpty: true, help: 'The account\'s address: mail is sent from it. It may carry a name: TARDIS <me@gmail.com>.' }),
        user: f.string({ default: '', help: 'The login name, when it is not the address.' }),
        password: f.string({ secret: true, requiredWhenEnabled: true, help: 'In the secrets file, as account.<name>.password under [plugin.email] (Gmail: an app password).' }),
        smtpHost: f.string({ default: 'smtp.gmail.com', help: 'The server mail is sent through.' }),
        smtpPort: f.int({ default: 587, ...PORT, help: '587 (STARTTLS) is usual; 465 = TLS from the start.' }),
        inbox: f.bool({ default: false, help: 'Check this account\'s inbox: each new email is an event on input email.<account>.' }),
        popHost: f.string({ default: 'pop.gmail.com', showWhen: INBOX, help: 'The server the inbox is read from (POP3).' }),
        popPort: f.int({ default: 995, ...PORT, showWhen: INBOX, help: '995 with TLS.' }),
        popTls: f.bool({ default: true, showWhen: INBOX, help: 'Encrypted connection (keep it on; off only for a test server on the LAN).' }),
        pollSec: f.number({ default: 60, min: 15, showWhen: INBOX, help: 'Seconds between inbox checks.' }),
        maxBodyChars: f.int({ default: 2000, min: 0, max: 100000, showWhen: INBOX, help: 'How much of each email\'s text is kept for tests.' }),
        label: f.string({ default: '', help: 'A friendlier name for the pages (optional).' }),
      } },
      contact: { keyed: NAME, keyMessage: 'the contact name: letters, digits and _', label: 'Contacts — names scripts send to (SEND_EMAIL to=<name>)', fields: {
        address: f.string({ default: '', required: true, nonEmpty: true, help: 'An address, or several separated by commas (a group).' }),
      } },
    },
    check: (v) => [
      ...(v.enabled && !v.account.length ? ['at least one account.<name>.address row is needed (e.g. account.mail.address = me@gmail.com)'] : []),
      ...v.account.filter((a) => !bareAddress(a.address)).map((a) => `account.${a.key}.address: '${a.address}' is not an email address (a@b, or Name <a@b>)`),
      ...v.contact.flatMap((c) => c.address.split(',').map((x) => x.trim()).filter((x) => !EMAIL_RE.test(x))
        .map((x) => `contact.${c.key}.address: '${x}' is not an email address`)),
    ],
  },
  provides: (v) => ({
    channels: v.account.map((a) => ({ name: a.key, kind: 'email', conduit: true, label: a.label || `Email from ${a.address}`, line: lineOf(a) })),
    inputs: v.account.filter((a) => a.inbox).map((a) => ({ name: a.key, kind: 'event', label: `New email to ${a.address} (subject, from, fromAddress, to, body, date)`,
      fields: ['value', 'subject', 'from', 'fromAddress', 'to', 'body', 'date'], line: lineOf(a) })), // value = subject
  }),
});

// Each user (an AOR's user part or an alias) may name one phone only.
function phoneNameClashes(phones) {
  const seen = new Map();
  const out = [];
  for (const p of phones) {
    const names = [String(p.aor).split('@')[0], ...String(p.alias).split(/[s,]+/).filter(Boolean)];
    for (const n of names) {
      if (seen.has(n) && seen.get(n) !== p.key) out.push(`phone.${p.key}: '${n}' already names phone ${seen.get(n)}`);
      seen.set(n, p.key);
    }
  }
  return out;
}

export const sip = m('sip', 'SIP phone (registrar, calls)', {
  help: "The phone system: phones (the ATA, softphones) register to the box, and scripts answer, call, play into calls and run IVR menus. Each phone row is a channel. Listeners say which network interfaces accept phones; trunks are accounts with a phone provider.",
  // The Pi is the registrar and far end of every call (setup-notes §9; decisions.md 2026-11-15).
  schema: {
    fields: {
      enabled: enabled(),
      rtpPortMin: f.int({ default: 10000, ...PORT , help: "The lowest UDP port used for call audio (RTP)." }),
      rtpPortMax: f.int({ default: 10100, ...PORT , help: "The highest UDP port used for call audio." }),
      expirySec: f.int({ default: 3600, min: 60 , help: "The longest a phone's registration may last before it must register again." }),
      minExpirySec: f.int({ default: 60, min: 1 , help: "The shortest registration accepted." }),
      realm: f.string({ default: 'cee', help: "The name phones see when asked for their password (the digest realm)." }), // the digest realm softphones are told
      nonceTtlSec: f.int({ default: 300, min: 30, max: 3600 , help: "Seconds a password challenge stays valid." }),
      traceMessages: f.bool({ default: false , help: "Write every SIP message to the log (for fault finding; noisy)." }),
      answerTimeoutSec: f.number({ default: 15, min: 1, max: 120 , help: "A call to the box that no script answers within this many seconds is refused." }),
      ringTimeoutSec: f.number({ default: 60, min: 5, max: 300 , help: "The longest the box lets a phone ring when it calls out." }),
      displayName: f.string({ default: 'CEE' , help: "The caller name phones show when the box calls them." }),
    },
    // Each phone (decisions.md 2026-11-18): phone.<name>.aor = its AOR — user@domain (the domain, or
    // one of the Pi's addresses, must match in REGISTER / calls) or a bare user (any domain);
    // phone.<name>.alias = other users that reach it (comma-separated). Its password (LAN listener)
    // is set in /config and kept only as digest hashes (<stateDir>/sip-credentials.ini).
    // <name> is the phone's channel: one effect list at a time holds it (barge-in = priority).
    groups: {
      // Listeners (decisions.md 2026-11-18): one socket per row — add a row per interface (Discover
      // lists the Pi's). address 0.0.0.0 = every interface. auth = digest: REGISTER / INVITE must
      // authenticate (phone passwords, set below); none: never challenged (the isolated ATA segment).
      listen: { keyed: NAME, keyMessage: 'the listener name: letters, digits and _', label: 'Listeners — one row per interface (address 0.0.0.0 = all)', fields: {
        address: f.string({ required: true, nonEmpty: true, hint: 'an IPv4 address of this box, 0.0.0.0 for all, or an interface name (wlan0)',
          help: "An IPv4 address of this box on that network; 0.0.0.0 = every interface; or an interface's name (e.g. wlan0), which follows the address that interface has (one from DHCP can change) — Via, Contact and the call audio use its address as it is now." }),
        port: f.int({ default: 5060, ...PORT, help: "The SIP port (5060 is standard)." }),
        auth: f.enum(['digest', 'none'], { default: 'digest', help: "digest = phones must give their password; none = never asked (only on a private network, e.g. the ATA's own segment)." }),
      } },
      // Trunks (decisions.md 2026-11-18): an account with a provider / PBX — a path, not a channel.
      // Out: SIP_BRIDGE trunk=<name> from a phone's channel; in: rings the phone in 'inbound'.
      // Its password is set in /config (kept as-is: needed to answer the provider's challenges).
      trunk: { keyed: NAME, keyMessage: 'the trunk (channel) name: letters, digits and _', label: 'Trunks — accounts with a provider / PBX', fields: {
        host: f.string({ default: '', required: true, nonEmpty: true, hint: 'the provider / PBX: a host name or IPv4 address' , help: "The provider or PBX: a host name or address." }),
        port: f.int({ default: 5060, ...PORT, help: "Its SIP port." }),
        domain: f.string({ default: '', hint: 'the SIP domain (empty: the host)' , help: "The SIP domain of the account (empty = the host)." }),
        user: f.string({ default: '', required: true, nonEmpty: true, hint: 'the account (the user part of its AOR)' , help: "The account (the part before the @)." }),
        authUser: f.string({ default: '', hint: 'the user to log in as, if not the account' , help: "The login name, when it differs from the account." }),
        register: f.bool({ default: true , help: "Register with the provider so calls can come in." }),
        expirySec: f.int({ default: 300, min: 60, max: 86400 , help: "How often to register again, in seconds." }),
        channels: f.int({ default: 4, min: 1, max: 32 , help: "Calls at once on this account; more get busy." }), // calls at once (beyond: busy)
        inbound: f.string({ default: '', hint: 'the phone that rings for calls in (empty: calls in are refused)' , help: "The phone that rings for calls coming in (empty = refuse them)." }),
        listen: f.string({ default: '', hint: 'the listener to use (empty: the one on its network)' , help: "Which listener to use (empty = the one on its network)." }),
      } },
      phone: { keyed: NAME, keyMessage: 'the phone (channel) name: letters, digits and _', fields: {
        aor: f.string({ default: '', required: true, nonEmpty: true, help: "The phone's address: user@domain, or just the user (any domain). The phone registers with it." }),
        alias: f.string({ default: '', help: "Other user names that reach this phone (comma list)." }),
        label: f.string({ default: '', help: "A friendlier name for the pages (optional)." }),
      } },
    },
    check: (v) => [
      ...(v.rtpPortMin <= v.rtpPortMax ? [] : [`rtpPortMin (${v.rtpPortMin}) is above rtpPortMax (${v.rtpPortMax})`]),
      ...(v.enabled && !v.phone.length ? ['at least one phone.<name>.aor row is needed (e.g. phone.door.aor = 100@example.org)'] : []),
      ...v.phone.filter((p) => !AOR_RE.test(p.aor)).map((p) => `phone.${p.key}.aor: '${p.aor}' is not an AOR (user@domain, or a bare user)`),
      ...phoneNameClashes(v.phone),
      ...(v.enabled && !v.listen.length ? ['at least one listen.<name>.address row is needed (e.g. listen.ata.address = 192.168.10.10, listen.ata.auth = none)'] : []),
      ...listenProblems(v.listen), // src/lib/listen.js: an IPv4 address, 0.0.0.0, or an interface name
      ...(v.trunk ?? []).filter((t) => t.listen && !v.listen.some((l) => l.key === t.listen)).map((t) => `trunk.${t.key}.listen: no listener '${t.listen}' (listeners: ${v.listen.map((l) => l.key).join(', ')})`),
      ...(v.trunk ?? []).filter((t) => t.inbound && !v.phone.some((p) => p.key === t.inbound)).map((t) => `trunk.${t.key}.inbound: '${t.inbound}' is not a phone (phones: ${v.phone.map((p) => p.key).join(', ')})`),
      ...(v.trunk ?? []).filter((t) => v.phone.some((p) => p.key === t.key)).map((t) => `trunk.${t.key}: a phone has that name too`),
    ],
  },
  // Each phone is an uncontested channel (kind phone; who owns its call follows the SIP ownership /
  // barge-in rules, decisions.md 2026-11-16, not RM priority): SIP_ANSWER, SIP_CALL, WAIT_ANSWER, HANGUP, ON_* and PLAY
  // into its call; sip.<name>: that phone's state as events.
  provides: (v) => ({
    channels: v.phone.map((p) => ({ name: p.key, kind: 'phone', conduit: true, aor: p.aor, label: p.label || `Phone ${p.key} (${p.aor})`, line: lineOf(p) })),
    inputs: v.phone.map((p) => ({ name: p.key, kind: 'event', label: `Phone ${p.key}: idle, ringing, inCall, unavailable`, fields: ['value'], line: lineOf(p) })),
  }),
  reserves: (v) => [...new Set(v.listen.map((l) => `udp:${l.address}:${l.port}`))],
});

/** Listener rows: IPv4 addresses; no address:port twice; 0.0.0.0 on a port excludes others on it. */
/** The Pi's IPv4 interfaces (and "all"), each offered as a listener row. */
sip.discover = async (e) => {
  const mine = new Set((e.config.listen ?? []).map((l) => l.address));
  const found = [];
  for (const [name, addrs] of Object.entries(os.networkInterfaces())) {
    for (const a of addrs ?? []) {
      if (!(a.family === 'IPv4' || a.family === 4) || a.internal) continue;
      const key = name.replace(/[^A-Za-z0-9_]/g, '_').replace(/^[^A-Za-z]+/, '') || 'if';
      found.push({ key, label: `${name} ${a.address}`, detail: `${a.cidr ?? a.netmask}${a.mac ? ` · ${a.mac}` : ''}`,
        configured: mine.has(a.address), suggest: mine.has(a.address) ? null : { address: a.address, port: 5060, auth: 'digest' } });
    }
  }
  found.push({ key: 'all', label: 'all interfaces', detail: '0.0.0.0 — one socket for every interface (no other listener on the same port)',
    configured: mine.has('0.0.0.0'), suggest: mine.has('0.0.0.0') ? null : { address: '0.0.0.0', port: 5060, auth: 'digest' } });
  return { found, notes: ['Add a row per interface a phone registers from. The ATA segment usually wants auth = none. An address from DHCP (Wi-Fi) can change: write the interface\'s name instead (e.g. wlan0) to follow it.'] };
};

const SYSLOG_FIELDS = ['value', 'text', 'address', 'severity', 'facility', 'hostname', 'app'];
export const syslog = m('syslog', 'Syslog (receive lines; SYSLOG sends them)', {
  help: "Receives log lines from other devices (e.g. the ATA) as events, so an event cause can fire on a line. Every line is an event on input syslog.messages; a source row picks some of them (from one device, at some levels) and is its own input, syslog.<source>. SYSLOG in a script sends a line to a log server.",
  discoverRow: 'listen', // Discover lists the box's interfaces as listen rows
  schema: { fields: {
    enabled: enabled(),
    // The SYSLOG command sends to this server (RFC 5424 over UDP); empty = SYSLOG logs a warning.
    sendTo: f.string({ default: '' , help: "The log server SYSLOG sends to (empty = SYSLOG only warns)." }),
    sendPort: f.int({ default: 514, ...PORT , help: "Its UDP port." }),
    sendFacility: f.int({ default: 16, min: 0, max: 23 , help: "The syslog facility number for lines sent (16 = local0)." }), // 16 = local0
    appName: f.string({ default: 'cee' , help: "The program name on lines sent." }),
  },
  // Listen rows (decisions.md 2026-12-04; were bindAddress / udpPort): one socket per address lines arrive on.
  groups: {
    listen: listenGroup(5140, 'The UDP port devices send their log to (5140: no special rights needed).'),
    // Sources (decisions.md 2026-12-04): a named selection of lines, its own input syslog.<source>. Each
    // setting is a comma list; blank = any. src/drivers/syslog.js sourceFilter().
    source: { keyed: NAME, keyMessage: 'the source (input) name: letters, digits and _', label: 'Sources — one row per input (syslog.<name>): the lines from one device, at some levels',
      help: 'A source picks the lines that come from one device (and, if you like, only some levels). It is an input of its own, syslog.<name>, so causes watching that device need no filters. Every setting is a comma list; blank = any.',
      fields: {
        address: f.string({ default: '', hint: 'blank / 0.0.0.0 = any sender; 192.168.10.24, 192.168.10.0/24 …',
          help: 'The sender\'s IPv4 address, or a subnet (192.168.10.0/24); several with commas. Blank or 0.0.0.0 = any sender.' }),
        severity: f.string({ default: '', hint: `blank = any; e.g. err, warning, info (${SEVERITIES.join(' ')})`,
          help: `The levels to take, with commas: ${SEVERITIES.join(', ')} (most to least serious). Blank = every level. A line that carries no level is taken only when this is blank.` }),
        facility: f.string({ default: '', hint: 'blank = any; e.g. user, local0',
          help: 'The facilities to take, with commas: names (kern, user, mail, daemon, auth, local0 … local7) or numbers 0–23. Blank = any.' }),
        hostname: f.string({ default: '', hint: 'blank = any; the name the device puts in its lines (e.g. HT801)',
          help: 'The host name the device writes in its lines (the HT801 writes HT801), with commas for several; any case. Blank = any. Not every device sends one.' }),
        app: f.string({ default: '', hint: 'blank = any; the program name in the lines (e.g. GS_ATA)',
          help: 'The program (app / tag) name in the lines (the HT801 writes GS_ATA), with commas for several; any case. Blank = any.' }),
      } },
  },
  check: (v) => [
    ...(v.enabled && !v.listen.length ? ['at least one listen.<name>.address row is needed (e.g. listen.ata.address = 192.168.10.10)'] : []),
    ...listenProblems(v.listen),
    ...sourceProblems(v.source),
  ] },
  // value = text; severity 0 (emerg) … 7 (debug); facility 0–23; hostname / app from the header (null if none)
  provides: (v) => ({ channels: [{ name: 'syslog', kind: 'syslog', conduit: true, label: 'Syslog (SYSLOG)' }], inputs: [
    { name: 'messages', kind: 'event', label: 'Syslog lines, all (text, address, severity, facility, hostname, app)', fields: SYSLOG_FIELDS },
    ...(v.source ?? []).map((s) => ({ name: s.key, kind: 'event', fields: SYSLOG_FIELDS, line: lineOf(s),
      label: `Syslog lines from ${s.address || 'any sender'}${s.severity ? ` (${s.severity})` : ''}` })),
  ] }),
  reserves: (v) => [...new Set(v.listen.map((l) => `udp:${l.address}:${l.port}`))],
});
syslog.discover = async (e) => discoverListen(e.config.listen, 5140);

// Text to speech (decisions.md 2026-11-18): voices for PLAY "text" [voice=<name>], on the speaker
// or into a call. No voice rows: espeak-ng in British English (the standard install).
export const tts = m('tts', 'Text to speech (PLAY "text")', {
  help: "Speaks text: PLAY \"text in quotes\" on a sound output or into a call. Voice rows choose the speech engine and voice; with none, espeak-ng in British English is used.",
  schema: {
    fields: {
      enabled: enabled(true),
      defaultVoice: f.string({ default: '', help: "The voice used when PLAY names none (empty = the first voice row)." }), // empty: the first voice row (or the built-in espeak-ng)
      timeoutSec: f.number({ default: 30, min: 1, max: 300 , help: "Speech taking longer than this to make is given up." }), // a render taking longer is killed
      maxCacheFiles: f.int({ default: 1000, min: 10, max: 100000 , help: "Spoken phrases are kept as files so a repeat plays at once; the oldest go past this many." }),
    },
    groups: {
      voice: { keyed: NAME, keyMessage: 'the voice name: letters, digits and _', label: 'Voices — PLAY "…" voice=<name>', fields: {
        engine: f.enum(['espeak-ng', 'piper', 'command'], { default: 'espeak-ng' , help: "espeak-ng = robotic but tiny; piper = natural but heavy for a Pi Zero; command = any program you give." }),
        program: f.string({ default: '', hint: 'path to the program; empty: espeak-ng / piper on the PATH' , help: "The program's path (empty = find espeak-ng / piper on the system)." }),
        voice: f.string({ default: '', hint: 'espeak-ng: a voice such as en-gb, en-us, en-gb+m3; piper: the .onnx model file' , help: "espeak-ng: a voice such as en-gb or en-gb+m3; piper: the .onnx voice file." }),
        speed: f.int({ default: 160, min: 80, max: 450 , help: "espeak-ng: words per minute." }), // espeak-ng words per minute
        pitch: f.int({ default: 50, min: 0, max: 99 , help: "espeak-ng: 0 = low … 99 = high." }), // espeak-ng
        command: f.string({ default: '', hint: 'engine = command: the program and its arguments; {out} = the WAV to write, {voice}; the text arrives on stdin' , help: "engine = command: the program and its arguments; {out} = the WAV file to write; the text arrives on its input." }),
      } },
    },
    check: (v) => [
      ...v.voice.filter((x) => x.engine === 'piper' && !x.voice).map((x) => `voice.${x.key}: engine = piper needs voice = the .onnx model file`),
      ...v.voice.filter((x) => x.engine === 'command' && !/\{out\}/.test(x.command)).map((x) => `voice.${x.key}: engine = command needs a command with {out} (the WAV to write)`),
      ...(v.defaultVoice && !v.voice.some((x) => x.key === v.defaultVoice) ? [`defaultVoice '${v.defaultVoice}' is not a voice row`] : []),
    ],
  },
  provides: () => ({ channels: [], inputs: [] }),
});

export const http = m('http', 'HTTP client (REST_GET / POST / PUT / DELETE)', {
  help: "Lets scripts send web requests to other devices or services (REST_GET / REST_POST … on channel rest).",
  schema: {
    fields: {
      enabled: enabled(),
      timeoutSec: f.number({ default: 5, min: 0.5, max: 60 , help: "Seconds to wait for an answer." }),
      allowedHosts: f.string({ default: '' , help: "The only hosts requests may go to (comma list); empty = any." }), // comma list of host names / addresses; empty = any
      bearerToken: f.string({ secret: true , help: "Optional, in the secrets file: sent as Authorization: Bearer." }), // optional: sent as Authorization: Bearer
    },
  },
  // The rest conduit: sub-effects on channel = rest send HTTP requests.
  provides: () => ({ inputs: [], channels: [{ name: 'rest', kind: 'rest', conduit: true, label: 'REST (HTTP requests)' }] }),
});

export const web = m('web', 'Web UI, REST and API', {
  help: "These pages (Control, Diagnostic, Test, Config, Style), the rest causes, and the API other programs use.",
  needs: ['email', 'sip'],
  discoverRow: 'listen', // Discover lists the box's interfaces as listen rows
  schema: {
    // Listen rows (decisions.md 2026-12-04; were interface / port): the pages and the API on each address.
    // No rows: 127.0.0.1:8080 only (development).
    groups: { listen: listenGroup(8080, 'The web port: http://<address>:<port>/.') },
    fields: {
      enabled: enabled(),
      sessionTimeoutSec: f.int({ default: 300, min: 10 , help: "Seconds of no use before the admin pages ask for the password again." }),
      adminUser: f.string({ default: 'admin' , help: "The user name for the Test and Config pages." }),
      adminPassword: f.string({ secret: true , help: "In the secrets file. Without one, the Test and Config pages are off." }), // the Test page; unset → off (404)
      // HTTPS (decisions.md 2026-11-24): off by default. On: certFile / keyFile, or (both empty) a
      // self-signed certificate made once in <stateDir>/web-tls with openssl (the browser warns once).
      https: f.bool({ default: false , help: "Serve over HTTPS. With no certificate files, one is made for the box (the browser warns once)." }),
      certFile: f.string({ default: '' , help: "HTTPS certificate file (empty = make one)." }),
      keyFile: f.string({ default: '' , help: "Its key file." }),
      // External API (decisions.md 2026-11-17): open by default; token = Authorization: Bearer.
      apiAuth: f.enum(['open', 'token'], { default: 'open' , help: "open = any device on the network may use the API; token = it must send apiToken." }),
      apiToken: f.string({ secret: true , help: "In the secrets file: the API's token." }),
      subscriberNetworks: f.string({ default: '' , help: "Networks webhooks may be sent to (e.g. 10.10.42.0/24); empty = the box's own network." }), // webhook targets (CIDR list); empty = own subnet
      // A subscription whose deliveries have failed this long (and 20+ times in a row) is removed; 0 = never.
      subscriptionExpireHours: f.number({ default: 24, min: 0 , help: "A webhook that has failed for this many hours (and 20 times in a row) is removed. 0 = never." }),
      // The pages' name and background image (/style; style.json + images, on the Samba share).
      styleDir: f.string({ default: 'web', nonEmpty: true, path: true , help: "Where the Style page keeps the pages' look and background images." }),
    },
    check: (v) => [
      ...(v.apiAuth === 'token' && !v.apiToken ? ['apiAuth = token needs apiToken in the secrets file'] : []),
      ...listenProblems(v.listen),
    ],
  },
  reserves: (v) => (v.listen.length ? [...new Set(v.listen.map((l) => `tcp:${l.address}:${l.port}`))] : ['tcp:127.0.0.1:8080']),
});
web.discover = async (e) => discoverListen(e.config.listen, 8080);

// ---------------------------------------------------------------- discovery (on demand)

/** DS18B20s on the 1-Wire bus, with a reading each. */
onewire.discover = async (e) => {
  if (e.simulate) return { found: [], notes: ['simulated hardware: nothing to discover'] };
  let names;
  try {
    names = w1Devices(await e.readdir('/sys/bus/w1/devices'));
  } catch (err) {
    return { found: [], notes: [`no 1-Wire bus (${err.code ?? err.message}): is dtoverlay=w1-gpio in config.txt?`] };
  }
  const configured = new Map((e.config.device ?? []).map((d) => [d.key, d]));
  const found = [];
  for (const id of names) {
    let detail = id.startsWith('28-') ? 'DS18B20' : `family ${id.slice(0, 2)} (not a DS18B20)`;
    if (id.startsWith('28-')) {
      try {
        detail += `, ${Number((await e.readFile(`/sys/bus/w1/devices/${id}/temperature`)).trim()) / 1000} °C`;
      } catch {
        detail += ', no reading';
      }
    }
    const mine = configured.get(id);
    found.push({ key: id, label: mine ? `${id} (${mine.name})` : id, detail, configured: Boolean(mine),
      suggest: !mine && id.startsWith('28-') ? { name: `probe_${id.slice(-4)}` } : null });
  }
  return { found, notes: names.length ? [] : ['no devices on the 1-Wire bus'] };
};

/** I²C addresses that answer on the plugin's bus, and those a kernel driver holds. */
async function i2cDiscover(e, { range, what }) {
  if (e.simulate) return { found: [], notes: ['simulated hardware: nothing to discover'] };
  const bus = e.config.i2cBus ?? 1;
  const kernel = new Map();
  try {
    for (const d of await e.readdir('/sys/bus/i2c/devices')) {
      const m = new RegExp(`^${bus}-00([0-9a-f]{2})$`).exec(d);
      if (m) kernel.set(parseInt(m[1], 16), (await e.readFile(`/sys/bus/i2c/devices/${d}/name`).catch(() => '?')).trim());
    }
  } catch { /* no sysfs: not a Pi */ }
  let answering = [];
  try {
    answering = await e.i2c.scan(bus);
  } catch (err) {
    return { found: [], notes: [`I²C bus ${bus}: ${err.message}`] };
  }
  const addrs = [...new Set([...answering, ...kernel.keys()])].sort((a, b) => a - b);
  const hex = (a) => `0x${a.toString(16).padStart(2, '0')}`;
  const found = addrs.map((a) => {
    const allCall = a === 0x70; // every PCA9685 (and Motor HAT) also answers here: not another board
    const inRange = a >= range[0] && a <= range[1] && !allCall;
    const configured = a === e.config.i2cAddr;
    return {
      key: hex(a), label: `${hex(a)} on bus ${bus}`,
      detail: kernel.has(a) ? `kernel driver ${kernel.get(a)}` : allCall ? 'PCA9685 all-call address (the board(s) above answer here too)' : inRange ? `could be ${what}` : 'another device',
      inUse: kernel.has(a) ? `kernel (${kernel.get(a)})` : allCall ? 'all-call (not another board)' : null, configured,
      suggest: inRange && !kernel.has(a) && !configured ? { i2cAddr: hex(a) } : null,
    };
  });
  return { found, notes: found.length ? [] : [`nothing answers on I²C bus ${bus}`] };
}
pca9685.discover = (e) => i2cDiscover(e, { range: [0x40, 0x7f], what: 'a PCA9685 (0x40–0x7F)' });

/** Sound cards: playback / capture devices, and the dmix device to use. */
alsa.discover = async (e) => {
  if (e.simulate) return { found: [], notes: ['simulated hardware: nothing to discover'] };
  let cards;
  try {
    cards = parseAsoundCards(await e.readFile('/proc/asound/cards'));
  } catch (err) {
    return { found: [], notes: [`no ALSA (${err.code ?? err.message})`] };
  }
  const play = parseAlsaDevices((await e.run('aplay', ['-l'])).stdout);
  const rec = parseAlsaDevices((await e.run('arecord', ['-l'])).stdout);
  const found = cards.map((c) => {
    const p = play.filter((d) => d.card === c.index);
    const r = rec.filter((d) => d.card === c.index);
    // A card is configured when a sound row names it, in card or in its device (…CARD=<id>,…). The rows are
    // keyed by channel name (decisions.md 2026-11-24), so Add makes a new row: hdmi for HDMI, else the card's id.
    const row = (e.config.sound ?? []).find((s) => s.card === c.id || new RegExp(`CARD=${c.id}(,|$)`).test(s.device ?? ''));
    const rowKey = /hdmi/i.test(c.id) ? 'hdmi' : (c.id.replace(/[^A-Za-z0-9_]/g, '_').replace(/^[^A-Za-z]+/, '') || 'sound');
    return {
      key: c.id, label: `${c.id} (card ${c.index})`,
      detail: [p.length ? `playback: ${p.map((d) => `dev ${d.device}`).join(', ')}` : 'no playback',
        r.length ? `capture: ${r.map((d) => `dev ${d.device}`).join(', ')}` : 'no capture', c.name].join(' · '),
      configured: Boolean(row), configuredAs: row?.key,
      rowKey, suggest: p.length && !row ? { card: c.id, device: `dmix:CARD=${c.id},DEV=${p[0].device}` } : null,
    };
  });
  return { found };
};

/** Every built-in, in the order the editor lists them. */
export const BUILTIN_MANIFESTS = [system, gpio, onewire, file, pca9685, motorhat, video, alsa, tts, email, sip, syslog, http, mqtt, web];

function dupes(list) {
  const seen = new Set();
  const out = new Set();
  for (const x of list) (seen.has(x.toLowerCase()) ? out : seen).add(x.toLowerCase());
  return [...out];
}
