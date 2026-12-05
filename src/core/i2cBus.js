// I²C bus service (docs/plugin-architecture.md §6): every I²C device plugin (PCA9685, motor HAT,
// later sensors / ADCs) goes through here, so one physical bus is opened once and every transfer
// on it — from any device — runs one at a time, in order.
//
//   const bus = await i2c.open(1);   // a handle: readByte, writeByte, writeI2cBlock, readI2cBlock, close
//   await i2c.scan(1);               // → [0x40, 0x70, …] present addresses (discovery)
//
// Handles are reference-counted: the bus closes when the last handle closes. A failed transfer
// rejects for its caller only; the queue carries on. Real buses come from the optional `i2c-bus`
// package (built on the Pi); `mock: true` gives an in-memory bus for software mode and tests.

export function createI2cService({ logger, openRaw = defaultOpenRaw, mock = false } = {}) {
  const buses = new Map(); // number → { raw, refs, queue }

  async function busFor(number) {
    let b = buses.get(number);
    if (!b) {
      b = { raw: null, refs: 0, queue: Promise.resolve(), opening: null };
      buses.set(number, b);
    }
    if (!b.raw) {
      b.opening ??= (mock ? Promise.resolve(mockBus()) : openRaw(number)).then((raw) => {
        b.raw = raw;
        logger?.debug('i2c.open', { bus: number, mock });
        return raw;
      }).finally(() => { b.opening = null; });
      await b.opening;
    }
    return b;
  }

  /** Run fn(raw) after every earlier transfer on this bus. */
  function run(b, fn) {
    const p = b.queue.then(() => {
      if (!b.raw) throw new Error('I2C bus is closed');
      return fn(b.raw);
    });
    b.queue = p.catch(() => {});
    return p;
  }

  return {
    mock,

    async open(number) {
      const b = await busFor(number);
      b.refs++;
      let closed = false;
      const op = (name) => (...args) => run(b, (raw) => raw[name](...args));
      return {
        readByte: op('readByte'),
        writeByte: op('writeByte'),
        readWord: op('readWord'),
        writeWord: op('writeWord'),
        readI2cBlock: op('readI2cBlock'),
        writeI2cBlock: op('writeI2cBlock'),
        async close() {
          if (closed) return;
          closed = true;
          b.refs--;
          if (b.refs > 0) return;
          await b.queue;
          const raw = b.raw;
          b.raw = null;
          await raw?.close?.();
          logger?.debug('i2c.close', { bus: number });
        },
      };
    },

    /** Addresses that answer on the bus (0x03–0x77), for discovery. */
    async scan(number) {
      const b = await busFor(number);
      b.refs++;
      try {
        return await run(b, (raw) => (raw.scan ? raw.scan(0x03, 0x77) : []));
      } finally {
        b.refs--;
        if (b.refs === 0) {
          await b.queue;
          const raw = b.raw;
          b.raw = null;
          await raw?.close?.();
        }
      }
    },

    /** Close every bus (engine shutdown). */
    async closeAll() {
      for (const b of buses.values()) {
        await b.queue;
        const raw = b.raw;
        b.raw = null;
        b.refs = 0;
        await raw?.close?.();
      }
    },
  };
}

async function defaultOpenRaw(number) {
  let i2c;
  try {
    i2c = await import('i2c-bus');
  } catch (err) {
    throw new Error('the i2c-bus package is not installed (it is built on the Pi by npm ci)', { cause: err });
  }
  return (i2c.default ?? i2c).openPromisified(number);
}

/** An in-memory bus: devices are register maps added with `mock.addDevice(addr)`. */
function mockBus() {
  const devices = new Map();
  const dev = (addr) => {
    const d = devices.get(addr);
    if (!d) {
      const e = new Error(`no device at 0x${addr.toString(16)}`);
      e.code = 'EREMOTEIO';
      throw e;
    }
    return d;
  };
  return {
    addDevice(addr) { devices.set(addr, new Map()); },
    async readByte(addr, reg) { return dev(addr).get(reg) ?? 0; },
    async writeByte(addr, reg, v) { dev(addr).set(reg, v); },
    async readWord(addr, reg) { return dev(addr).get(reg) ?? 0; },
    async writeWord(addr, reg, v) { dev(addr).set(reg, v); },
    async readI2cBlock(addr, reg, len, buf) { const d = dev(addr); for (let i = 0; i < len; i++) buf[i] = d.get(reg + i) ?? 0; return { bytesRead: len, buffer: buf }; },
    async writeI2cBlock(addr, reg, len, buf) { const d = dev(addr); for (let i = 0; i < len; i++) d.set(reg + i, buf[i]); return { bytesWritten: len, buffer: buf }; },
    async scan() { return [...devices.keys()].sort((a, b) => a - b); },
    async close() {},
  };
}
