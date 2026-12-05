// Real PCA9685 driver (Adafruit 16-channel PWM bonnet) over Linux I2C via `i2c-bus`.
// Same interface as drivers/mock/pca9685.js.
//
// Register use follows the NXP PCA9685 datasheet (rev. 4) and diag/pwmtest.sh, which was
// verified on the bench 2026-11-01:
//   init:   MODE1 = SLEEP|ALLCALL → PRE_SCALE → all outputs full-off → MODE1 = AI|ALLCALL
//           (wake, register auto-increment) → wait ≥ 500 µs for the oscillator →
//           MODE2 = OUTDRV (totem-pole outputs, driving the XY-MOS gates directly).
//   output: one 4-byte auto-increment block write of LEDn_ON_L..LEDn_OFF_H per update.
//           Outputs change on the I2C STOP (MODE2.OCH = 0), so a block write is atomic — no
//           half-updated glitch between the low and high bytes (spec-review B5).
//           duty 0 → full-off bit; duty 4095 → full-on bit (true 100 %); else ON = 0, OFF = duty.
// All bus traffic is serialised through one promise queue.

export const CHANNELS = 16;
export const MAX_DUTY = 4095;

const MODE1 = 0x00;
const MODE2 = 0x01;
const LED0_ON_L = 0x06;
const ALL_LED_ON_L = 0xfa;
const PRE_SCALE = 0xfe;

const MODE1_AI = 0x20;
const MODE1_SLEEP = 0x10;
const MODE1_ALLCALL = 0x01;
const MODE2_OUTDRV = 0x04;
const FULL = 0x10; // bit 4 of LEDn_ON_H / LEDn_OFF_H

const OSC_HZ = 25_000_000;

/** PRE_SCALE value for an output frequency (datasheet eq. 1), clamped to the chip's 3..255. */
export function prescaleFor(frequency) {
  return Math.min(255, Math.max(3, Math.round(OSC_HZ / (4096 * frequency)) - 1));
}

/** The 4 bytes written to LEDn_ON_L..LEDn_OFF_H for a duty value. */
export function dutyBytes(duty) {
  if (duty <= 0) return [0x00, 0x00, 0x00, FULL];
  if (duty >= MAX_DUTY) return [0x00, FULL, 0x00, 0x00];
  return [0x00, 0x00, duty & 0xff, (duty >> 8) & 0x0f];
}

export class Pca9685 {
  /**
   * @param {{i2cBus?: number, i2cAddr?: number, frequency?: number, logger?: object,
   *          openBus?: (busNumber: number) => Promise<object>}} opts
   *   openBus: test hook; default is i2c-bus openPromisified (loaded only when used)
   */
  constructor({ i2cBus = 1, i2cAddr = 0x40, frequency = 1000, logger, openBus } = {}) {
    this.busNumber = i2cBus;
    this.addr = i2cAddr;
    this.frequency = frequency;
    this.log = logger;
    this.openBus = openBus ?? defaultOpenBus;
    this.bus = null;
    this.duty = new Array(CHANNELS).fill(0);
    this.writes = 0;
    this.queue = Promise.resolve();
  }

  get where() {
    return `0x${this.addr.toString(16)} on I2C bus ${this.busNumber}`;
  }

  async open() {
    this.bus = await this.openBus(this.busNumber);
    try {
      await this.bus.readByte(this.addr, MODE1);
    } catch (err) {
      await this.bus.close().catch(() => {});
      this.bus = null;
      throw new Error(`PCA9685 not found at ${this.where} (${err.code ?? err.message})`, { cause: err });
    }
    const prescale = prescaleFor(this.frequency);
    await this.#op(async (bus) => {
      await bus.writeByte(this.addr, MODE1, MODE1_SLEEP | MODE1_ALLCALL); // prescale is only writable asleep
      await bus.writeByte(this.addr, PRE_SCALE, prescale);
      await bus.writeI2cBlock(this.addr, ALL_LED_ON_L, 4, Buffer.from(dutyBytes(0)));
      await bus.writeByte(this.addr, MODE1, MODE1_AI | MODE1_ALLCALL); // wake, auto-increment
      await new Promise((r) => setTimeout(r, 1)); // oscillator start-up ≥ 500 µs
      await bus.writeByte(this.addr, MODE2, MODE2_OUTDRV);
    });
    this.duty.fill(0);
    this.log?.info('driver.open', {
      driver: 'pca9685', at: this.where, frequency: this.frequency,
      prescale, actualHz: Math.round(OSC_HZ / (4096 * (prescale + 1))),
    });
  }

  async setDuty(channel, duty) {
    if (!Number.isInteger(channel) || channel < 0 || channel >= CHANNELS) {
      throw new RangeError(`PCA9685 channel out of range: ${channel}`);
    }
    if (!Number.isInteger(duty) || duty < 0 || duty > MAX_DUTY) {
      throw new RangeError(`PCA9685 duty out of range: ${duty}`);
    }
    await this.#op((bus) => bus.writeI2cBlock(this.addr, LED0_ON_L + 4 * channel, 4, Buffer.from(dutyBytes(duty))));
    this.duty[channel] = duty;
    this.writes++;
  }

  async setAllOff() {
    await this.#op((bus) => bus.writeI2cBlock(this.addr, ALL_LED_ON_L, 4, Buffer.from(dutyBytes(0))));
    this.duty.fill(0);
  }

  getDuty(channel) {
    return this.duty[channel];
  }

  /** Closes the bus. Outputs keep their last state (the bonnet stays powered; setup-notes §12). */
  async close() {
    if (!this.bus) return;
    const bus = this.bus;
    await this.queue.catch(() => {});
    this.bus = null;
    await bus.close();
    this.log?.debug('driver.close', { driver: 'pca9685', at: this.where });
  }

  /** Run one bus operation after all earlier ones (errors don't block later operations). */
  #op(fn) {
    if (!this.bus) return Promise.reject(new Error(`PCA9685 at ${this.where} is not open`));
    const bus = this.bus;
    const run = this.queue.then(() => fn(bus));
    this.queue = run.catch(() => {});
    return run;
  }
}

async function defaultOpenBus(busNumber) {
  let i2c;
  try {
    i2c = await import('i2c-bus');
  } catch (err) {
    throw new Error('the i2c-bus package is not installed (it is built on the Pi by npm ci)', { cause: err });
  }
  return (i2c.default ?? i2c).openPromisified(busNumber);
}
