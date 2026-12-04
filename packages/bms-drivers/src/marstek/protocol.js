import { FrameAssembler } from '@ubms/transport';

/**
 * Marstek Venus home batteries over Bluetooth LE (docs/protocols/marstek.md, "spec" below).
 *
 * One frame type (spec 3): `73 LEN 23 CMD payload XOR`, where LEN counts the whole frame and XOR
 * covers every byte before it. Responses carry the command id of the request. Newer firmware may
 * send a "transition" frame with a two byte big-endian length (`73 LEN_HI LEN_LO 23 CMD ...`).
 */

export const MAGIC = 0x73;
export const MARKER = 0x23;
export const MAX_FRAME = 4096;

/**
 * Command ids (spec 4, 8). Only these are ever sent: 0x06 is a factory reset in one source and an
 * input setting in another, 0x53 switches Bluetooth off, so the driver whitelists its commands.
 */
export const CMD = Object.freeze({
  RUNTIME: 0x03,
  DEVICE_INFO: 0x04,
  WORK_MODE: 0x09,
  BACKUP: 0x0f,
  BMS: 0x14,
  CHARGE_LIMIT: 0x16,
  DISCHARGE_LIMIT: 0x17,
  DEPTH_OF_DISCHARGE: 0x54,
  LED: 0x59,
});

/** @param {ArrayLike<number>} bytes @param {number} [end] */
export function xor(bytes, end = bytes.length) {
  let x = 0;
  for (let i = 0; i < end; i++) x ^= bytes[i];
  return x;
}

/**
 * A normal frame (spec 3).
 * @param {number} cmd
 * @param {ArrayLike<number>} [payload]
 */
export function encodeFrame(cmd, payload = []) {
  const out = new Uint8Array(payload.length + 5);
  out[0] = MAGIC;
  out[1] = out.length;
  out[2] = MARKER;
  out[3] = cmd;
  out.set(Array.from(payload), 4);
  out[out.length - 1] = xor(out, out.length - 1);
  return out;
}

/** @param {number} v */
const u16le = (v) => [v & 0xff, (v >> 8) & 0xff];

/** Requests and commands (spec 4, 8). */
export const encodeRuntimeRequest = () => encodeFrame(CMD.RUNTIME);
export const encodeInfoRequest = () => encodeFrame(CMD.DEVICE_INFO);
export const encodeBmsRequest = () => encodeFrame(CMD.BMS);
/** @param {number} mode */
export const encodeWorkMode = (mode) => encodeFrame(CMD.WORK_MODE, [mode & 0xff]);
/** @param {boolean} on */
export const encodeBackup = (on) => encodeFrame(CMD.BACKUP, [on ? 1 : 0]);
/** @param {number} watts */
export const encodeChargeLimit = (watts) => encodeFrame(CMD.CHARGE_LIMIT, u16le(watts));
/** @param {number} watts */
export const encodeDischargeLimit = (watts) => encodeFrame(CMD.DISCHARGE_LIMIT, u16le(watts));
/** @param {number} percent */
export const encodeDepthOfDischarge = (percent) => encodeFrame(CMD.DEPTH_OF_DISCHARGE, [percent & 0xff]);
/** @param {boolean} on */
export const encodeLed = (on) => encodeFrame(CMD.LED, [on ? 1 : 0]);

/**
 * Length of the frame at the start of `buf` (spec 3): 0 while the header is incomplete, -1 for
 * a header that is not a frame.
 * @param {Uint8Array} buf
 */
export function frameLength(buf) {
  if (buf.length < 3) return 0;
  if (buf[0] !== MAGIC) return -1;
  if (buf[2] === MARKER && buf[1] >= 5) return buf[1];
  if (buf.length < 4) return 0;
  if (buf[3] === MARKER) {
    const n = (buf[1] << 8) | buf[2];
    return n >= 6 && n <= MAX_FRAME ? n : -1;
  }
  return -1;
}

/** @param {Uint8Array} f */
export const frameOk = (f) => f.length >= 5 && f[0] === MAGIC && xor(f, f.length - 1) === f[f.length - 1];

/**
 * Command id and payload of a frame, for both header forms.
 * @param {Uint8Array} f
 * @returns {{ cmd: number, payload: Uint8Array } | null}
 */
export function parseFrame(f) {
  if (!frameOk(f)) return null;
  if (f[2] === MARKER && f[1] === f.length) return { cmd: f[3], payload: f.subarray(4, f.length - 1) };
  if (f.length >= 6 && f[3] === MARKER) return { cmd: f[4], payload: f.subarray(5, f.length - 1) };
  return null;
}

/**
 * @param {{ onFrame: (frame: Uint8Array) => void, onDiscard?: (bytes: Uint8Array, reason: string) => void }} handlers
 */
export function createAssembler({ onFrame, onDiscard }) {
  return new FrameAssembler({ sync: [[MAGIC]], length: frameLength, validate: frameOk, maxLength: MAX_FRAME, staleMs: 1500, onFrame, onDiscard });
}

/** @type {Record<number, string>} */
const NAMES = {
  [CMD.RUNTIME]: 'Runtime info',
  [CMD.DEVICE_INFO]: 'Device info',
  [CMD.WORK_MODE]: 'Work mode',
  [CMD.BACKUP]: 'Backup output',
  [CMD.BMS]: 'BMS data',
  [CMD.CHARGE_LIMIT]: 'Charge power limit',
  [CMD.DISCHARGE_LIMIT]: 'Discharge power limit',
  [CMD.DEPTH_OF_DISCHARGE]: 'Depth of discharge',
  [CMD.LED]: 'LED',
};

/**
 * Protocol log description.
 * @param {Uint8Array} f
 */
export function describe(f) {
  const p = parseFrame(f);
  if (!p) return { name: 'Marstek frame (bad checksum)' };
  return { name: `${NAMES[p.cmd] ?? `Command 0x${p.cmd.toString(16).padStart(2, '0')}`} (${p.payload.length} bytes)` };
}

// ---------------------------------------------------------------------------------------------
// Payloads
// ---------------------------------------------------------------------------------------------

/**
 * Little-endian reader that returns undefined past the end of a short payload.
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
  };
}

/** @param {number | undefined} v @param {number} d */
const div = (v, d) => (v === undefined ? undefined : v / d);

/** @param {number | undefined} v @param {number} k */
const mul = (v, k) => (v === undefined ? undefined : v * k);

/**
 * Layout family of a runtime payload by its length (spec 5).
 * @param {number} length
 * @returns {'e12' | 'e3' | 'ad' | 'unknown'}
 */
export function runtimeLayout(length) {
  if (length >= 153) return 'ad';
  if (length >= 125) return 'e3';
  if (length >= 80) return 'e12';
  return 'unknown';
}

/**
 * Runtime info, the answer to 0x03 (spec 5). Powers in W, energies in Wh.
 * @param {Uint8Array} p
 */
export function decodeRuntime(p) {
  const r = reader(p);
  const layout = runtimeLayout(p.length);
  /** @type {Record<string, any>} */
  const v = {
    layout,
    backupPower: r.i16(0),
    acPower: r.i16(2),
    inverterState: r.u8(4),
    ctConnected: r.u8(7) === undefined ? undefined : r.u8(7) === 1,
    remainingWh: mul(r.i16(9), 10),
    soc: r.u8(11),
    chargedTodayWh: mul(r.u32(14), 10),
    dischargedTodayWh: mul(r.u32(22), 10),
    workMode: r.u8(38),
    chargedTotalWh: mul(r.u32(41), 10),
    dischargedTotalWh: mul(r.u32(45), 10),
    backupOn: r.u8(49) === undefined ? undefined : r.u8(49) === 1,
    chargeLimit: r.u16(72),
    dischargeLimit: r.u16(74),
    commFirmware: p.length >= 93 ? String.fromCharCode(...p.subarray(81, 93)).replace(/[^\x20-\x7e]/g, '').trim() || undefined : undefined,
  };
  if (layout === 'e12' && p.length >= 111) v.depthOfDischarge = r.u8(110);
  if (layout === 'e3') {
    v.batteryPower = r.i16(112);
    v.gridPower = r.i16(116);
    v.depthOfDischarge = r.u8(121);
    v.ledOn = r.u8(124) === undefined ? undefined : r.u8(124) === 1;
  }
  if (layout === 'ad') {
    v.mppt = [107, 110, 113, 116].map((o, i) => ({ power: div(r.u16(o), 10), on: r.u8(o + 2) === 1, index: i + 1 }));
    v.batteryPower = r.i16(140);
    v.gridPower = r.i16(144);
    v.depthOfDischarge = r.u8(149);
    v.ledOn = r.u8(152) === undefined ? undefined : r.u8(152) === 1;
  }
  return v;
}

/**
 * Temperature sensors after the battery temperature: some firmware reports them in 0.1 °C (spec
 * 7, unverified). The group is scaled as a whole when one of them only makes sense in 0.1 °C.
 * @param {(number | undefined)[]} raw
 */
function sensorGroup(raw) {
  const tenths = raw.some((t) => t !== undefined && t > 100);
  return raw.map((t) => (t === undefined ? undefined : tenths ? t / 10 : t));
}

/**
 * BMS data, the answer to 0x14 (spec 7).
 * @param {Uint8Array} p
 */
export function decodeBms(p) {
  const r = reader(p);
  const temperatureRaw = r.u16(18);
  const [mos, ...sensors] = sensorGroup([r.u16(38), r.u16(40), r.u16(42), r.u16(44), r.u16(46)]);
  /** @type {number[]} */
  const cells = [];
  for (let i = 0; i < 16; i++) {
    const mv = r.u16(48 + 2 * i);
    if (mv === undefined) break;
    if (mv > 0 && mv < 5000) cells.push(mv / 1000);
  }
  const soh = r.u16(10);
  return {
    bmsVersion: r.u16(0),
    chargeVoltageLimit: div(r.u16(2), 10),
    chargeCurrentLimit: div(r.u16(4), 10),
    dischargeCurrentLimit: div(r.i16(6), 10),
    soc: r.u16(8),
    // Venus E 3.0 reports 0 when it has no value (spec 7).
    soh: soh !== undefined && soh >= 1 && soh <= 100 ? soh : undefined,
    designWh: r.u16(12),
    voltage: div(r.u16(14), 100),
    current: div(r.i16(16), 10),
    temperature: temperatureRaw === undefined ? undefined : temperatureRaw > 100 ? temperatureRaw / 10 : temperatureRaw,
    errorCode: r.u16(26),
    warningCode: r.u32(28),
    mosTemperature: mos,
    sensors,
    cells,
  };
}

/**
 * Device info, the answer to 0x04 (spec 6): `key=value` pairs separated by commas.
 * @param {Uint8Array} p
 * @returns {Record<string, string>}
 */
export function decodeDeviceInfo(p) {
  const text = String.fromCharCode(...p).replace(/[^\x20-\x7e]/g, '');
  /** @type {Record<string, string>} */
  const out = {};
  for (const part of text.split(',')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}
