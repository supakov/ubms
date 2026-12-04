/**
 * EcoFlow models by serial number prefix (docs/protocols/ecoflow.md, spec 2.4).
 *
 * Families:
 * - `river3`, `delta3`, `deltapro3`: protobuf status (`DisplayPropertyUpload`) and commands
 *   (`ConfigWrite`), inner packet version 0x13, payloads XOR-ed;
 * - `river2`, `delta2`, `delta2max`: binary heartbeat structs, inner packet version 2.
 * Delta Pro (first generation), Delta Pro Ultra, PowerStream and the other devices of the sources
 * need extra session duties or other messages and are not supported (spec 9.1).
 */

/**
 * @typedef {'river3'|'delta3'|'deltapro3'|'river2'|'delta2'|'delta2max'} Family
 *
 * @typedef {Object} ModelInfo
 * @property {string} model
 * @property {Family} family
 * @property {boolean} protobuf
 * @property {number} version inner packet version of the authentication packets
 * @property {boolean} xor the device XORs the payload of its packets (spec 4.5)
 * @property {[number, number]} acChargePower range of the AC charging power setting, W
 */

/** @type {Array<[string[], string, Family]>} */
const TABLE = [
  [['R601', 'R603'], 'RIVER 2', 'river2'],
  [['R611', 'R613'], 'RIVER 2 Max', 'river2'],
  [['R621', 'R623'], 'RIVER 2 Pro', 'river2'],
  [['R651', 'R653', 'R654', 'R655'], 'RIVER 3', 'river3'],
  [['R631', 'R634', 'R635'], 'RIVER 3 Plus', 'river3'],
  [['R331', 'R335', 'R701'], 'DELTA 2', 'delta2'],
  [['R351', 'R354'], 'DELTA 2 Max', 'delta2max'],
  [['D361', 'D365'], 'DELTA 3 1500', 'delta2'],
  [['P231'], 'DELTA 3', 'delta3'],
  [['P321', 'P322'], 'DELTA 3 Classic', 'delta3'],
  [['P351'], 'DELTA 3 Plus', 'delta3'],
  [['D3N1'], 'DELTA 3 Max', 'delta3'],
  [['D3M1'], 'DELTA 3 Max Plus', 'delta3'],
  [['D751'], 'DELTA 3 Ultra', 'delta3'],
  [['D511'], 'DELTA 3 Ultra Plus', 'delta3'],
  [['PR11', 'PR12', 'PR21'], 'DELTA 3 Air', 'delta3'],
  [['MR51', 'MR54'], 'DELTA Pro 3', 'deltapro3'],
];

/** AC charging power ranges by family (spec 6.3; protobuf models report their maximum, field 458). @type {Record<Family, [number, number]>} */
const AC_CHARGE = {
  river2: [100, 940],
  delta2: [200, 1200],
  delta2max: [200, 2400],
  river3: [50, 305],
  delta3: [200, 1500],
  deltapro3: [400, 3000],
};

/** Prefixes of devices the sources know but this driver does not support (spec 2.4). */
const UNSUPPORTED = ['DCA', 'DCK', 'DCE', 'DCC', 'DCU', 'DCT', 'DCG', 'DCS', 'DCF', 'DCJ', 'Z1', 'R511', 'Y711', 'P101', 'HW51', 'G371', 'G351', 'F371', 'F372', 'DC01', 'BK', 'ES11', 'N011', 'P521', 'PR51', 'PR61', 'PR71', 'PR81'];

/**
 * Normalised serial number: upper case, no spaces.
 * @param {unknown} serial
 */
export function normaliseSerial(serial) {
  return String(serial ?? '')
    .replace(/\s+/g, '')
    .toUpperCase();
}

/**
 * Model of a serial number, or null for an unknown or unsupported prefix.
 * @param {string} serial
 * @returns {ModelInfo | null}
 */
export function modelFromSerial(serial) {
  const s = normaliseSerial(serial);
  for (const [prefixes, model, family] of TABLE) {
    if (!prefixes.some((p) => s.startsWith(p))) continue;
    const protobuf = family === 'river3' || family === 'delta3' || family === 'deltapro3';
    return {
      model,
      family,
      protobuf,
      version: protobuf ? 0x03 : 0x02,
      // Delta 2 family frames are XOR-ed, River 2 and Delta 2 Max frames are not (spec 4.5).
      xor: protobuf || family === 'delta2',
      acChargePower: AC_CHARGE[family],
    };
  }
  return null;
}

/** @param {string} serial */
export const isUnsupportedSerial = (serial) => UNSUPPORTED.some((p) => normaliseSerial(serial).startsWith(p));

/** Advertised name patterns (spec 2.3): `EF-` plus a model code, or `ECOFLOW_BLE`. */
export const NAME_PREFIXES = Object.freeze(['EF-', 'ECOFLOW', 'EcoFlow', 'Ecoflow']);
