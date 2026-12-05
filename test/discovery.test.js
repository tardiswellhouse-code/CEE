// Engine v2 item 3: discovery parsers (on text captured from the Pi), the plugins' discover
// hooks, GPIO outputs / software PWM and routing outputs by plugin.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { mkdtemp, mkdir, writeFile, readFile, rm, cp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { parseGpioinfo, parseAsoundCards, parseAlsaDevices, w1Devices, runDiscovery } from '../src/core/discovery.js';
import * as M from '../src/plugins/manifests.js';
import { createGpioOutputs } from '../src/drivers/gpioOut.js';
import { Outputs, FULL_ON } from '../src/effects/outputs.js';
import { loadConfig } from '../src/core/configLoader.js';
import { createLogger } from '../src/lib/logger.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const pi = (f) => readFileSync(path.join(here, 'fixtures', 'pi', f), 'utf8');
const logs = [];
const logger = createLogger({ level: 'DEBUG', stream: { write: (s) => logs.push(JSON.parse(s)) } });
let base;
before(async () => { base = await mkdtemp(path.join(tmpdir(), 'tardis-disc-')); });
after(() => rm(base, { recursive: true, force: true }));

// ------------------------------------------------------------------ parsers

test('gpioinfo (libgpiod 2.2.1 on the Pi): pins, direction, flags, consumers', () => {
  const lines = parseGpioinfo(pi('gpioinfo.txt'));
  assert.equal(lines.length, 54);
  const by = (pin) => lines.find((l) => l.pin === pin);
  assert.deepEqual(by(4), { line: 4, name: 'GPIO4', pin: 4, direction: 'output', consumer: 'onewire@4', flags: ['drive=open-drain'] });
  assert.equal(by(2).consumer, 'kernel'); // I²C
  assert.equal(by(18).consumer, 'kernel'); // I²S
  assert.deepEqual(by(24).flags, ['bias=pull-down', 'edges=both']);
  assert.equal(by(22).consumer, null);
  assert.equal(lines.find((l) => l.name === 'HDMI_HPD_N').pin, null);
});

test('ALSA: /proc/asound/cards and aplay / arecord -l', () => {
  assert.deepEqual(parseAsoundCards(pi('asound-cards.txt')), [
    { index: 0, id: 'wm8960soundcard', driver: 'simple-card', name: 'wm8960-soundcard' },
    { index: 1, id: 'vc4hdmi', driver: 'vc4-hdmi', name: 'vc4-hdmi' }]);
  assert.deepEqual(parseAlsaDevices(pi('arecord-l.txt')).map((d) => [d.card, d.cardId, d.device]), [[0, 'wm8960soundcard', 0]]);
  assert.equal(parseAlsaDevices(pi('aplay-l.txt')).length, 2);
  assert.deepEqual(w1Devices(['28-000000840d91', 'w1_bus_master1', '28-5d55d446dc61']), ['28-000000840d91', '28-5d55d446dc61']);
});

// ------------------------------------------------------------------ discover hooks

const cfgWith = (plugins) => ({ plugins, engine: { simulate: false } });

test('gpio discover: kernel-held, reserved, hardware-PWM and configured pins; free pins get a suggestion', async () => {
  const r = await runDiscovery(M.gpio, { config: cfgWith({ gpio: { chip: 'gpiochip0', reservedPins: [2, 3, 4, 18, 19, 20, 21, 26], pin: [{ key: '24', name: 'pir' }] } }),
    simulate: false, env: { run: async () => ({ stdout: pi('gpioinfo.txt') }), readFile: async () => 'console=ttyS0,115200 console=tty1 root=PARTUUID=x' } });
  assert.equal(r.found.length, 28);
  const f = (k) => r.found.find((x) => x.key === String(k));
  assert.equal(f(4).inUse, 'kernel (onewire@4)');
  assert.equal(f(24).configured, true);
  assert.equal(f(24).inUse, null); // held by our own gpiomon: not "the kernel"
  assert.equal(f(26).reserved, true);
  assert.equal(f(12).hwPwm, true);
  assert.equal(f(12).suggest, null);
  assert.equal(f(2).inUse, 'kernel');
  assert.deepEqual([f(0).inUse, f(0).suggest], ['HAT ID EEPROM', null]);
  assert.deepEqual([f(14).inUse, f(15).suggest], ['serial console (UART)', null]);
  assert.deepEqual(f(22).suggest, { name: 'gpio22', role: 'input' });
  const sim = await runDiscovery(M.gpio, { config: cfgWith({ gpio: {} }), simulate: true });
  assert.deepEqual(sim.found, []);
});

test('onewire, pca9685 and alsa discover', async () => {
  const fs = {
    readdir: async (p) => (p.includes('w1') ? ['28-000000840d91', 'w1_bus_master1', '28-5d55d446dc61'] : ['1-001a', 'i2c-1', 'i2c-2']),
    readFile: async (p) => (p.endsWith('temperature') ? (p.includes('840d91') ? '32000\n' : '22187\n')
      : p.endsWith('name') ? 'wm8960\n' : p === '/proc/asound/cards' ? pi('asound-cards.txt') : ''),
    run: async (cmd) => ({ stdout: pi(cmd === 'aplay' ? 'aplay-l.txt' : 'arecord-l.txt') }),
  };
  const ow = await runDiscovery(M.onewire, { config: cfgWith({ onewire: { device: [{ key: '28-5d55d446dc61', name: 'wellTemp' }] } }), simulate: false, env: fs });
  assert.deepEqual(ow.found.map((d) => [d.key, d.configured, d.detail]),
    [['28-000000840d91', false, 'DS18B20, 32 °C'], ['28-5d55d446dc61', true, 'DS18B20, 22.187 °C']]);
  assert.deepEqual(ow.found[0].suggest, { name: 'probe_0d91' });

  const i2c = { scan: async () => [0x40, 0x70] };
  const pca = await runDiscovery(M.pca9685, { config: cfgWith({ pca9685: { i2cBus: 1, i2cAddr: 0x40 } }), i2c, simulate: false, env: fs });
  assert.deepEqual(pca.found.map((d) => [d.key, d.configured, d.inUse]), [['0x1a', false, 'kernel (wm8960)'], ['0x40', true, null], ['0x70', false, 'all-call (not another board)']]);
  assert.equal(pca.found[2].suggest, null); // 0x70 = the all-call address of the board at 0x40
  assert.match(pca.found[2].detail, /all-call/);

  // Sound outputs are sound.<name> rows (decisions.md 2026-11-24): a card is configured when a row names it,
  // by card or inside its device; Add makes a new row (hdmi for HDMI).
  const al = await runDiscovery(M.alsa, { config: cfgWith({ alsa: { sound: [{ key: 'audio', card: 'wm8960soundcard', device: 'dmix:CARD=wm8960soundcard,DEV=0' }] } }), simulate: false, env: fs });
  assert.deepEqual([al.found[0].configured, al.found[0].configuredAs, al.found[0].suggest], [true, 'audio', null]);
  assert.match(al.found[0].detail, /playback: dev 0 · capture: dev 0/);
  assert.deepEqual([al.found[1].configured, al.found[1].rowKey], [false, 'hdmi']);
  assert.deepEqual(al.found[1].suggest, { card: 'vc4hdmi', device: 'dmix:CARD=vc4hdmi,DEV=0' });
  const byDevice = await runDiscovery(M.alsa, { config: cfgWith({ alsa: { sound: [{ key: 'tv', device: 'dmix:CARD=vc4hdmi,DEV=0' }] } }), simulate: false, env: fs });
  assert.deepEqual(byDevice.found.map((d) => [d.key, d.configured, d.configuredAs ?? null]), [['wm8960soundcard', false, null], ['vc4hdmi', true, 'tv']]);
  const sip = await runDiscovery(M.sip, { config: cfgWith({ sip: { listen: [] } }), simulate: false });
  assert.equal(sip.found.at(-1).suggest.address, '0.0.0.0'); // the Pi's interfaces, then "all"
  assert.equal((await runDiscovery(M.http, { config: cfgWith({}), simulate: false })).unsupported, true);
});

// ------------------------------------------------------------------ GPIO outputs

function fakeSpawn() {
  const procs = [];
  const fn = (cmd, args) => {
    const p = new EventEmitter();
    p.args = [cmd, ...args];
    p.exitCode = null;
    p.stderr = new EventEmitter();
    p.kill = () => { p.exitCode = 0; setImmediate(() => p.emit('exit', null, 'SIGTERM')); };
    procs.push(p);
    return p;
  };
  fn.procs = procs;
  return fn;
}

test('output pin: one gpioset holds the line; a change stops it before the next starts; LOW inverts', async () => {
  const spawnFn = fakeSpawn();
  const out = createGpioOutputs({ chip: 'gpiochip0', logger, spawnFn });
  await out.open([{ pin: 22, name: 'led', kind: 'onoff' }, { pin: 27, name: 'relay', kind: 'onoff', activeState: 'LOW' }]);
  await out.setDuty(22, FULL_ON);
  await out.setDuty(22, FULL_ON); // no change: no new process
  await out.setDuty(22, 0);
  await out.setDuty(27, FULL_ON);
  assert.deepEqual(spawnFn.procs.map((p) => p.args.join(' ')), ['gpioset -c gpiochip0 22=1', 'gpioset -c gpiochip0 22=0', 'gpioset -c gpiochip0 27=0']);
  assert.equal(spawnFn.procs[0].exitCode, 0); // stopped before the second started
  await out.close();
  assert.ok(spawnFn.procs.every((p) => p.exitCode === 0));
  assert.ok(!logs.some((l) => l.event === 'gpio.outputExited')); // our own stops are not errors
});

test('pwm pin: finds its pwm-gpio chip by the device-tree gpios property; period, duty, enable; missing overlay → warning', async () => {
  const dir = path.join(base, 'pwm');
  const chip = async (n, pin, compat = 'pwm-gpio') => {
    const node = path.join(dir, `pwmchip${n}`, 'device', 'of_node');
    await mkdir(node, { recursive: true });
    await writeFile(path.join(node, 'compatible'), `${compat}\0`);
    const g = Buffer.alloc(12);
    g.writeUInt32BE(0x7b, 0);
    g.writeUInt32BE(pin, 4);
    await writeFile(path.join(node, 'gpios'), g);
    await writeFile(path.join(dir, `pwmchip${n}`, 'export'), '');
    await mkdir(path.join(dir, `pwmchip${n}`, 'pwm0'), { recursive: true }); // as after export
  };
  await chip(0, 5, 'brcm,bcm2835-pwm');
  await chip(1, 16);
  await chip(2, 22);
  const out = createGpioOutputs({ logger, pwmDir: dir, spawnFn: fakeSpawn() });
  await out.open([{ pin: 22, name: 'glow', kind: 'pwm', frequency: 200 }, { pin: 23, name: 'nope', kind: 'pwm' }]);
  const rd = (f) => readFile(path.join(dir, 'pwmchip2', 'pwm0', f), 'utf8');
  assert.deepEqual([await rd('period'), await rd('enable')], ['5000000', '1']);
  await out.setDuty(22, 2048);
  assert.equal(await rd('duty_cycle'), String(Math.round(5000000 * 2048 / 4095)));
  assert.equal(out.unavailable(23), true);
  assert.ok(logs.some((l) => l.event === 'gpio.pwmMissing' && /dtoverlay=pwm-gpio,gpio=23/.test(l.fix)));
  await out.setDuty(23, 100); // unavailable: ignored, no throw
});

test('Outputs routes by plugin: gpio channels by pin, the rest to the PCA9685; all-off reaches both', async () => {
  const writes = [];
  const pca = { setDuty: async (ch, d) => writes.push(['pca', ch, d]), setAllOff: async () => writes.push(['pca', 'all']) };
  const gpio = { setDuty: async (pin, d) => writes.push(['gpio', pin, d]), setAllOff: async () => writes.push(['gpio', 'all']) };
  const config = { channels: {
    top: { kind: 'pwm', plugin: 'pca9685', channel: 5, maxValue: 4095, gamma: 1 },
    led: { kind: 'onoff', plugin: 'gpio', pin: 22 },
  } };
  const o = new Outputs({ config, pwm: pca, drivers: { gpio }, logger });
  o.set('top', 0.5);
  o.set('led', 1);
  await o.settled();
  await o.allOff();
  assert.deepEqual(writes, [['pca', 5, 2048], ['gpio', 22, FULL_ON], ['pca', 'all'], ['gpio', 'all']]);
});

// ------------------------------------------------------------------ config

test('gpio pin roles: output → onoff channel, pwm → pwm channel; hardware-PWM pins refused', async () => {
  const dir = path.join(base, 'cfg');
  await cp(path.join(here, 'fixtures', 'config'), dir, { recursive: true });
  const pl = await readFile(path.join(dir, 'plugins.ini'), 'utf8');
  const write = (rows) => writeFile(path.join(dir, 'plugins.ini'), pl.replace('pin.17.name        = pumpRelay', `pin.17.name        = pumpRelay\n${rows}`));
  await write('pin.22.role = output\npin.22.name = led\npin.27.role = pwm\npin.27.name = glow\npin.27.gamma = 2.2');
  const c = await loadConfig(dir, { secretsFile: null });
  assert.deepEqual([c.channels.led.kind, c.channels.led.plugin, c.channels.led.pin], ['onoff', 'gpio', 22]);
  assert.deepEqual([c.channels.glow.kind, c.channels.glow.frequency, c.channels.glow.gamma], ['pwm', 200, 2.2]);
  assert.equal(c.inputs['gpio.led'], undefined);
  await write('pin.12.role = pwm\npin.12.name = glow');
  await assert.rejects(loadConfig(dir, { secretsFile: null }), /GPIO 12 is a hardware-PWM pin/);
  await write('pin.22.role = output\npin.22.name = topLight'); // a PCA9685 channel has that name
  await assert.rejects(loadConfig(dir, { secretsFile: null }), /channel 'topLight' is already provided by \[plugin.(pca9685|gpio)\]/);
});

test('mixer editor: a card\'s controls from amixer contents (WM8960, HDMI)', async () => {
  const { parseMixerContents, controlDirection, readMixer } = await import('../src/effects/mixer.js');
  const wm = parseMixerContents(pi('amixer-contents-wm8960.txt'));
  assert.equal(wm.length, 59);
  const hp = wm.find((c) => c.name === 'Headphone Playback Volume');
  assert.deepEqual([hp.type, hp.min, hp.max, hp.dbMin, hp.dbStep, hp.output, hp.direction], ['INTEGER', 0, 127, -121, 1, 'Headphone', 'out']);
  assert.deepEqual(wm.filter((c) => c.output).map((c) => c.output).sort(), ['Headphone', 'Speaker']); // one slider per output
  assert.equal(wm.find((c) => c.name === 'Playback Volume').output, null); // the digital level: a setting, not an output
  const sel = wm.find((c) => c.name === 'ADC Data Output Select');
  assert.equal(sel.type, 'ENUMERATED');
  assert.equal(sel.items.length, 4);
  assert.equal(wm.find((c) => c.name === 'PCM Playback -6dB Switch').type, 'BOOLEAN');
  assert.deepEqual(['ADC PCM Capture Volume', 'Left Input Boost Mixer LINPUT1 Volume', 'Capture Volume ZC Switch', 'ALC Target'].map(controlDirection), ['in', 'in', 'in', 'in']);
  assert.deepEqual(['Left Output Mixer PCM Playback Switch', 'Speaker AC Volume', 'DAC Deemphasis Switch'].map(controlDirection), ['out', 'out', 'out']);
  assert.deepEqual(parseMixerContents(pi('amixer-contents-vc4hdmi.txt')).filter((c) => c.output), []); // HDMI: the display sets the volume
  assert.match((await readMixer('bad card;rm')).error, /not a card name/);
  const fake = (cmd, args, cb) => cb(null, pi('amixer-contents-wm8960.txt'));
  assert.equal((await readMixer('wm8960soundcard', { execFn: fake })).controls.length, 59);
});
