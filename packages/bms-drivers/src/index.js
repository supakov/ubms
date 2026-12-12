import { jkDrivers } from './jk/index.js';
import { antDrivers } from './ant/index.js';
import { dalyDrivers } from './daly/index.js';
import { atorchDrivers } from './atorch/index.js';
import { neeyDrivers } from './neey/index.js';
import { dalyBalancerDrivers } from './daly-balancer/index.js';
import { jbdDefinition, jbdUpRs485Definition } from './jbd/index.js';
import { seplosDrivers } from './seplos/index.js';
import { ksDrivers } from './ks/index.js';
import { bluettiDrivers } from './bluetti/index.js';
import { fossibotDrivers } from './fossibot/index.js';
import { ecoflowDrivers } from './ecoflow/index.js';
import { marstekDrivers } from './marstek/index.js';
import { deyeBleDefinition, deyeCanDefinition, deyeRs485Definition } from './deye/index.js';

/**
 * @typedef {{ name: string, chunkSize?: number, options?: () => Record<string, any>, create: (link: import('@ubms/transport').Link) => { stop?: () => void } }} DemoDefinition
 *   `options`: connection options of the demo, for drivers that need login data the user would
 *   enter for a real device
 * @typedef {import('@ubms/bms-core/driver').DriverDefinition & { demo?: DemoDefinition }} DriverDefinitionWithDemo
 */

/**
 * All driver definitions, in detection order. Each family keeps its definitions in its own
 * folder; a definition may carry a `demo` entry with a device simulator that speaks the real
 * protocol over an in-memory link.
 *
 * Verified drivers first: the families that have worked with real devices (JK, ANT, JBD, Daly,
 * Atorch; `verified: true` in their definitions, see bms-core driver.js) come before every driver
 * that is not verified yet, in the type selector and in detection. A test keeps it that way
 * (packages/bms-drivers/test/order.test.js).
 *
 * Bluetooth candidates are ranked by name first (registry.js), so this order only decides among
 * equal ranks, for example for renamed devices:
 * - FFE0 / FFE1 (JK, ANT, Atorch, NEEY): the two JK probes first (JK BMS are the most common and
 *   have user defined names), then ANT, then Atorch, which only listens during detection (3 s),
 *   then NEEY. The JK family stays first, so the default demo stays `jk-ble`. A renamed NEEY
 *   balancer waits for the JK and ANT probes and the Atorch listen window before its own probe.
 * - FF00 and FFF0 (JBD, Daly, KS, Seplos, BLUETTI, Marstek): `jbd` first (one short read that a JBD
 *   answers in about 0.25 s, and an unnamed FF00 device is more often a JBD than a Daly), then the
 *   Daly balancer before `daly-modbus`, which would accept a balancer, then the Daly BMS drivers.
 *   The drivers that are not verified follow: `ks-ble` (KS modules advertise no recognisable name
 *   and answer only the 7B frames, docs/protocols/ks.md section 6, so an unnamed KS module now also
 *   waits for the Daly probes), then Seplos (its names BPxx, SPxxB, XZH rank first anyway), then
 *   BLUETTI power stations (`bluetti-ble`), which advertise their model and serial number and rank
 *   first by name (docs/protocols/bluetti.md section 3.4), then Marstek Venus batteries
 *   (`marstek-ble`, `MST_` names; on an unnamed FF00 device their characteristics are the other
 *   way round from JBD, KS and BLUETTI, docs/protocols/marstek.md section 2).
 * - A002 (Fossibot, AFERIY): no other family uses it, so `fossibot-ble` only matters for ties.
 * - 0001 (EcoFlow): no other family uses it either; `ecoflow-ble` probes with the first step of the
 *   key exchange, which changes nothing on the station (docs/protocols/ecoflow.md section 11).
 * - FFF1 (Deye): no other family uses it, so `deye-ble` only matters for ties.
 * - Serial: the verified drivers (JK, ANT, JBD, Daly) first, then the rare address based
 *   `jbd-up-rs485` (not verified, read only), then `deye-rs485` (one short AA 55 read that Seplos
 *   and Pylontech packs ignore; after Seplos a Deye pack would first sit through the three Seplos
 *   trials), then Seplos. `deye-can` needs an SLCAN USB-CAN adapter and carries
 *   `links.serial.autoDetect: false`, so it runs only when selected explicitly.
 * See the detection sections of docs/protocols/*.md and the comments in each family's index.js.
 * @type {DriverDefinitionWithDemo[]}
 */
export const drivers = [
  // Verified with real devices.
  ...jkDrivers,
  ...antDrivers,
  jbdDefinition,
  ...dalyBalancerDrivers,
  ...dalyDrivers,
  ...atorchDrivers,
  // Not verified yet.
  ...neeyDrivers,
  ...ksDrivers,
  jbdUpRs485Definition,
  deyeRs485Definition,
  ...seplosDrivers,
  ...bluettiDrivers,
  ...marstekDrivers,
  ...fossibotDrivers,
  ...ecoflowDrivers,
  deyeBleDefinition,
  deyeCanDefinition,
];

export { SimBattery } from './common/sim-battery.js';
export { KEY_FILES, installKeyFiles, keyMaterial, setKeyMaterial } from './common/key-files.js';
