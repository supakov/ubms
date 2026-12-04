import { FrameAssembler, crc16Modbus } from '@ubms/transport';

/**
 * Fossibot, AFERIY and other Sydpower power stations over Bluetooth LE, the original ("V0")
 * register map (docs/protocols/fossibot.md, "spec" below).
 *
 * The frames look like Modbus but are not standard Modbus RTU (spec 3): address 0x11, function
 * 0x04 (read input registers, status) or 0x03 (read holding registers, settings), and the read
 * response echoes the start register and the count instead of a byte count. The CRC is
 * CRC-16/MODBUS, sent high byte first. A write (0x06) is answered with an echo.
 */

export const ADDRESS = 0x11;

export const FN = Object.freeze({ READ_HOLDING: 0x03, READ_INPUT: 0x04, WRITE: 0x06 });

/** Registers read per request (spec 4): 80 registers, a 168 byte response. */
export const REGISTER_COUNT = 80;

/** Input register numbers (spec 5). */
export const IN = Object.freeze({
  AC_INPUT: 3,
  DC_INPUT: 4,
  TOTAL_INPUT: 6,
  ERROR: 8,
  AC_OUT_VOLTAGE: 18,
  AC_OUT_FREQUENCY: 19,
  AC_IN_VOLTAGE: 21,
  USB_A: [30, 31],
  USB_C: [34, 35, 36, 37],
  TOTAL_OUTPUT: 39,
  OUTPUT_FLAGS: 41,
  MODEL: 52,
  EXTENSIONS: [53, 55, 66, 67],
  CAPACITY: 54,
  SOC: 56,
  TIME_TO_FULL: 58,
  TIME_TO_EMPTY: 59,
});

/** Output flags of input register 41, as two independent sources read them (spec 5, 10). */
export const FLAG = Object.freeze({ USB: 0x0200, DC: 0x0400, AC: 0x0800, LIGHT: 0x1000 });

/** @param {number[]} bytes */
export function withCrc(bytes) {
  const crc = crc16Modbus(bytes);
  return Uint8Array.from([...bytes, crc >> 8, crc & 0xff]);
}

/** @param {Uint8Array} f */
export function crcOk(f) {
  if (f.length < 4) return false;
  const crc = crc16Modbus(f, 0, f.length - 2);
  return f[f.length - 2] === crc >> 8 && f[f.length - 1] === (crc & 0xff);
}

/** @param {Uint8Array} f @param {number} o */
export const u16 = (f, o) => ((f[o] << 8) | f[o + 1]) >>> 0;

/**
 * Read request (spec 4).
 * @param {number} fn FN.READ_INPUT or FN.READ_HOLDING
 * @param {number} [start]
 * @param {number} [count]
 */
export const encodeRead = (fn, start = 0, count = REGISTER_COUNT) => withCrc([ADDRESS, fn, start >> 8, start & 0xff, count >> 8, count & 0xff]);

/**
 * Write one holding register (spec 7).
 * @param {number} register
 * @param {number} value
 */
export const encodeWrite = (register, value) => withCrc([ADDRESS, FN.WRITE, register >> 8, register & 0xff, (value >> 8) & 0xff, value & 0xff]);

/**
 * Read response (device side: simulator and tests).
 * @param {number} fn
 * @param {number} start
 * @param {ArrayLike<number>} registers
 */
export function encodeReadResponse(fn, start, registers) {
  const bytes = [ADDRESS, fn, start >> 8, start & 0xff, registers.length >> 8, registers.length & 0xff];
  for (let i = 0; i < registers.length; i++) bytes.push((registers[i] >> 8) & 0xff, registers[i] & 0xff);
  return withCrc(bytes);
}

/**
 * Length of the frame at the start of `buf` (spec 3): 0 while the header is incomplete, -1 for an
 * unknown header. The length of an error response (function | 0x80) is not documented; the
 * standard 5 bytes are assumed and the CRC decides.
 * @param {Uint8Array} buf
 */
export function frameLength(buf) {
  if (buf.length < 2) return 0;
  if (buf[0] !== ADDRESS) return -1;
  const fn = buf[1];
  if (fn & 0x80) return 5;
  if (fn === FN.WRITE) return 8;
  if (fn === FN.READ_INPUT || fn === FN.READ_HOLDING) {
    if (buf.length < 6) return 0;
    const count = u16(buf, 4);
    return count >= 1 && count <= 125 ? 8 + 2 * count : -1;
  }
  return -1;
}

/**
 * Host side assembler: a 168 byte answer arrives in several notifications (spec 3).
 * @param {{ onFrame: (frame: Uint8Array) => void, onDiscard?: (bytes: Uint8Array, reason: string) => void }} handlers
 */
export function createAssembler({ onFrame, onDiscard }) {
  return new FrameAssembler({
    sync: [[ADDRESS, FN.READ_INPUT], [ADDRESS, FN.READ_HOLDING], [ADDRESS, FN.WRITE], [ADDRESS, FN.READ_INPUT | 0x80], [ADDRESS, FN.READ_HOLDING | 0x80], [ADDRESS, FN.WRITE | 0x80]],
    length: frameLength,
    validate: crcOk,
    maxLength: 8 + 2 * 125,
    staleMs: 1500,
    onFrame,
    onDiscard,
  });
}

/**
 * Device side assembler (simulator): 8 byte requests.
 * @param {{ onFrame: (frame: Uint8Array) => void, onDiscard?: (bytes: Uint8Array, reason: string) => void }} handlers
 */
export function createRequestAssembler({ onFrame, onDiscard }) {
  return new FrameAssembler({
    sync: [[ADDRESS, FN.READ_INPUT], [ADDRESS, FN.READ_HOLDING], [ADDRESS, FN.WRITE]],
    length: (buf) => (buf.length < 2 ? 0 : 8),
    validate: crcOk,
    maxLength: 8,
    staleMs: 1500,
    onFrame,
    onDiscard,
  });
}

/**
 * Registers of a read response, indexed from its start register.
 * @param {Uint8Array} f
 * @returns {number[]}
 */
export function registersOf(f) {
  const count = u16(f, 4);
  return Array.from({ length: count }, (_, i) => u16(f, 6 + 2 * i));
}

/**
 * Name and lazy decoder of a frame for the protocol log.
 * @param {Uint8Array} f
 * @param {'tx'|'rx'} dir
 * @returns {import('@ubms/transport').FrameDescription | null}
 */
export function describe(f, dir) {
  if (f.length < 5 || f[0] !== ADDRESS) return null;
  const fn = f[1];
  if (fn & 0x80) return { name: `Error ${f[2]} to 0x${(fn & 0x7f).toString(16).padStart(2, '0')}` };
  const kind = fn === FN.READ_INPUT ? 'status' : 'settings';
  if (fn === FN.READ_INPUT || fn === FN.READ_HOLDING) {
    if (dir === 'tx') return { name: `Read ${kind} ${u16(f, 2)} x ${u16(f, 4)}` };
    return { name: `${kind === 'status' ? 'Status' : 'Settings'} (${u16(f, 4)} registers)`, decode: () => registersOf(f) };
  }
  if (fn === FN.WRITE) return { name: `${dir === 'tx' ? 'Write' : 'Written'} ${u16(f, 2)} = ${u16(f, 4)}`, decode: () => ({ register: u16(f, 2), value: u16(f, 4) }) };
  return null;
}
