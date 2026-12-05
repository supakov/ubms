import { FrameAssembler, crc16Modbus } from '@ubms/transport';

/**
 * BLUETTI power stations over Bluetooth LE: Modbus RTU frames through service FF00
 * (docs/protocols/bluetti.md, "spec" below).
 *
 * Requests and responses are plain Modbus RTU with slave address 1: read holding registers 0x03,
 * write single register 0x06, CRC-16/MODBUS appended low byte first (spec 2.1, 2.2). Register
 * values are big endian; values that span several registers (versions, serial numbers) put the
 * low word first (spec 2.3).
 *
 * Units with the newer IoT module wrap these frames in an encrypted layer (spec 4): they send the
 * challenge `2A 2A 01 04 r0 r1 r2 r3 S S` right after the notifications are enabled (spec 3.4).
 * This module knows the plaintext key exchange frames; the envelopes and the handshake are in
 * encryption.js.
 */

export const ADDRESS = 0x01;

export const FN = Object.freeze({ READ: 0x03, WRITE: 0x06, WRITE_MULTI: 0x10 });

/** Magic of the key exchange frames of the encrypted layer (spec 4.3). */
export const KEX_MAGIC = 0x2a;
/** Key exchange message types (spec 4.3). */
export const KEX = Object.freeze({
  CHALLENGE: 0x01,
  CHALLENGE_RESPONSE: 0x02,
  CHALLENGE_ACCEPTED: 0x03,
  DEVICE_KEY: 0x04,
  HOST_KEY: 0x05,
  KEY_ACCEPTED: 0x06,
});

/** Names of the key exchange frames in the protocol log. @type {Record<number, string>} */
const KEX_NAMES = {
  [KEX.CHALLENGE]: 'Encryption challenge',
  [KEX.CHALLENGE_RESPONSE]: 'Challenge response',
  [KEX.CHALLENGE_ACCEPTED]: 'Challenge accepted',
  [KEX.DEVICE_KEY]: 'Device public key',
  [KEX.HOST_KEY]: 'Host public key',
  [KEX.KEY_ACCEPTED]: 'Public key accepted',
};

/** Longest response accepted: 125 registers (Modbus limit). */
const MAX_FRAME = 5 + 2 * 125;

/** @param {number[]} bytes */
export function withCrc(bytes) {
  const crc = crc16Modbus(bytes);
  return Uint8Array.from([...bytes, crc & 0xff, crc >> 8]);
}

/** @param {Uint8Array} f */
export function crcOk(f) {
  if (f.length < 4) return false;
  const crc = crc16Modbus(f, 0, f.length - 2);
  return f[f.length - 2] === (crc & 0xff) && f[f.length - 1] === crc >> 8;
}

/** @param {Uint8Array} f @param {number} o */
export const u16 = (f, o) => ((f[o] << 8) | f[o + 1]) >>> 0;

/**
 * Read holding registers (spec 2.1).
 * @param {number} start
 * @param {number} count
 */
export const encodeRead = (start, count) => withCrc([ADDRESS, FN.READ, start >> 8, start & 0xff, count >> 8, count & 0xff]);

/**
 * Write one register (spec 2.1); the answer is an echo of the request.
 * @param {number} register
 * @param {number} value
 */
export const encodeWrite = (register, value) => withCrc([ADDRESS, FN.WRITE, register >> 8, register & 0xff, (value >> 8) & 0xff, value & 0xff]);

/**
 * Read response (device side: simulator and tests).
 * @param {ArrayLike<number>} registers
 */
export function encodeReadResponse(registers) {
  const bytes = [ADDRESS, FN.READ, (2 * registers.length) & 0xff];
  for (let i = 0; i < registers.length; i++) bytes.push((registers[i] >> 8) & 0xff, registers[i] & 0xff);
  return withCrc(bytes);
}

/**
 * Exception response (device side), for example code 2 for an unknown register (spec 2.1).
 * @param {number} fn
 * @param {number} code
 */
export const encodeException = (fn, code) => withCrc([ADDRESS, fn | 0x80, code]);

/**
 * Checksum of a key exchange frame: 16 bit sum of the type, length and data bytes, big endian
 * (spec 4.3, checked against a real capture in spec 6.8).
 * @param {ArrayLike<number>} body type, length, data
 */
export function kexSum(body) {
  let s = 0;
  for (let i = 0; i < body.length; i++) s += body[i];
  return s & 0xffff;
}

/**
 * A key exchange frame `2A 2A T L data S S` (device side: simulator and tests).
 * @param {number} type
 * @param {number[]} data
 */
export function encodeKex(type, data) {
  const body = [type, data.length, ...data];
  const s = kexSum(body);
  return Uint8Array.from([KEX_MAGIC, KEX_MAGIC, ...body, s >> 8, s & 0xff]);
}

/** @param {Uint8Array} f */
export const isKex = (f) => f.length >= 6 && f[0] === KEX_MAGIC && f[1] === KEX_MAGIC;
/** The challenge of an encrypting unit (spec 3.4, 4.5 step 1). @param {Uint8Array} f */
export const isChallenge = (f) => isKex(f) && f[2] === KEX.CHALLENGE && f[3] === 4;
/** @param {Uint8Array} f */
export const isException = (f) => f.length === 5 && f[0] === ADDRESS && (f[1] & 0x80) !== 0;

/**
 * Length of the frame at the start of `buf` (host side, spec 2.4, 4.3): 0 while the header is
 * incomplete, -1 for an unknown header.
 * @param {Uint8Array} buf
 */
export function responseLength(buf) {
  if (buf.length < 2) return 0;
  if (buf[0] === KEX_MAGIC) {
    if (buf[1] !== KEX_MAGIC) return -1;
    return buf.length < 4 ? 0 : buf[3] + 6;
  }
  if (buf[0] !== ADDRESS) return -1;
  const fn = buf[1];
  if (fn & 0x80) return 5;
  if (fn === FN.READ) {
    if (buf.length < 3) return 0;
    return buf[2] === 0 || buf[2] % 2 ? -1 : 5 + buf[2];
  }
  if (fn === FN.WRITE || fn === FN.WRITE_MULTI) return 8;
  return -1;
}

/**
 * A key exchange frame with the length of its length byte and a matching checksum (spec 4.3).
 * @param {Uint8Array} f
 */
export function kexValid(f) {
  if (!isKex(f) || f.length !== f[3] + 6) return false;
  const s = kexSum(f.subarray(2, f.length - 2));
  return f[f.length - 2] === s >> 8 && f[f.length - 1] === (s & 0xff);
}

/** @param {Uint8Array} f */
const validResponse = (f) => (isKex(f) ? kexValid(f) : crcOk(f));

/**
 * A complete Modbus response with a valid CRC (the plaintext of a data phase envelope, spec 4.6).
 * @param {Uint8Array} f
 */
export const modbusResponseValid = (f) => f.length >= 5 && f[0] === ADDRESS && responseLength(f) === f.length && crcOk(f);

/**
 * Host side assembler: Modbus responses and the plaintext key exchange frames. Responses can be
 * split over several notifications (spec 1.3), so frames are cut by length; a bad CRC drops one
 * byte, and AT text of a bad link (spec 1.6) is skipped as noise.
 * @param {{ onFrame: (frame: Uint8Array) => void, onDiscard?: (bytes: Uint8Array, reason: string) => void }} handlers
 */
export function createAssembler({ onFrame, onDiscard }) {
  return new FrameAssembler({
    sync: [
      [ADDRESS, FN.READ],
      [ADDRESS, FN.WRITE],
      [ADDRESS, FN.WRITE_MULTI],
      [ADDRESS, FN.READ | 0x80],
      [ADDRESS, FN.WRITE | 0x80],
      [ADDRESS, FN.WRITE_MULTI | 0x80],
      [KEX_MAGIC, KEX_MAGIC],
    ],
    length: responseLength,
    validate: validResponse,
    maxLength: MAX_FRAME,
    staleMs: 1500,
    onFrame,
    onDiscard,
  });
}

/**
 * Device side assembler (simulator): 8 byte read and write requests.
 * @param {{ onFrame: (frame: Uint8Array) => void, onDiscard?: (bytes: Uint8Array, reason: string) => void }} handlers
 */
export function createRequestAssembler({ onFrame, onDiscard }) {
  return new FrameAssembler({
    sync: [
      [ADDRESS, FN.READ],
      [ADDRESS, FN.WRITE],
    ],
    length: (buf) => (buf.length < 2 ? 0 : 8),
    validate: crcOk,
    maxLength: 8,
    staleMs: 1500,
    onFrame,
    onDiscard,
  });
}

/**
 * Register values of a read response.
 * @param {Uint8Array} f
 * @returns {number[]}
 */
export function registersOf(f) {
  const out = [];
  for (let i = 0; i < f[2]; i += 2) out.push(u16(f, 3 + i));
  return out;
}

// ---------------------------------------------------------------------------------------------
// Field decoders (spec 2.3)
// ---------------------------------------------------------------------------------------------

/**
 * ASCII text, two characters per register in natural order (V1 device type), NUL and spaces
 * trimmed. Bytes outside printable ASCII make the text invalid (null).
 * @param {number[]} regs
 * @param {{ swapped?: boolean }} [opts] swapped: the two bytes of every register are swapped (V2)
 * @returns {string | null}
 */
export function decodeText(regs, { swapped = false } = {}) {
  const bytes = regs.flatMap((r) => (swapped ? [r & 0xff, r >> 8] : [r >> 8, r & 0xff]));
  const end = bytes.indexOf(0);
  const used = end < 0 ? bytes : bytes.slice(0, end);
  if (used.some((b) => b < 0x20 || b > 0x7e)) return null;
  return String.fromCharCode(...used).trim();
}

/**
 * Version from two registers, low word first, in hundredths: `91 96 00 01` is 1028.06 (spec 6.5).
 * @param {number[]} regs
 * @returns {string}
 */
export function decodeVersion(regs) {
  const v = regs[0] + regs[1] * 0x10000;
  return (v / 100).toFixed(2);
}

/**
 * Serial number from four registers, low word first (spec 2.3, 6.5), as decimal digits.
 * @param {number[]} regs
 * @returns {string}
 */
export function decodeSerial(regs) {
  let v = 0n;
  for (let i = regs.length - 1; i >= 0; i--) v = (v << 16n) | BigInt(regs[i] & 0xffff);
  return v.toString();
}

/**
 * Registers of a serial number (device side, inverse of decodeSerial).
 * @param {string} digits
 */
export function encodeSerial(digits) {
  let v = BigInt(digits);
  const out = [];
  for (let i = 0; i < 4; i++) {
    out.push(Number(v & 0xffffn));
    v >>= 16n;
  }
  return out;
}

/**
 * Registers of a text (device side, inverse of decodeText), padded with NUL.
 * @param {string} text
 * @param {number} count registers
 * @param {{ swapped?: boolean }} [opts]
 */
export function encodeText(text, count, { swapped = false } = {}) {
  const bytes = Array.from({ length: count * 2 }, (_, i) => (i < text.length ? text.charCodeAt(i) & 0x7f : 0));
  const out = [];
  for (let i = 0; i < bytes.length; i += 2) out.push(swapped ? (bytes[i + 1] << 8) | bytes[i] : (bytes[i] << 8) | bytes[i + 1]);
  return out;
}

// ---------------------------------------------------------------------------------------------
// Protocol log
// ---------------------------------------------------------------------------------------------

/** @param {number} n */
const hex4 = (n) => `0x${n.toString(16).toUpperCase().padStart(4, '0')}`;

/**
 * Name and lazy decoder of a frame for the protocol log.
 * @param {Uint8Array} f
 * @param {'tx'|'rx'} dir
 * @returns {import('@ubms/transport').FrameDescription | null}
 */
export function describe(f, dir) {
  if (isKex(f)) return { name: KEX_NAMES[f[2]] ?? `Key exchange ${f[2]}` };
  if (f.length < 5 || f[0] !== ADDRESS) return null;
  const fn = f[1];
  if (fn & 0x80) return { name: `Exception ${f[2]} to 0x${(fn & 0x7f).toString(16).padStart(2, '0')}` };
  if (fn === FN.READ) {
    if (dir === 'tx') return { name: `Read ${u16(f, 2)} x ${u16(f, 4)}`, decode: () => ({ start: u16(f, 2), count: u16(f, 4) }) };
    return { name: `Registers (${f[2] / 2})`, decode: () => registersOf(f) };
  }
  if (fn === FN.WRITE) return { name: `${dir === 'tx' ? 'Write' : 'Written'} ${u16(f, 2)} = ${u16(f, 4)}`, decode: () => ({ register: hex4(u16(f, 2)), value: u16(f, 4) }) };
  return null;
}
