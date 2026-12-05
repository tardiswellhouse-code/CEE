// Hardware driver selection. Every hardware module has a config section with `enabled`.
// enabled = false  → recording mock (software-only mode: PC development and tests).
// enabled = true   → real driver, loaded lazily so the PC never imports Pi-only native modules.
//
// Real drivers are registered here as they are written; until then enabling one is a clear
// startup error rather than a silent fallback to the mock.

const DRIVERS = {
  pca9685: {
    mock: async () => (await import('./mock/pca9685.js')).MockPca9685,
    real: async () => (await import('./pca9685.js')).Pca9685,
  },
};

/**
 * @param {keyof typeof DRIVERS} kind
 * @param {{enabled?: boolean, [k: string]: unknown}} section the hardware.ini section
 * @param {{logger?: object}} [deps]
 */
export async function createDriver(kind, section = {}, { logger } = {}) {
  const entry = DRIVERS[kind];
  if (!entry) throw new Error(`unknown driver kind: ${kind}`);

  const enabled = section.enabled === true;
  const loader = enabled ? entry.real : entry.mock;
  if (!loader) {
    throw new Error(`${kind}: real hardware driver not implemented yet (set enabled = false)`);
  }
  const Driver = await loader();
  logger?.info('driver.selected', { driver: kind, mock: !enabled });
  return new Driver({ ...section, logger });
}

export const driverKinds = Object.keys(DRIVERS);
