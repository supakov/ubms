import { ecoflowDefinition } from './driver.js';

/**
 * Driver definitions of the EcoFlow family (docs/protocols/ecoflow.md, "spec" below):
 * - `ecoflow-ble`: RIVER 2 and 3, DELTA 2, DELTA 2 Max, DELTA 3 and DELTA Pro 3 power stations
 *   through service 0001 (write 0002, notify 0003) or the Nordic UART service. Its probe is the
 *   first step of the key exchange, which every EcoFlow device answers with its public key and
 *   which changes nothing on the device (spec 3.2, 8).
 *
 * Registration: EcoFlow stations advertise `EF-` names and the manufacturer id 0xB5B5, which rank
 * them first by name; no BMS family uses service 0001, so the position only matters for ties.
 * @type {import('../index.js').DriverDefinitionWithDemo[]}
 */
export const ecoflowDrivers = [ecoflowDefinition];

export { ECOFLOW_BLE_PROFILES, ECOFLOW_VENDOR, EcoflowDriver, SERIAL_FIELD, USER_ID_FIELD, buildEcoflowSchema, commandPackets, ecoflowDefinition } from './driver.js';
export { DEMO_SERIAL, DEMO_USER_ID, createEcoflowSimulator, demoKeyTable } from './simulator.js';
export * as ecoflowProtocol from './protocol.js';
