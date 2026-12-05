// Recording mock of the PCA9685 PWM driver. Used in software-only mode (PC development,
// [pwm_board] enabled = false) and in tests. Same interface as the real driver will have:
//
//   await open()                   initialise the chip
//   await setDuty(channel, duty)   channel 0-15, duty 0-4095 (12-bit)
//   await setAllOff()              every channel to 0 (shutdown / safe state)
//   await close()
//   getDuty(channel)               last value written (sync, for diagnostics)
//
// The interface is provisional: it is refined when the real driver is written.

export const CHANNELS = 16;
export const MAX_DUTY = 4095;

export class MockPca9685 {
  constructor({ logger } = {}) {
    this.log = logger;
    this.isOpen = false;
    this.duty = new Array(CHANNELS).fill(0);
    /** Every write, in order: { channel, duty }. Tests assert on this. */
    this.writes = [];
  }

  async open() {
    this.isOpen = true;
    this.log?.debug('driver.open', { driver: 'pca9685', mock: true });
  }

  async setDuty(channel, duty) {
    this.#assertOpen();
    if (!Number.isInteger(channel) || channel < 0 || channel >= CHANNELS) {
      throw new RangeError(`PCA9685 channel out of range: ${channel}`);
    }
    if (!Number.isInteger(duty) || duty < 0 || duty > MAX_DUTY) {
      throw new RangeError(`PCA9685 duty out of range: ${duty}`);
    }
    this.duty[channel] = duty;
    this.writes.push({ channel, duty });
  }

  async setAllOff() {
    this.#assertOpen();
    for (let ch = 0; ch < CHANNELS; ch++) this.duty[ch] = 0;
    this.writes.push({ channel: 'all', duty: 0 });
  }

  getDuty(channel) {
    return this.duty[channel];
  }

  async close() {
    this.isOpen = false;
    this.log?.debug('driver.close', { driver: 'pca9685', mock: true });
  }

  #assertOpen() {
    if (!this.isOpen) throw new Error('PCA9685 driver used before open()');
  }
}
