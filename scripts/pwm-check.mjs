#!/usr/bin/env node
// Bench tool for the PCA9685 through the engine's real driver (run on the Pi).
//
//   node scripts/pwm-check.mjs <channel>   fade channel up and down twice (gamma 2.2), then off
//   node scripts/pwm-check.mjs --walk [--from N --to M]
//                                          channels N..M (default 0..15) one at a time: fade up 1 s,
//                                          hold 3 s, off, 1 s gap — for the channel→load map
//   node scripts/pwm-check.mjs --off       all channels off
// Options: --bus N (default 1)  --addr 0x40  --freq 1000
// Do not run while the engine is running: both would drive the same chip.

import { parseArgs } from 'node:util';
import { Pca9685 } from '../src/drivers/pca9685.js';

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    walk: { type: 'boolean', default: false },
    from: { type: 'string', default: '0' },
    to: { type: 'string', default: '15' },
    off: { type: 'boolean', default: false },
    bus: { type: 'string', default: '1' },
    addr: { type: 'string', default: '0x40' },
    freq: { type: 'string', default: '1000' },
  },
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const GAMMA = 2.2;
const duty = (v) => Math.round(Math.min(1, Math.max(0, v)) ** GAMMA * 4095);

async function fade(pwm, ch, from, to, ms) {
  const steps = Math.max(1, Math.round(ms / 25));
  for (let i = 1; i <= steps; i++) {
    await pwm.setDuty(ch, duty(from + ((to - from) * i) / steps));
    await sleep(25);
  }
}

const pwm = new Pca9685({ i2cBus: Number(values.bus), i2cAddr: Number(values.addr), frequency: Number(values.freq) });
const stamp = () => new Date().toLocaleTimeString();
let interrupted = false;
process.on('SIGINT', () => { interrupted = true; });

try {
  await pwm.open();
  if (values.off) {
    console.log('all channels off');
  } else if (values.walk) {
    for (let ch = Number(values.from); ch <= Number(values.to) && !interrupted; ch++) {
      console.log(`${stamp()}  channel ${ch} now`);
      await fade(pwm, ch, 0, 1, 1000);
      await sleep(3000);
      await pwm.setDuty(ch, 0);
      await sleep(1000);
    }
  } else {
    const ch = Number(positionals[0]);
    if (!Number.isInteger(ch) || ch < 0 || ch > 15) throw new Error('usage: pwm-check.mjs <channel 0-15> | --walk | --off');
    console.log(`${stamp()}  fading channel ${ch} twice`);
    for (let k = 0; k < 2 && !interrupted; k++) {
      await fade(pwm, ch, 0, 1, 2000);
      await fade(pwm, ch, 1, 0, 2000);
    }
  }
} finally {
  if (pwm.bus) {
    await pwm.setAllOff();
    await pwm.close();
  }
}
console.log(`${stamp()}  done, all off${interrupted ? ' (interrupted)' : ''}`);
