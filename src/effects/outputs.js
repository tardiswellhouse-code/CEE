// Channel value (0.0–1.0) → hardware output (spec §27, setup-notes §12).
//
//   pwm    duty = round(clamp(v) ^ gamma × maxValue)   gamma first, then the per-channel cap
//   onoff  on (4095) when v >= 0.5, else off (0)       e.g. the fan
//   motor  speed = round(clamp(v) × 4095) and a direction (RIGHT = forward, LEFT = backward, STOP),
//          to the plugin's driver.setMotor(ref, { dir, duty }) (decisions.md 2026-11-19); a
//          motor runs forward until told otherwise.
// Drivers: the PCA9685 (pca9685 channels), and per plugin the one it gave ctx.provideOutputs()
// (gpio included); a channel's `ref` (from provides()) says which output on that driver.
//
// Writes are asynchronous and never block the 25 ms tick: a channel is written only when its
// 12-bit duty changes, at most one write is in flight per channel, and newer values that arrive
// meanwhile coalesce into the next write. A failed write is retried once after 5 ms (spec §27.1).

export const FULL_ON = 4095;

export class Outputs {
  /**
   * Channels route by plugin: gpio channels to drivers.gpio (ref = BCM pin), the rest to the
   * PCA9685 (ref = its channel number).
   * @param {{config: object, drivers?: object, pwm: {setDuty(ch: number, duty: number): Promise<void>, setAllOff(): Promise<void>},
   *          logger: object}} opts
   */
  constructor({ config, pwm, drivers = {}, logger }) {
    this.pwm = pwm;
    this.drivers = drivers; // plugin id → { setDuty(ref, duty), setAllOff() } for channels not on the PWM board (gpio)
    this.log = logger;
    this.channels = new Map();
    for (const [name, c] of Object.entries(config.channels)) {
      if (c.kind === 'audio' || c.conduit) continue; // sound goes through the audio player; conduits drive nothing
      this.channels.set(name, { name, cfg: c, written: null, pending: null, inflight: null, warned: false });
    }
  }

  /** Duty (0–4095) a value maps to on this channel. */
  dutyFor(name, value) {
    const st = this.channels.get(name);
    const v = Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0;
    if (st.cfg.kind === 'onoff') return v >= 0.5 ? FULL_ON : 0;
    return Math.round(v ** st.cfg.gamma * st.cfg.maxValue);
  }

  /** Set a channel to a 0–1 value. Returns the duty it maps to (or null if unavailable). */
  set(name, value) {
    const st = this.channels.get(name);
    if (!st) return null;
    if (st.cfg.kind === 'motor') return this.#motor(st, { duty: Math.round((Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0) * FULL_ON) });
    const duty = this.dutyFor(name, value);
    if (st.inflight) {
      st.pending = duty;
    } else if (duty !== st.written) {
      this.#write(st, duty);
    }
    return duty;
  }

  /** RIGHT / LEFT / STOP on a motor channel: 'forward' | 'backward' | 'stop'. */
  setDirection(name, dir) {
    const st = this.channels.get(name);
    if (!st || st.cfg.kind !== 'motor') return null;
    return this.#motor(st, { dir });
  }

  /** A motor's new speed and/or direction → its driver (writes coalesce like duties do). */
  #motor(st, { duty, dir }) {
    st.motor ??= { dir: 'forward', duty: 0 };
    if (dir !== undefined) st.motor.dir = dir;
    if (duty !== undefined) st.motor.duty = duty;
    const d = this.drivers[st.cfg.plugin];
    if (!d?.setMotor) {
      if (!st.warned) {
        st.warned = true;
        this.log.warn('output.unavailable', { channel: st.name, kind: 'motor', reason: `no motor driver from plugin ${st.cfg.plugin}` });
      }
      return null;
    }
    const want = `${st.motor.dir}:${st.motor.duty}`;
    if (st.inflight) {
      st.pending = want;
    } else if (want !== st.written) {
      this.#writeMotor(st, want);
    }
    return st.motor.duty;
  }

  #writeMotor(st, want) {
    st.pending = null;
    const [dir, duty] = want.split(':');
    st.inflight = this.drivers[st.cfg.plugin].setMotor(this.#ref(st), { dir, duty: Number(duty) })
      .then(() => { st.written = want; })
      .catch((err) => this.log.error('output.writeFailed', { channel: st.name, dir, duty: Number(duty), err }))
      .finally(() => {
        st.inflight = null;
        if (st.pending !== null && st.pending !== st.written) this.#writeMotor(st, st.pending);
        else st.pending = null;
      });
  }

  /** Which output of its driver a channel is: provides()' ref, else the gpio pin / PCA9685 channel. */
  #ref(st) {
    return st.cfg.ref ?? (st.cfg.plugin === 'gpio' ? st.cfg.pin : st.cfg.channel);
  }

  #write(st, duty) {
    st.pending = null;
    st.inflight = (async () => {
      try {
        await this.#setDuty(st, duty);
      } catch (err) {
        await new Promise((r) => setTimeout(r, 5));
        try {
          await this.#setDuty(st, duty);
        } catch (err2) {
          this.log.error('output.writeFailed', { channel: st.name, duty, err: err2 });
          return;
        }
      }
      st.written = duty;
    })().finally(() => {
      st.inflight = null;
      if (st.pending !== null && st.pending !== st.written) this.#write(st, st.pending);
      else st.pending = null;
    });
  }

  #setDuty(st, duty) {
    const d = st.cfg.plugin && st.cfg.plugin !== 'pca9685' ? this.drivers[st.cfg.plugin] : this.pwm;
    if (!d) throw new Error(`no driver for plugin ${st.cfg.plugin}`);
    return d.setDuty(this.#ref(st), duty);
  }

  /** Last duty actually written (diagnostics, tests). */
  written(name) {
    return this.channels.get(name)?.written ?? null;
  }

  /** Resolves when no write is in flight. */
  async settled() {
    for (;;) {
      const busy = [...this.channels.values()].map((s) => s.inflight).filter(Boolean);
      if (!busy.length) return;
      await Promise.all(busy);
    }
  }

  /**
   * Safe state (spec-review A9, decisions.md 2026-11-16): every pwm / onoff channel to its
   * outputs.ini safeValue (default 0). Used at engine start and stop, so a crash + restart
   * also ends there. Pending writes are dropped; writes in flight finish first.
   */
  async applySafeState() {
    for (const st of this.channels.values()) st.pending = null;
    await this.settled();
    const targets = [...this.channels.values()].filter((st) => st.cfg.kind === 'pwm' || st.cfg.kind === 'onoff');
    if (targets.every((st) => !st.cfg.safeValue)) return this.allOff();
    for (const st of this.channels.values()) { // motors: stopped, whatever the lights' safe values
      if (st.cfg.kind !== 'motor' || !this.drivers[st.cfg.plugin]?.setMotor) continue;
      try {
        await this.drivers[st.cfg.plugin].setMotor(this.#ref(st), { dir: 'stop', duty: 0 });
        st.written = 'stop:0';
      } catch (err) {
        this.log.error('output.writeFailed', { channel: st.name, err, during: 'safeState' });
      }
    }
    for (const st of targets) {
      const duty = this.dutyFor(st.name, st.cfg.safeValue ?? 0);
      try {
        await this.#setDuty(st, duty);
        st.written = duty;
      } catch (err) {
        this.log.error('output.writeFailed', { channel: st.name, duty, err, during: 'safeState' });
      }
    }
  }

  /** Everything off (the all-zero safe state). */
  async allOff() {
    for (const st of this.channels.values()) st.pending = null;
    await this.settled();
    await this.pwm?.setAllOff();
    for (const d of Object.values(this.drivers)) await d.setAllOff?.(); // motors stop here too
    for (const st of this.channels.values()) {
      st.written = st.cfg.kind === 'motor' ? 'stop:0' : 0;
      if (st.motor) st.motor = { dir: 'forward', duty: 0 };
    }
  }
}
