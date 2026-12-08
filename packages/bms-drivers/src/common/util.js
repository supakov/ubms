import { SEVERITY_ORDER, alarm } from '@ubms/bms-core';
import { sleep } from '@ubms/transport';

/**
 * Small helpers shared by the driver families. Families never import each other; what two of
 * them need lives here or in the other modules of `common/`.
 *
 * @typedef {{ bit: number, id: string, severity?: 'info'|'warning'|'protection'|'fault', label?: string }} AlarmBit
 * @typedef {import('@ubms/bms-core/model').AlarmState} AlarmState
 */

/**
 * Convert a bit mask into alarm states using a table of bit definitions.
 * @param {number} mask
 * @param {AlarmBit[]} table
 * @param {string} sourcePrefix put before the bit number: 'alarm bit' produces source 'alarm bit 3'
 * @returns {import('@ubms/bms-core/model').AlarmState[]}
 */
export function alarmsFromBits(mask, table, sourcePrefix) {
  const out = [];
  for (const def of table) {
    if (((mask >>> def.bit) & 1) === 1) {
      out.push(alarm(def.id, { severity: def.severity, label: def.label, source: `${sourcePrefix} ${def.bit}` }));
    }
  }
  return out;
}

/**
 * Plain bit list of a mask (for logs and extra values).
 * @param {number} mask
 * @param {number} width
 */
export function setBits(mask, width = 32) {
  const out = [];
  for (let b = 0; b < width; b++) if (((mask >>> b) & 1) === 1) out.push(b);
  return out;
}

/**
 * Round a number to a given count of decimals.
 * @param {number} v
 * @param {number} d
 */
export const r = (v, d) => {
  const f = 10 ** d;
  return Math.round(v * f) / f;
};

/**
 * Format a date as YYYY-MM-DD.
 * @param {number} y @param {number} m @param {number} d
 */
export function ymd(y, m, d) {
  return `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

const BASE64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

/**
 * Decode standard base64 (padding optional) without browser APIs.
 * @param {string} text
 * @returns {Uint8Array}
 */
export function fromBase64(text) {
  const clean = text.replace(/=+$/, '');
  const out = new Uint8Array(Math.floor((clean.length * 3) / 4));
  let value = 0;
  let bits = 0;
  let o = 0;
  for (const ch of clean) {
    const v = BASE64.indexOf(ch);
    if (v < 0) throw new Error(`Invalid base64 character "${ch}"`);
    value = (value << 6) | v;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out[o++] = (value >> bits) & 0xff;
      value &= (1 << bits) - 1;
    }
  }
  return out;
}

/**
 * Periodic timer helper for simulators (setInterval that can be stopped and is unref'd in Node).
 * @param {() => void} fn
 * @param {number} ms
 */
export function every(fn, ms) {
  const id = setInterval(fn, ms);
  /** @type {any} */ (id).unref?.();
  return () => clearInterval(id);
}

// ---------------------------------------------------------------------------------------------
// Numbers and texts
// ---------------------------------------------------------------------------------------------

/** @param {number} v @param {number} lo @param {number} hi */
export const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

/**
 * The value when it is a finite number in lo..hi, else undefined.
 * @param {number | undefined} v @param {number} lo @param {number} hi
 */
export const within = (v, lo, hi) => (v !== undefined && Number.isFinite(v) && v >= lo && v <= hi ? v : undefined);

/** One decimal; undefined stays undefined. @param {number | undefined} v */
export const round1 = (v) => (v === undefined ? undefined : Math.round(v * 10) / 10);

/** Avoid -0 in results. @param {number} v */
export const z = (v) => (v === 0 ? 0 : v);

/** A byte as `0xAB`. @param {number} v */
export const h2 = (v) => `0x${v.toString(16).toUpperCase().padStart(2, '0')}`;

/** A word as `0xABCD`. @param {number} v */
export const h4 = (v) => `0x${v.toString(16).toUpperCase().padStart(4, '0')}`;

/**
 * Offset of degrees C in the 0.1 K temperature encoding of JBD (docs/protocols/jbd.md 0, 7.6,
 * 9.7), KS (docs/protocols/ks.md 3.3, 3.6) and Seplos ([V2PDF] table 9, [BLEPDF] table 5 of
 * docs/protocols/seplos.md).
 */
const KELVIN_OFFSET = 2731;

/** 0.1 K (a whole number) to degrees C. @param {number} raw */
export const tempFromRaw = (raw) => Math.round(raw - KELVIN_OFFSET) / 10;

/** Degrees C to 0.1 K. @param {number} c */
export const tempToRaw = (c) => Math.round(c * 10) + KELVIN_OFFSET;

/**
 * Drop undefined properties (in place).
 * @template {Record<string, any>} T
 * @param {T} o
 * @returns {T}
 */
export function compact(o) {
  for (const k of Object.keys(o)) if (o[k] === undefined) delete o[k];
  return o;
}

/**
 * ASCII text of a NUL padded field. Stops at NUL or 0xFF (unconfigured), drops other control
 * characters and trims.
 * @param {ArrayLike<number>} bytes
 * @param {number} [offset]
 * @param {number} [length]
 */
export function asciiField(bytes, offset = 0, length = bytes.length - offset) {
  let s = '';
  for (let i = offset; i < offset + length && i < bytes.length; i++) {
    const b = bytes[i];
    if (b === 0x00 || b === 0xff) break;
    if (b >= 0x20 && b < 0x7f) s += String.fromCharCode(b);
  }
  return s.trim();
}

/**
 * Keep one alarm per id, the most severe one (a protection bit and its pre-warning bit often
 * fire together). Each id keeps the place of its first alarm.
 * @param {AlarmState[]} alarms
 * @returns {AlarmState[]}
 */
export function mostSevere(alarms) {
  /** @type {Map<string, AlarmState>} */
  const best = new Map();
  const rank = (/** @type {AlarmState} */ a) => /** @type {Record<string, number>} */ (SEVERITY_ORDER)[a.severity ?? 'warning'] ?? 9;
  for (const a of alarms) {
    const prev = best.get(a.id);
    if (!prev || rank(a) < rank(prev)) best.set(a.id, a);
  }
  return [...best.values()];
}

// ---------------------------------------------------------------------------------------------
// Links, errors and requests
// ---------------------------------------------------------------------------------------------

/** Whether the link is a serial port (Web Serial or the desktop app). @param {import('@ubms/transport').Link} link */
export const isSerialLink = (link) => /serial/.test(link?.kind ?? '');

/**
 * Bus address from the connection options (an integer in min..max), or undefined when none or
 * another value was given.
 * @param {Record<string, any> | undefined} options
 * @param {number} min
 * @param {number} max
 */
export function addressOption(options, min, max) {
  const a = Number(options?.address);
  return Number.isInteger(a) && a >= min && a <= max ? a : undefined;
}

/** @param {unknown} err */
export const errorText = (err) => (err instanceof Error ? err.message : String(err));

/**
 * Error with a `code` that callers test, for example 'IMPLAUSIBLE', and further properties.
 * @param {string} text
 * @param {string} code
 * @param {Record<string, any>} [more]
 * @returns {Error & Record<string, any>}
 */
export const codedError = (text, code, more) => Object.assign(new Error(text), { code, ...more });

/** Whether a request failed because the device did not answer in time. @param {unknown} err */
export const isTimeout = (err) => /** @type {any} */ (err)?.code === 'TIMEOUT';

/**
 * The error to throw for a failed request: a timeout becomes `new Error(text)` with the family's
 * "no answer" text; any other error stays as it is.
 * @param {unknown} err
 * @param {string} text
 */
export const asNoAnswer = (err, text) => (isTimeout(err) ? new Error(text) : err);

/**
 * Await a request; a timeout is thrown as `new Error(text)` (see asNoAnswer).
 * @template T
 * @param {Promise<T>} request
 * @param {string} text
 * @returns {Promise<T>}
 */
export async function orNoAnswer(request, text) {
  try {
    return await request;
  } catch (err) {
    throw asNoAnswer(err, text);
  }
}

/** Sleep until a point in time (no-op when it has passed). @param {number} at epoch ms */
export const waitUntil = (at) => {
  const ms = at - Date.now();
  return ms > 0 ? sleep(ms) : Promise.resolve();
};

/**
 * Channel options that name an outgoing frame in the protocol log.
 * @param {{ name: string, decode?: () => any } | null | undefined} d description of the frame
 */
export const logNames = (d) => ({ name: d?.name, decode: d?.decode });

/**
 * Request of a serial driver: it starts at least `gapMs` after the end of the previous request
 * of the driver, whose end `lastIoAt` notes. Only call inside `channel.exclusive`.
 * @template T
 * @param {{ lastIoAt: number }} driver
 * @param {number} gapMs
 * @param {() => Promise<T>} request
 * @returns {Promise<T>}
 */
export async function paced(driver, gapMs, request) {
  await waitUntil(driver.lastIoAt + gapMs);
  try {
    return await request();
  } finally {
    driver.lastIoAt = Date.now();
  }
}

/**
 * Read a written value back until it shows, for devices that confirm a write with nothing or
 * with an echo they also send when they ignore the value. Sleeps `settleMs` before the first
 * read and `pauseMs` before each further one. A read that fails with `retry(err)` true uses up a
 * try; any other error is thrown.
 * @template T
 * @param {Object} o
 * @param {number} o.tries
 * @param {number} o.settleMs
 * @param {number} [o.pauseMs] default settleMs
 * @param {() => Promise<T>} o.read
 * @param {T} o.expected compared with ===
 * @param {(err: unknown) => boolean} [o.retry] default isTimeout
 * @returns {Promise<{ ok: boolean, now: T | undefined }>} `now` is the last value read
 */
export async function confirmWrite({ tries, settleMs, pauseMs = settleMs, read, expected, retry = isTimeout }) {
  /** @type {T | undefined} */
  let now;
  for (let i = 0; i < tries; i++) {
    await sleep(i === 0 ? settleMs : pauseMs);
    try {
      now = await read();
    } catch (err) {
      if (!retry(err)) throw err;
      continue;
    }
    if (now === expected) return { ok: true, now };
  }
  return { ok: false, now };
}
