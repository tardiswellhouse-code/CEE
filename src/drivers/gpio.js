// GPIO inputs through the libgpiod v2 command-line tools (setup-notes §10 #2: sysfs/onoff is
// gone on Trixie). No native module: the initial level comes from `gpioget`, then a long-running
// `gpiomon` child reports every edge on one line of stdout ("<edge> <seconds>", edge 1 = rising,
// 2 = falling). gpiomon runs under `stdbuf -oL` so its output is never held in a pipe buffer.
// Verified with libgpiod 2.2.1 on the Pi 2026-11-15.
//
// createGpio({ enabled }) → { input({ pin, bias, debounceMs }) → GpioInput }
//   GpioInput: await start() → initial level (0/1); 'change' (level) events; stop().
// Levels are raw electrical levels; active-low logic is the cause plugin's job.

import { spawn as nodeSpawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { createInterface } from 'node:readline';

const BIAS_ARG = { NONE: 'disabled', PULL_UP: 'pull-up', PULL_DOWN: 'pull-down' };
const RESTART_MS = [1000, 2000, 5000, 10000, 30000];

export function createGpio({ enabled, chip = 'gpiochip0', logger, spawnFn = nodeSpawn }) {
  const mock = !enabled;
  const levels = new Map(); // mock: pin → level
  const mockInputs = new Map();
  return {
    mock,
    input(opts) {
      if (!mock) return new GpioInput({ ...opts, chip, logger, spawnFn });
      const input = new MockGpioInput(opts.pin, () => levels.get(opts.pin) ?? 0);
      mockInputs.set(opts.pin, input);
      return input;
    },
    /** Mock only: set a pin's level (tests, software mode). */
    inject(pin, level) {
      levels.set(pin, level);
      mockInputs.get(pin)?.set(level);
    },
  };
}

class MockGpioInput extends EventEmitter {
  constructor(pin, initial) {
    super();
    this.pin = pin;
    this.initial = initial;
    this.level = null;
  }
  async start() {
    this.level = this.initial();
    return this.level;
  }
  set(level) {
    if (this.level === null || level === this.level) return; // not started yet, or no change
    this.level = level;
    this.emit('change', level);
  }
  stop() {}
}

export class GpioInput extends EventEmitter {
  constructor({ pin, bias = 'NONE', debounceMs = 0, chip, logger, spawnFn }) {
    super();
    Object.assign(this, { pin, bias, debounceMs, chip, log: logger, spawnFn });
    this.level = null;
    this.child = null;
    this.stopping = false;
    this.restarts = 0;
  }

  async start() {
    this.level = await this.#read();
    this.#monitor();
    return this.level;
  }

  stop() {
    this.stopping = true;
    clearTimeout(this.restartTimer);
    this.child?.kill('SIGTERM');
    this.child = null;
  }

  #biasArgs() {
    return ['-b', BIAS_ARG[this.bias] ?? 'disabled'];
  }

  #read() {
    return new Promise((resolve, reject) => {
      const p = this.spawnFn('gpioget', ['-c', this.chip, '--numeric', ...this.#biasArgs(), String(this.pin)]);
      let out = '';
      let err = '';
      p.stdout.on('data', (d) => (out += d));
      p.stderr.on('data', (d) => (err += d));
      p.on('error', reject);
      p.on('close', (code) => {
        const v = out.trim();
        if (code === 0 && (v === '0' || v === '1')) resolve(Number(v));
        else reject(new Error(`gpioget GPIO${this.pin} failed (${code}): ${err.trim() || v}`));
      });
    });
  }

  #monitor() {
    const args = ['-oL', 'gpiomon', '-c', this.chip, ...this.#biasArgs(), '-e', 'both', '-F', '%e %S'];
    if (this.debounceMs > 0) args.push('-p', `${this.debounceMs}ms`);
    args.push(String(this.pin));
    const child = this.spawnFn('stdbuf', args);
    this.child = child;
    let err = '';
    child.stderr.on('data', (d) => (err += d));
    createInterface({ input: child.stdout }).on('line', (line) => {
      const m = /^([12])\s/.exec(line.trim() + ' ');
      if (!m) return;
      this.restarts = 0;
      const level = m[1] === '1' ? 1 : 0;
      if (level === this.level) return; // repeated edge (e.g. a glitch shorter than one read)
      this.level = level;
      this.emit('change', level);
    });
    child.on('error', (e) => this.log?.error('gpio.error', { pin: this.pin, err: e }));
    child.on('close', (code, signal) => {
      if (this.stopping || this.child !== child) return;
      // systemd's stop sends SIGTERM to the whole process group: gpiomon goes down together
      // with the engine, which is shutting down anyway — not a fault, nothing to restart.
      if (signal === 'SIGTERM') {
        this.log?.debug('gpio.monitorStopped', { pin: this.pin, signal });
        return;
      }
      const delay = RESTART_MS[Math.min(this.restarts++, RESTART_MS.length - 1)];
      this.log?.warn('gpio.monitorExited', { pin: this.pin, code, signal, stderr: err.trim().slice(0, 200), restartInMs: delay });
      this.restartTimer = setTimeout(() => this.#restart(), delay);
    });
  }

  async #restart() {
    if (this.stopping) return;
    try {
      const level = await this.#read();
      if (level !== this.level) {
        this.level = level;
        this.emit('change', level); // an edge may have been missed while gpiomon was down
      }
    } catch (e) {
      this.log?.warn('gpio.readFailed', { pin: this.pin, message: e.message });
    }
    if (!this.stopping) this.#monitor();
  }
}
