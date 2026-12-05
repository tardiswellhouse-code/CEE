// Adafruit DC & Stepper Motor HAT — built in (CLAUDE.md: motor code stays in the engine), and
// written only against the public plugin API, so it is also the worked example of a HARDWARE plugin
// (docs/plugins.md):
// channels that drive real outputs, through ctx.provideOutputs(), on the shared I²C bus service.
// (The snmptrap example shows a service plugin: a conduit with its own step.)
//
// The board: a PCA9685 PWM chip (I²C 0x60 by default; solder jumpers move it up to 0x7F) driving
// two TB6612 dual H-bridges — four DC motors, M1–M4. Each motor uses three PCA9685 outputs: PWM
// (speed) and IN1 / IN2 (direction). The output numbers are Adafruit's own mapping, from their
// Adafruit_MotorHAT library (Adafruit_DCMotor):
//     M1: PWM 8,  IN2 9,  IN1 10        M3: PWM 2, IN2 3, IN1 4
//     M2: PWM 13, IN2 12, IN1 11        M4: PWM 7, IN2 6, IN1 5
//   forward:  IN1 high, IN2 low       backward: IN1 low, IN2 high       stop: both low (coast)
// IN pins are driven fully on / off with the PCA9685's FULL bits; the PWM pin carries the speed.
// [VERIFY on the owner's second Pi] direction sense against a real motor (swap the motor leads,
// or RIGHT / LEFT, if it runs the wrong way).
//
// Config ([plugin.motorhat] in plugins.ini):
//   enabled = true          i2cBus = 1        i2cAddr = 0x60        frequency = 1600
//   motor.1.name = turntable     (a channel of kind motor; motor.2 … motor.4 likewise)
// A script on a motor channel:   RIGHT ; 0.6 FOR 5 ; LEFT ; t/10 FOR 10 ; STOP
//
// Simulated (--simulate, no hardware): nothing is opened; every speed / direction change is
// logged instead, so scripts can be tried on a PC.

const MODE1 = 0x00;
const MODE2 = 0x01;
const LED0_ON_L = 0x06;
const ALL_LED_ON_L = 0xfa;
const PRE_SCALE = 0xfe;
const MODE1_SLEEP = 0x10;
const MODE1_AI = 0x20;
const MODE1_ALLCALL = 0x01;
const MODE2_OUTDRV = 0x04;
const FULL = 0x10; // bit 4 of LEDn_ON_H / LEDn_OFF_H
const MAX_DUTY = 4095;

/** Motor number → its PCA9685 outputs (Adafruit's mapping). */
export const PINS = { 1: { pwm: 8, in1: 10, in2: 9 }, 2: { pwm: 13, in1: 11, in2: 12 }, 3: { pwm: 2, in1: 4, in2: 3 }, 4: { pwm: 7, in1: 5, in2: 6 } };

/** LEDn_ON_L..LEDn_OFF_H for a duty: 0 = the full-off bit, 4095 = the full-on bit, else ON 0 / OFF duty. */
export function dutyBytes(duty) {
  if (duty <= 0) return [0x00, 0x00, 0x00, FULL];
  if (duty >= MAX_DUTY) return [0x00, FULL, 0x00, 0x00];
  return [0x00, 0x00, duty & 0xff, (duty >> 8) & 0x0f];
}

/** The three writes (output, duty) that put a motor in a state. */
export function motorWrites(motor, { dir, duty }) {
  const p = PINS[motor];
  if (!p) throw new RangeError(`no motor ${motor} (1–4)`);
  if (dir === 'stop' || duty <= 0) return [[p.in1, 0], [p.in2, 0], [p.pwm, 0]]; // coast
  const fwd = dir === 'forward';
  // Direction first, then speed: never drive the bridge with a stale direction.
  return [[p.in1, fwd ? MAX_DUTY : 0], [p.in2, fwd ? 0 : MAX_DUTY], [p.pwm, Math.min(MAX_DUTY, Math.max(0, Math.round(duty)))]];
}

const NAME = /^[A-Za-z][A-Za-z0-9_]*$/;
const hex = (a) => `0x${a.toString(16).padStart(2, '0')}`;

// ------------------------------------------------------------------ the plugin

export const plugin = {
  id: 'motorhat',
  name: 'Adafruit DC & Stepper Motor HAT',
  apiVersion: 1,
  // The editor's Help popup (decisions.md 2026-12-04): the plugin's help and each field's help.
  help: 'The Adafruit DC & Stepper Motor HAT: up to four DC motors, one motor row each, each a channel (kind motor) '
    + 'a script drives forward or back at a speed.',
  // [plugin.motorhat] settings. Field descriptors are plain objects (docs/plugins.md §Schema).
  schema: {
    fields: {
      enabled: { type: 'bool', default: false, help: 'Ticked: the plugin is loaded. Unticked: it is not loaded at all.' },
      i2cBus: { type: 'int', default: 1, min: 0, help: 'The I²C bus (1 on a Raspberry Pi).' },
      i2cAddr: { type: 'int', default: 0x60, min: 0x60, max: 0x7f, hex: true, help: 'The HAT\'s address (0x60 with no jumpers soldered). Discover lists what answers.' },
      // Adafruit's library runs the board at 1600 Hz; the PCA9685 tops out near 1526 Hz.
      frequency: { type: 'int', default: 1600, min: 24, max: 1600, help: 'The motor drive frequency in Hz.' },
    },
    groups: {
      motor: { keyed: /^[1-4]$/, keyMessage: 'a motor number 1–4', label: 'Motors — one row per motor (M1–M4)', fields: {
        name: { type: 'string', required: true, nonEmpty: true, pattern: NAME, patternMessage: 'a channel name: letters, digits and _', help: 'The channel name sub-effects use.' },
        label: { type: 'string', default: '', help: 'A friendlier name for the pages (optional).' },
      } },
    },
  },
  // Each motor row is a channel of kind motor; ref = the motor number (what setMotor gets).
  provides: (v) => ({ inputs: [], channels: v.motor.map((r) => ({ name: r.name, kind: 'motor', ref: Number(r.key), label: r.label || `Motor M${r.key}`, line: r.line })) }),
  reserves: (v) => [`i2c:${v.i2cBus}:${hex(v.i2cAddr)}`],
  discoverRow: 'motor', // the editor's Discover adds rows to this group
  // The config editor's Discover button: which addresses answer on the bus.
  async discover(env) {
    if (env.simulate) return { found: [], notes: ['simulated hardware: nothing to discover'] };
    const bus = env.config.i2cBus ?? 1;
    let answering;
    try {
      answering = await env.i2c.scan(bus);
    } catch (err) {
      return { found: [], notes: [`I²C bus ${bus}: ${err.message}`] };
    }
    const found = answering.filter((a) => a >= 0x60 && a <= 0x7f && a !== 0x70).map((a) => ({
      key: hex(a), label: `${hex(a)} on bus ${bus}`, detail: 'could be a Motor HAT (its PCA9685)', configured: a === env.config.i2cAddr,
      suggest: a === env.config.i2cAddr ? null : { i2cAddr: hex(a) },
    }));
    return { found, notes: found.length ? ['0x70 is every PCA9685\'s all-call address: not a board of its own.'] : [`nothing at 0x60–0x7F on bus ${bus}`] };
  },
};

export function create(ctx) {
  const cfg = ctx.config;
  let bus = null;
  const state = new Map(); // motor → { dir, duty } (simulated: what would have been written)

  const setPin = (pin, duty) => bus.writeI2cBlock(cfg.i2cAddr, LED0_ON_L + 4 * pin, 4, Buffer.from(dutyBytes(duty)));

  const driver = {
    /** A motor's direction and speed (the Outputs module coalesces calls; one at a time per motor). */
    async setMotor(motor, { dir, duty }) {
      state.set(motor, { dir, duty });
      if (ctx.simulate) return ctx.logger.debug('motorhat.motor', { motor, dir, duty, simulated: true });
      for (const [pin, d] of motorWrites(motor, { dir, duty })) await setPin(pin, d);
    },
    /** Not used by motor channels (they call setMotor); here so the driver fits every kind. */
    async setDuty(motor, duty) {
      return driver.setMotor(motor, { dir: state.get(motor)?.dir ?? 'forward', duty });
    },
    /** Engine start / stop and the all-off safe state: every output off — all motors coast. */
    async setAllOff() {
      state.clear();
      if (!ctx.simulate && bus) await bus.writeI2cBlock(cfg.i2cAddr, ALL_LED_ON_L, 4, Buffer.from(dutyBytes(0)));
    },
  };

  return {
    async init() {
      if (!ctx.simulate) {
        bus = await ctx.i2c.open(cfg.i2cBus);
        try {
          await bus.readByte(cfg.i2cAddr, MODE1);
        } catch (err) {
          throw new Error(`Motor HAT not found at ${hex(cfg.i2cAddr)} on I²C bus ${cfg.i2cBus} (${err.code ?? err.message})`, { cause: err });
        }
        // PCA9685 start-up (NXP datasheet rev. 4): sleep → prescale → all off → wake (auto-increment)
        // → ≥ 500 µs for the oscillator → totem-pole outputs.
        const prescale = Math.min(255, Math.max(3, Math.round(25_000_000 / (4096 * cfg.frequency)) - 1));
        await bus.writeByte(cfg.i2cAddr, MODE1, MODE1_SLEEP | MODE1_ALLCALL);
        await bus.writeByte(cfg.i2cAddr, PRE_SCALE, prescale);
        await bus.writeI2cBlock(cfg.i2cAddr, ALL_LED_ON_L, 4, Buffer.from(dutyBytes(0)));
        await bus.writeByte(cfg.i2cAddr, MODE1, MODE1_AI | MODE1_ALLCALL);
        await new Promise((r) => setTimeout(r, 1));
        await bus.writeByte(cfg.i2cAddr, MODE2, MODE2_OUTDRV);
        ctx.logger.info('motorhat.open', { at: `${hex(cfg.i2cAddr)} on bus ${cfg.i2cBus}`, frequency: cfg.frequency, prescale, motors: cfg.motor.map((m) => `M${m.key}=${m.name}`) });
      } else {
        ctx.logger.info('motorhat.open', { simulated: true, motors: cfg.motor.map((m) => `M${m.key}=${m.name}`) });
      }
      ctx.provideOutputs(driver);
    },
    async stop() {
      try {
        await driver.setAllOff(); // motors coast when the engine stops
      } finally {
        await bus?.close();
      }
    },
  };
}
