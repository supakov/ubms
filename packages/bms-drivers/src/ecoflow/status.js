import { msg } from '@ubms/bms-core';
import { bool, decodeMessage, float, int, uint } from './protobuf.js';

/**
 * Status decoding of EcoFlow power stations (docs/protocols/ecoflow.md, spec 5): the protobuf
 * `DisplayPropertyUpload` of the newer models and the binary heartbeats of the River 2 and
 * Delta 2 families, both reduced to one flat `StationValues` record and then to a snapshot.
 */

/** @typedef {import('@ubms/bms-core').BmsSnapshot} BmsSnapshot */
/** @typedef {import('@ubms/bms-core').PowerPort} PowerPort */
/** @typedef {import('@ubms/bms-core').ExtraValue} ExtraValue */
/** @typedef {import('./models.js').Family} Family */

/**
 * @typedef {Object} StationValues values in model units; undefined when the device has not sent them
 * @property {number} [soc] %
 * @property {number} [soh] %
 * @property {number} [voltage] battery V
 * @property {number} [current] battery A, + charging
 * @property {number} [batteryPower] W, + charging
 * @property {number} [inputTotal] W
 * @property {number} [outputTotal] W
 * @property {number} [acIn] W
 * @property {boolean} [acPlugged]
 * @property {number} [solarIn] W
 * @property {number} [solar2In] W (second DC input)
 * @property {number} [acOut] W
 * @property {number} [carOut] W
 * @property {number} [usbOut] W
 * @property {boolean} [acOn]
 * @property {boolean} [carOn]
 * @property {boolean} [usbOn]
 * @property {number} [acFrequency] Hz
 * @property {number} [cellTempMax] °C
 * @property {number} [cellTempMin] °C
 * @property {number} [mosTemp] °C
 * @property {number} [cellMax] V
 * @property {number} [cellMin] V
 * @property {number} [cycles]
 * @property {number} [capacityFull] Ah
 * @property {number} [capacityRemaining] Ah
 * @property {number} [capacityDesign] Ah
 * @property {number} [chargeMinutes] remaining charge time
 * @property {number} [dischargeMinutes] remaining discharge time
 * @property {number} [chargeLimit] %
 * @property {number} [dischargeLimit] %
 * @property {number} [acChargePower] W (setting)
 * @property {number} [acChargePowerMax] W (protobuf models)
 * @property {number} [errorCode] first non-zero error code
 */

// ---------------------------------------------------------------------------------------------
// Protobuf DisplayPropertyUpload (spec 5.1)
// ---------------------------------------------------------------------------------------------

/** Output state of a `flow_info_*` field: bits 0..1 equal to 2 or 3 mean on (spec 5.1). @param {number | undefined} v */
export const flowOn = (v) => (v === undefined ? undefined : (v & 3) >= 2);

/** @param {(number | undefined)[]} list */
const sum = (list) => (list.some((v) => v !== undefined) ? list.reduce((/** @type {number} */ a, v) => a + (v ?? 0), 0) : undefined);

/** @param {number | undefined} v output fields are negative (spec 5.1) */
const outW = (v) => (v === undefined ? undefined : Math.abs(v));

/** @param {number | undefined} v */
const inW = (v) => (v === undefined ? undefined : Math.max(0, v));

/**
 * Merge one DisplayPropertyUpload into the raw field record: a message carries only some fields
 * and every absent field keeps its previous value (spec 5.1).
 * @param {Record<number, number | boolean>} raw
 * @param {Uint8Array} payload
 * @returns {boolean} false for a malformed message
 */
export function mergeDisplay(raw, payload) {
  const f = decodeMessage(payload);
  if (!f) return false;
  for (const n of FLOATS) {
    const v = float(f, n);
    if (v !== undefined && Number.isFinite(v)) raw[n] = v;
  }
  for (const n of UINTS) {
    const v = uint(f, n);
    if (v !== undefined) raw[n] = v;
  }
  for (const n of INTS) {
    const v = int(f, n);
    if (v !== undefined) raw[n] = v;
  }
  for (const n of BOOLS) {
    const v = bool(f, n);
    if (v !== undefined) raw[n] = v;
  }
  return true;
}

/** Field numbers by wire type (spec 5.1 table). */
const FLOATS = [3, 4, 9, 10, 11, 12, 35, 36, 37, 54, 55, 56, 57, 70, 158, 242, 243, 262, 361, 368];
const UINTS = [1, 8, 13, 14, 15, 16, 30, 33, 47, 48, 49, 209, 211, 268, 269, 270, 271, 275, 357, 367, 458, 461, 971];
const INTS = [258, 259, 260, 261];
const BOOLS = [7, 25, 202];

/**
 * @param {Record<number, any>} r raw fields
 * @param {Family} family
 * @returns {StationValues}
 */
export function valuesFromDisplay(r, family) {
  const dp3 = family === 'deltapro3';
  /** @type {StationValues} */
  const v = {
    soc: r[262] ?? r[242],
    soh: r[243],
    batteryPower: r[158],
    inputTotal: inW(r[3]),
    outputTotal: outW(r[4]),
    acIn: inW(r[54]),
    acPlugged: r[202],
    solarIn: dp3 ? sum([inW(r[35]), inW(r[36])]) : inW(r[361]),
    solar2In: inW(r[70]),
    acOut: dp3 ? sum([outW(r[55]), outW(r[56]), outW(r[57])]) : outW(r[368]),
    carOut: outW(r[37]),
    usbOut: sum([9, 10, 11, 12].map((n) => outW(r[n]))),
    acOn: dp3 ? (r[48] === undefined && r[49] === undefined ? undefined : !!(flowOn(r[48]) || flowOn(r[49]))) : flowOn(r[367] ?? r[971]),
    carOn: flowOn(r[33]),
    usbOn: [13, 14, 15, 16].some((n) => r[n] !== undefined) ? [13, 14, 15, 16].some((n) => flowOn(r[n])) : undefined,
    acFrequency: r[211] || undefined,
    cellTempMax: r[259],
    cellTempMin: r[258],
    mosTemp: r[261],
    chargeMinutes: r[269],
    dischargeMinutes: r[268],
    chargeLimit: r[270],
    dischargeLimit: r[271],
    acChargePower: r[209],
    acChargePowerMax: r[458] || undefined,
    errorCode: r[1] || undefined,
  };
  // Field 367 is AC output state for every protobuf family but Delta Pro 3; 971 is the second
  // bank of the Max Plus and Ultra Plus. Keep 367 when both are present.
  if (!dp3 && r[367] !== undefined) v.acOn = flowOn(r[367]);
  return v;
}

// ---------------------------------------------------------------------------------------------
// Binary heartbeats of the River 2 and Delta 2 families (spec 5.5)
// ---------------------------------------------------------------------------------------------

/**
 * Little-endian field reader that returns undefined past the end of a short payload.
 * @param {Uint8Array} p
 */
function reader(p) {
  const view = new DataView(p.buffer, p.byteOffset, p.byteLength);
  /** @param {number} o @param {number} n */
  const fits = (o, n) => o + n <= p.length;
  return {
    /** @param {number} o */ u8: (o) => (fits(o, 1) ? p[o] : undefined),
    /** @param {number} o */ u16: (o) => (fits(o, 2) ? view.getUint16(o, true) : undefined),
    /** @param {number} o */ i16: (o) => (fits(o, 2) ? view.getInt16(o, true) : undefined),
    /** @param {number} o */ u32: (o) => (fits(o, 4) ? view.getUint32(o, true) : undefined),
    /** @param {number} o */ i32: (o) => (fits(o, 4) ? view.getInt32(o, true) : undefined),
    /** @param {number} o */ f32: (o) => (fits(o, 4) ? view.getFloat32(o, true) : undefined),
  };
}

/** @param {number | undefined} v @param {number} d */
const div = (v, d) => (v === undefined ? undefined : v / d);

/**
 * The parts of one River 2 / Delta 2 status, by heartbeat.
 * @typedef {{ ems?: Record<string, number | undefined>, bms?: Record<string, number | undefined>, inv?: Record<string, number | undefined>, pd?: Record<string, number | undefined>, mppt?: Record<string, number | undefined> }} HeartbeatParts
 */

/** DirectEmsDeltaHeartbeatPack. @param {Uint8Array} p */
export function decodeEms(p) {
  const r = reader(p);
  return {
    maxChargeSoc: r.u8(12),
    chgRemainTime: r.u32(17),
    dsgRemainTime: r.u32(21),
    lcdSoc: r.f32(26),
    minDsgSoc: r.u8(43),
  };
}

/** DirectBmsMDeltaHeartbeatPack (main battery, slot 0). @param {Uint8Array} p */
export function decodeBms(p) {
  const r = reader(p);
  return {
    slot: r.u8(0),
    errCode: r.u32(3),
    soc: r.u8(11),
    vol: r.u32(12),
    amp: r.i32(16),
    temp: r.u8(20),
    designCap: r.u32(22),
    remainCap: r.u32(26),
    fullCap: r.u32(30),
    cycles: r.u32(34),
    soh: r.u8(38),
    maxCellVol: r.u16(39),
    minCellVol: r.u16(41),
    maxCellTemp: r.u8(43),
    minCellTemp: r.u8(44),
    maxMosTemp: r.u8(45),
    showSoc: r.f32(53),
  };
}

/** DirectInvDeltaHeartbeatPack. @param {Uint8Array} p */
export function decodeInv(p) {
  const r = reader(p);
  return {
    errCode: r.u32(0),
    inputWatts: r.u16(9),
    outputWatts: r.u16(11),
    outFreq: r.u8(22),
    acEnabled: r.u8(45),
    slowChgWatts: r.u16(57),
  };
}

/**
 * PD heartbeat; the first 89 bytes are common, the tail depends on the family.
 * @param {Uint8Array} p
 * @param {Family} family
 */
export function decodePd(p, family) {
  const r = reader(p);
  /** @type {Record<string, number | undefined>} */
  const out = {
    wattsOut: r.u16(15),
    wattsIn: r.u16(17),
    dcOutState: r.u8(24),
    usbWatts: sum([25, 26, 27, 28, 29, 30].map((o) => r.u8(o))),
    carState: r.u8(33),
    carWatts: r.u8(34),
  };
  if (family === 'delta2') {
    out.acInputWatts = r.u16(112);
    out.acOutputWatts = r.u16(114);
    out.pvInputWatts = r.u16(116);
  } else if (family === 'delta2max') {
    out.pv1Watts = r.u16(120);
    out.pv2Watts = r.u16(123);
  }
  return out;
}

/** Mr330MpptHeart / Mr350MpptHeart. @param {Uint8Array} p */
export function decodeMppt(p) {
  const r = reader(p);
  return {
    inWatts: r.u16(16),
    carOutWatts: r.u16(52),
    carState: r.u8(56),
    acEnabled: r.u8(66),
    chgWatts: r.u16(73),
  };
}

/**
 * Store one heartbeat packet in `parts` (routing of spec 5.5). Returns false for packets that
 * carry no status.
 * @param {HeartbeatParts} parts
 * @param {{ src: number, cmdSet: number, cmdId: number, payload: Uint8Array }} pk
 * @param {Family} family
 */
export function mergeHeartbeat(parts, pk, family) {
  const { src, cmdSet, cmdId, payload } = pk;
  if (cmdSet === 0x20 && cmdId === 0x32) {
    // BMS heartbeat: slot 0 is the main battery, 1 and 2 extra batteries (not shown yet).
    if (payload[0] !== 0) return false;
    parts.bms = decodeBms(payload);
    return true;
  }
  if (cmdId !== 0x02) return false;
  if (src === 0x04) parts.inv = decodeInv(payload);
  else if (cmdSet !== 0x20) return false;
  else if (src === 0x02) parts.pd = decodePd(payload, family);
  else if (src === 0x03) parts.ems = decodeEms(payload);
  else if (src === 0x05) parts.mppt = decodeMppt(payload);
  else return false;
  return true;
}

/**
 * @param {HeartbeatParts} parts
 * @param {Family} family
 * @returns {StationValues}
 */
export function valuesFromHeartbeats({ ems = {}, bms = {}, inv = {}, pd = {}, mppt = {} }, family) {
  const river2 = family === 'river2';
  /** @param {number | undefined} x */
  const on = (x) => (x === undefined ? undefined : x === 1);
  const voltage = div(bms.vol, 1000);
  const current = div(bms.amp, 1000);
  return {
    soc: river2 ? bms.showSoc ?? bms.soc : ems.lcdSoc ?? bms.showSoc ?? bms.soc,
    soh: bms.soh,
    voltage,
    current,
    batteryPower: voltage !== undefined && current !== undefined ? voltage * current : undefined,
    inputTotal: pd.wattsIn,
    outputTotal: pd.wattsOut,
    acIn: family === 'delta2' ? pd.acInputWatts ?? inv.inputWatts : inv.inputWatts,
    solarIn: family === 'delta2' ? pd.pvInputWatts ?? mppt.inWatts : family === 'delta2max' ? pd.pv1Watts ?? mppt.inWatts : mppt.inWatts,
    solar2In: family === 'delta2max' ? pd.pv2Watts : undefined,
    acOut: family === 'delta2' ? inv.outputWatts ?? pd.acOutputWatts : inv.outputWatts,
    carOut: river2 ? mppt.carOutWatts ?? pd.carWatts : pd.carWatts,
    usbOut: pd.usbWatts,
    acOn: on(river2 ? mppt.acEnabled : inv.acEnabled),
    carOn: on(river2 ? mppt.carState : pd.carState),
    usbOn: river2 ? undefined : on(pd.dcOutState),
    acFrequency: inv.outFreq || undefined,
    cellTempMax: bms.maxCellTemp,
    cellTempMin: bms.minCellTemp,
    mosTemp: bms.maxMosTemp,
    cellMax: div(bms.maxCellVol, 1000),
    cellMin: div(bms.minCellVol, 1000),
    cycles: bms.cycles,
    capacityFull: div(bms.fullCap, 1000),
    capacityRemaining: div(bms.remainCap, 1000),
    capacityDesign: div(bms.designCap, 1000),
    chargeMinutes: ems.chgRemainTime,
    dischargeMinutes: ems.dsgRemainTime,
    chargeLimit: ems.maxChargeSoc,
    dischargeLimit: ems.minDsgSoc,
    acChargePower: family === 'delta2max' ? inv.slowChgWatts : mppt.chgWatts,
    errorCode: inv.errCode || bms.errCode || undefined,
  };
}

// ---------------------------------------------------------------------------------------------
// Snapshot
// ---------------------------------------------------------------------------------------------

/** Remaining time estimates above this mean "not running down" (minutes). */
const MAX_MINUTES = 100 * 60;

const AC_INPUT = msg('AC input');
const SOLAR_INPUT = msg('Solar / DC input');
const SOLAR2_INPUT = msg('Second solar / DC input');
const AC_OUTPUT = msg('AC output');
const CAR_OUTPUT = msg('12 V output');
const USB_OUTPUT = msg('USB output');

/** @param {number | undefined} v @param {number} lo @param {number} hi */
const within = (v, lo, hi) => (v !== undefined && Number.isFinite(v) && v >= lo && v <= hi ? v : undefined);

/** @param {number | undefined} v */
const round1 = (v) => (v === undefined ? undefined : Math.round(v * 10) / 10);

/**
 * @param {StationValues} v
 * @param {{ usbSwitch?: boolean }} [opts]
 * @returns {Omit<BmsSnapshot, 'timestamp'>}
 */
export function stationSnapshot(v, { usbSwitch = false } = {}) {
  /** @param {PowerPort} p */
  const clean = (p) => /** @type {PowerPort} */ (Object.fromEntries(Object.entries(p).filter(([, x]) => x !== undefined)));
  /** @type {PowerPort[]} */
  const ports = [
    clean({ id: 'ac_in', label: AC_INPUT, direction: 'in', power: round1(v.acIn) }),
    clean({ id: 'solar_in', label: SOLAR_INPUT, direction: 'in', power: round1(v.solarIn) }),
  ];
  if (v.solar2In !== undefined) ports.push(clean({ id: 'solar2_in', label: SOLAR2_INPUT, direction: 'in', power: round1(v.solar2In) }));
  ports.push(
    clean({ id: 'ac_out', label: AC_OUTPUT, direction: 'out', power: round1(v.acOut), on: v.acOn }),
    clean({ id: 'car_out', label: CAR_OUTPUT, direction: 'out', power: round1(v.carOut), on: v.carOn }),
    clean({ id: 'usb_out', label: USB_OUTPUT, direction: 'out', power: round1(v.usbOut), on: v.usbOn }),
  );
  /** @type {Omit<BmsSnapshot, 'timestamp'>} */
  const snap = { ports, alarms: [] };
  const soc = within(v.soc, 0, 100);
  if (soc !== undefined) snap.soc = Math.round(soc * 10) / 10;
  const soh = within(v.soh, 0, 100);
  if (soh !== undefined) snap.soh = Math.round(soh);
  const voltage = within(v.voltage, 5, 100);
  if (voltage !== undefined) snap.voltage = Math.round(voltage * 100) / 100;
  if (voltage !== undefined && v.current !== undefined && Math.abs(v.current) < 500) snap.current = Math.round(v.current * 100) / 100;
  if (v.batteryPower !== undefined && Number.isFinite(v.batteryPower)) snap.power = Math.round(v.batteryPower * 10) / 10;
  if (v.cycles !== undefined && v.cycles < 100000) snap.cycles = v.cycles;
  const full = within(v.capacityFull, 0.1, 2000);
  if (full !== undefined) snap.capacityFull = full;
  const remaining = within(v.capacityRemaining, 0, 2000);
  if (remaining !== undefined) snap.capacityRemaining = remaining;
  const design = within(v.capacityDesign, 0.1, 2000);
  if (design !== undefined) snap.capacityNominal = design;
  /** @type {import('@ubms/bms-core').TemperatureReading[]} */
  const temps = [];
  const tMax = within(v.cellTempMax, -40, 120);
  if (tMax !== undefined) temps.push({ id: 'cell_max', label: msg('Cells, highest'), value: tMax, kind: 'cell' });
  const tMin = within(v.cellTempMin, -40, 120);
  if (tMin !== undefined && tMin !== tMax) temps.push({ id: 'cell_min', label: msg('Cells, lowest'), value: tMin, kind: 'cell' });
  const tMos = within(v.mosTemp, -40, 150);
  if (tMos !== undefined) temps.push({ id: 'mos', label: msg('MOSFET'), value: tMos, kind: 'mos' });
  if (temps.length) snap.temperatures = temps;
  /** @type {Record<string, boolean>} */
  const switches = {};
  if (v.acOn !== undefined) switches.acOutput = v.acOn;
  if (v.carOn !== undefined) switches.carOutput = v.carOn;
  if (usbSwitch && v.usbOn !== undefined) switches.usbOutput = v.usbOn;
  if (Object.keys(switches).length) snap.switches = switches;
  /** @type {Record<string, ExtraValue>} */
  const extra = {};
  const hz = within(v.acFrequency, 45, 65);
  if (hz !== undefined) extra.acFrequency = { label: msg('AC output frequency'), value: hz, unit: 'Hz', decimals: 0 };
  const cMax = within(v.cellMax, 2, 4.5);
  if (cMax !== undefined) extra.cellMax = { label: msg('Highest cell voltage'), value: cMax, unit: 'V', decimals: 3 };
  const cMin = within(v.cellMin, 2, 4.5);
  if (cMin !== undefined) extra.cellMin = { label: msg('Lowest cell voltage'), value: cMin, unit: 'V', decimals: 3 };
  if (v.acPlugged !== undefined) extra.acPlugged = { label: msg('AC charger connected'), value: v.acPlugged };
  if (v.errorCode) {
    extra.errorCode = { label: msg('Error code'), value: v.errorCode, decimals: 0 };
    snap.alarms?.push({ id: 'ecoflow.error', label: msg('The power station reports an error code'), severity: 'warning', source: `error ${v.errorCode}` });
  }
  if (Object.keys(extra).length) snap.extra = extra;
  const net = v.batteryPower;
  const toFull = within(v.chargeMinutes, 1, MAX_MINUTES);
  const toEmpty = within(v.dischargeMinutes, 1, MAX_MINUTES);
  if (net !== undefined && net > 5 && toFull !== undefined) snap.timeToFull = toFull / 60;
  if (net !== undefined && net < -5 && toEmpty !== undefined) snap.timeToEmpty = toEmpty / 60;
  return snap;
}
