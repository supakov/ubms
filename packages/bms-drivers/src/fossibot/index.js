import { fossibotDefinition } from './driver.js';

/**
 * Driver definitions of the Fossibot family (docs/protocols/fossibot.md, "spec" below):
 * - `fossibot-ble`: Fossibot, AFERIY and other Sydpower power stations with the original ("V0")
 *   register map, through service A002 (write C304, notify C305). Its probe is one read of the 80
 *   input registers, accepted for a plausible state of charge (spec 4, 8).
 *
 * Registration: no other family uses service A002, so the position only matters for ties.
 * @type {import('../index.js').DriverDefinitionWithDemo[]}
 */
export const fossibotDrivers = [fossibotDefinition];

export { FOSSIBOT_BLE_PROFILE, FOSSIBOT_VENDOR, FossibotDriver, buildFossibotSchema, fieldValue, fossibotDefinition, fossibotSnapshot, statusProblem, writeRaw } from './driver.js';
export { createFossibotSimulator } from './simulator.js';
export * as fossibotProtocol from './protocol.js';
