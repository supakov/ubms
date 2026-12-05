import { bluettiDefinition } from './driver.js';

/**
 * Driver definitions of the BLUETTI family (docs/protocols/bluetti.md, "spec" below):
 * - `bluetti-ble`: BLUETTI power stations over Bluetooth, Modbus RTU through service FF00. Its probe
 *   reads the device type at register 110 (V2 layout), then at 10 (V1 layout), both read only
 *   (spec 3.4). Units that send the challenge of the encrypted layer get its handshake first and
 *   the same reads in envelopes (spec 4, encryption.js).
 *
 * Registration: BLUETTI shares the FF00 layout with JBD and KS. The stations advertise their model
 * and serial number (`AC200PL2425000061395`), which ranks this driver first for them (spec 1.4).
 * Without such a name it comes after the BMS drivers of FF00, so a JBD or KS module never waits for
 * the BLUETTI reads.
 * @type {import('../index.js').DriverDefinitionWithDemo[]}
 */
export const bluettiDrivers = [bluettiDefinition];

export { BLUETTI_BLE_PROFILE, BLUETTI_VENDOR, BluettiDriver, VARIANT, bluettiDefinition, bluettiSnapshot, modelFromType, pollPlan, timeEstimate } from './driver.js';
export { CAPACITY_WH, NAME_PATTERN, NAME_PREFIXES, V1_MODELS, V2_MODELS, layoutOf, modelFromName, switchesOf } from './models.js';
export { createBluettiSimulator } from './simulator.js';
export * as bluettiProtocol from './protocol.js';
export * as bluettiEncryption from './encryption.js';
