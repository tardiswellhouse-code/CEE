// GPIO outputs (engine v2 item 3): the gpio plugin's output and pwm pins.
//
// output (onoff): libgpiod 2.x holds a line only while a process has it requested, and
//   `gpioset` has no interactive mode (verified on the Pi, libgpiod 2.2.1). So each output pin
//   is held by one `gpioset -c <chip> <pin>=<v>` that runs until the value changes; a change
//   stops it (and waits for its exit, so the line is free) and starts the next. Lines change
//   rarely (relays, LEDs), so the restart is fine; changes arriving meanwhile coalesce.
// pwm: software PWM from the kernel's pwm-gpio overlay (dtoverlay=pwm-gpio,gpio=<n> in
//   config.txt, one per pin). Each overlay instance is one pwmchip with one channel; the chip
//   for a pin is found from its device-tree node's `gpios` property (phandle, pin, flags as
//   big-endian u32). sysfs: export → pwm0/period, duty_cycle, enable. udev gives group gpio
//   access just after export, so the first writes are retried briefly.
// activeState LOW inverts both (0 V = on). Duty is 0–4095 (outputs.js maps value → duty).

import { spawn as nodeSpawn } from 'node:child_process';
import { readFile, readdir, writeFile, access } from 'node:fs/promises';
import path from 'node:path';

const FULL = 4095;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * @param {{ chip?: string, logger: object, spawnFn?: Function, pwmDir?: string, mock?: boolean }} o
 */
export function createGpioOutputs({ chip = 'gpiochip0', logger, spawnFn = nodeSpawn, pwmDir = '/sys/class/pwm', mock = false }) {
  const pins = new Map(); // pin → state

  /** pwm-gpio chip directory for a BCM pin, or null. */
  async function findPwmChip(pin) {
    let chips;
    try {
      chips = (await readdir(pwmDir)).filter((d) => /^pwmchip\d+$/.test(d));
    } catch {
      return null;
    }
    for (const c of chips) {
      const node = path.join(pwmDir, c, 'device', 'of_node');
      try {
        const compat = await readFile(path.join(node, 'compatible'), 'latin1');
        if (!compat.includes('pwm-gpio')) continue;
        const g = await readFile(path.join(node, 'gpios'));
        if (g.length >= 8 && g.readUInt32BE(4) === pin) return path.join(pwmDir, c);
      } catch { /* not a device-tree pwm chip */ }
    }
    return null;
  }

  async function sysWrite(file, value, tries = 20) {
    for (let i = 0; ; i++) {
      try {
        return await writeFile(file, String(value));
      } catch (err) {
        if (i >= tries || !['EACCES', 'ENOENT', 'EPERM'].includes(err.code)) throw err;
        await sleep(50); // udev is still fixing the permissions of a fresh export
      }
    }
  }

  // ---------------------------------------------------------------- output (gpioset holder)
  function holdValue(st, level) {
    return new Promise((resolve) => {
      const p = spawnFn('gpioset', ['-c', chip, `${st.pin}=${level}`], { stdio: ['ignore', 'ignore', 'pipe'] });
      let err = '';
      p.stderr?.on('data', (d) => { err += d; });
      p.on('error', (e) => {
        logger.error('gpio.outputFailed', { pin: st.pin, message: e.message });
        resolve(null);
      });
      p.on('exit', (code, signal) => {
        if (st.proc === p) st.proc = null;
        if (!st.stopping.has(p)) logger.error('gpio.outputExited', { pin: st.pin, code, signal, stderr: err.trim().slice(0, 200) });
      });
      // gpioset has requested the line once it is running; give it a moment to fail fast.
      setTimeout(() => resolve(p), 30);
    });
  }

  async function stopProc(st, p) {
    if (!p || p.exitCode !== null) return;
    st.stopping.add(p);
    const gone = new Promise((r) => p.once('exit', r));
    p.kill('SIGTERM');
    await Promise.race([gone, sleep(1000)]);
  }

  async function writeOutput(st, duty) {
    const on = duty >= FULL / 2;
    const level = (st.activeLow ? !on : on) ? 1 : 0;
    if (level === st.level) return;
    st.level = level;
    if (mock) return;
    await stopProc(st, st.proc);
    st.proc = await holdValue(st, level);
  }

  // ---------------------------------------------------------------- pwm (sysfs)
  async function openPwm(st) {
    st.chipDir = await findPwmChip(st.pin);
    if (!st.chipDir) {
      st.unavailable = true;
      logger.warn('gpio.pwmMissing', { pin: st.pin, channel: st.name,
        fix: `add dtoverlay=pwm-gpio,gpio=${st.pin} to /boot/firmware/config.txt and reboot` });
      return;
    }
    const ch = path.join(st.chipDir, 'pwm0');
    try {
      await access(ch);
    } catch {
      await sysWrite(path.join(st.chipDir, 'export'), 0);
    }
    st.period = Math.round(1e9 / st.frequency);
    await sysWrite(path.join(ch, 'enable'), 0).catch(() => {}); // period can't change while enabled on some chips
    await sysWrite(path.join(ch, 'duty_cycle'), 0);
    await sysWrite(path.join(ch, 'period'), st.period);
    await sysWrite(path.join(ch, 'enable'), 1);
    logger.info('gpio.pwmOpen', { pin: st.pin, channel: st.name, chip: path.basename(st.chipDir), hz: st.frequency });
  }

  async function writePwm(st, duty) {
    const d = st.activeLow ? FULL - duty : duty;
    if (d === st.level) return;
    st.level = d;
    if (mock || st.unavailable) return;
    await sysWrite(path.join(st.chipDir, 'pwm0', 'duty_cycle'), Math.round((st.period * d) / FULL), 0);
  }

  return {
    mock,
    /** Set up every output / pwm channel of the gpio plugin (config.channels with plugin gpio). */
    async open(channels) {
      for (const c of channels) {
        const st = { pin: c.pin, name: c.name, kind: c.kind, activeLow: c.activeState === 'LOW', frequency: c.frequency ?? 200,
          level: null, proc: null, stopping: new Set(), chipDir: null, period: 0, unavailable: false };
        pins.set(c.pin, st);
        if (c.kind === 'pwm' && !mock) await openPwm(st);
      }
    },
    async setDuty(pin, duty) {
      const st = pins.get(pin);
      if (!st) throw new Error(`GPIO ${pin} is not an output`);
      return st.kind === 'pwm' ? writePwm(st, duty) : writeOutput(st, duty);
    },
    async setAllOff() {
      for (const st of pins.values()) await this.setDuty(st.pin, 0);
    },
    /** Engine stop (after the safe state was written): release the lines. */
    async close() {
      for (const st of pins.values()) {
        if (st.kind === 'pwm' && st.chipDir && !mock) {
          // Leave the PWM running at its safe duty; just stop driving it from here.
          continue;
        }
        await stopProc(st, st.proc);
      }
    },
    /** Tests / diagnostics: the level last written (0/1 for outputs, duty for pwm). */
    level: (pin) => pins.get(pin)?.level ?? null,
    unavailable: (pin) => Boolean(pins.get(pin)?.unavailable),
  };
}
