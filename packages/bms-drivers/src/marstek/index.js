import { marstekDefinition } from './driver.js';

/**
 * Driver definitions of the Marstek family (docs/protocols/marstek.md, "spec" below):
 * - `marstek-ble`: Marstek Venus home batteries (Venus E v1/v2 and 3.0, Venus A, Venus D) on
 *   service FF00 with write FF01 and notify FF02. Its probe is one runtime info request (0x03),
 *   accepted for a battery sized answer (spec 4).
 *
 * Registration: Venus batteries advertise `MST_` names, which rank them first. JBD, KS and BLUETTI
 * share service FF00 with the characteristics the other way round, so on an unnamed FF00 device
 * this driver comes after them and writes to a characteristic they only notify on.
 * @type {import('../index.js').DriverDefinitionWithDemo[]}
 */
export const marstekDrivers = [marstekDefinition];

export { MARSTEK_BLE_PROFILE, MARSTEK_VENDOR, MarstekDriver, buildMarstekSchema, commandFrame, marstekDefinition, marstekModel, marstekSnapshot, settingValue } from './driver.js';
export { createMarstekSimulator } from './simulator.js';
export * as marstekProtocol from './protocol.js';
