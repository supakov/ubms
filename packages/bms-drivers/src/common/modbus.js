import { FrameAssembler, crc16Modbus, u16be } from '@ubms/transport';

/**
 * Plain Modbus RTU framing for the families that speak it or a variant of it. No device
 * knowledge: addresses, function codes and the variant options come from the caller.
 *
 * CRC-16/MODBUS byte order: 'le' sends the low byte first (standard Modbus RTU), 'be' the high
 * byte first (the Sydpower stations, docs/protocols/fossibot.md section 3).
 *
 * @typedef {'le'|'be'} CrcOrder
 * @typedef {{ onFrame: (frame: Uint8Array) => void, onDiscard?: (bytes: Uint8Array, reason: string) => void }} AssemblerHandlers
 */

const READ_HOLDING = 0x03;
const WRITE_SINGLE = 0x06;
const WRITE_MULTIPLE = 0x10;

/** Largest response: address, function, byte count, 255 data bytes, CRC. */
const MAX_RESPONSE = 5 + 255;

/** Most registers of a 0x10 request (Modbus limit). */
const MAX_WRITE_COUNT = 123;

/** @param {number} crc @param {CrcOrder} order */
const crcBytes = (crc, order) => (order === 'be' ? [crc >> 8, crc & 0xff] : [crc & 0xff, crc >> 8]);

/**
 * Append the CRC-16/MODBUS.
 * @param {ArrayLike<number>} bytes
 * @param {CrcOrder} [order]
 * @returns {Uint8Array}
 */
export function withModbusCrc(bytes, order = 'le') {
  const f = new Uint8Array(bytes.length + 2);
  f.set(bytes);
  f.set(crcBytes(crc16Modbus(f, 0, bytes.length), order), bytes.length);
  return f;
}

/**
 * Whether the last two bytes are the CRC-16/MODBUS of the rest (at least 4 bytes in all).
 * @param {Uint8Array} f
 * @param {CrcOrder} [order]
 */
export function modbusCrcOk(f, order = 'le') {
  if (f.length < 4) return false;
  const [first, second] = crcBytes(crc16Modbus(f, 0, f.length - 2), order);
  return f[f.length - 2] === first && f[f.length - 1] === second;
}

/** @param {ArrayLike<number>} words u16 each @returns {number[]} big endian bytes */
const wordBytes = (words) => Array.from(words, (w) => [(w >> 8) & 0xff, w & 0xff]).flat();

/**
 * Read request: `address fn start count CRC`.
 * @param {number} address
 * @param {number} fn 0x03 holding or 0x04 input registers (0x01 coils)
 * @param {number} start
 * @param {number} count
 * @param {CrcOrder} [order]
 */
export const encodeReadRequest = (address, fn, start, count, order = 'le') =>
  withModbusCrc([address, fn, start >> 8, start & 0xff, count >> 8, count & 0xff], order);

/**
 * Write one register (0x06); the device answers with an echo.
 * @param {number} address
 * @param {number} register
 * @param {number} value u16
 * @param {CrcOrder} [order]
 */
export const encodeWriteSingle = (address, register, value, order = 'le') =>
  withModbusCrc([address, WRITE_SINGLE, register >> 8, register & 0xff, (value >> 8) & 0xff, value & 0xff], order);

/**
 * Write consecutive registers (0x10). Standard Modbus sends a byte count before the data; the
 * Daly devices expect none (`byteCount: false`, docs/protocols/daly.md section 3.2).
 * @param {number} address
 * @param {number} start
 * @param {number[]} values u16 each
 * @param {{ byteCount?: boolean }} [opts]
 */
export function encodeWriteMultiple(address, start, values, { byteCount = true } = {}) {
  const head = [address, WRITE_MULTIPLE, start >> 8, start & 0xff, values.length >> 8, values.length & 0xff];
  if (byteCount) head.push((2 * values.length) & 0xff);
  return withModbusCrc([...head, ...wordBytes(values)]);
}

/**
 * Read response with a byte count (device side: simulators and tests).
 * @param {number} address
 * @param {number} fn
 * @param {ArrayLike<number>} registers u16 values
 */
export const encodeReadResponse = (address, fn, registers) => withModbusCrc([address, fn, (2 * registers.length) & 0xff, ...wordBytes(registers)]);

/**
 * Exception response, for example code 2 for an unknown register (device side).
 * @param {number} address
 * @param {number} fn function code of the request
 * @param {number} code
 */
export const encodeException = (address, fn, code) => withModbusCrc([address, fn | 0x80, code]);

/**
 * Length of a response at the start of `buf` (host side): 0x03 is 5 + byte count, 0x06 and 0x10
 * are 8 bytes, an exception (bit 7 of the function) 5; 0 while the header is incomplete, -1 for
 * an invalid header. A read with a zero byte count is invalid; so is one with an odd byte count
 * when `rejectOdd`, and one with another byte count than `expectedByteCount` (so the tail of a
 * cut off answer is never taken for the answer in flight).
 * @param {Uint8Array} buf
 * @param {number} [expectedByteCount]
 * @param {{ rejectOdd?: boolean }} [opts]
 */
export function modbusResponseLength(buf, expectedByteCount, { rejectOdd = false } = {}) {
  if (buf.length < 2) return 0;
  const fn = buf[1];
  if (fn === READ_HOLDING) {
    if (buf.length < 3) return 0;
    const n = buf[2];
    if (n === 0 || (rejectOdd && n & 1)) return -1;
    if (expectedByteCount !== undefined && n !== expectedByteCount) return -1;
    return 5 + n;
  }
  if (fn === WRITE_SINGLE || fn === WRITE_MULTIPLE) return 8;
  if (fn & 0x80) return 5;
  return -1;
}

/**
 * Length of a request at the start of `buf` (device side): 0x03 and 0x06 are 8 bytes, 0x10
 * carries 2 x count data bytes, after a byte count unless `byteCount` is false (the Daly form).
 * @param {Uint8Array} buf
 * @param {{ byteCount?: boolean }} [opts]
 */
export function modbusRequestLength(buf, { byteCount = true } = {}) {
  if (buf.length < 2) return 0;
  const fn = buf[1];
  if (fn === READ_HOLDING || fn === WRITE_SINGLE) return 8;
  if (fn === WRITE_MULTIPLE) {
    if (buf.length < 6) return 0;
    const count = u16be(buf, 4);
    if (count < 1 || count > MAX_WRITE_COUNT) return -1;
    return (byteCount ? 9 : 8) + 2 * count;
  }
  return -1;
}

/**
 * Register values of a 0x03 response, as many as the byte count holds; with `clamp` no more
 * than the frame holds either.
 * @param {Uint8Array} frame
 * @param {{ clamp?: boolean }} [opts]
 * @returns {number[]}
 */
export function modbusRegisters(frame, { clamp = false } = {}) {
  const end = clamp ? Math.min(3 + frame[2], frame.length - 2) : 3 + frame[2];
  const regs = [];
  for (let o = 3; o + 1 < end; o += 2) regs.push(u16be(frame, o));
  return regs;
}

/**
 * Host side assembler of responses (see modbusResponseLength), synchronised on the response
 * addresses; a bad CRC drops one byte.
 * @param {AssemblerHandlers & { addresses: number[], expectedByteCount?: () => number | undefined, rejectOdd?: boolean, staleMs?: number }} opts
 */
export function createResponseAssembler({ onFrame, onDiscard, addresses, expectedByteCount, rejectOdd = false, staleMs }) {
  return new FrameAssembler({
    sync: addresses.map((a) => [a]),
    length: (buf) => modbusResponseLength(buf, expectedByteCount?.(), { rejectOdd }),
    validate: (f) => modbusCrcOk(f),
    onFrame,
    onDiscard,
    maxLength: MAX_RESPONSE,
    staleMs,
  });
}

/**
 * Device side assembler of requests (simulators, see modbusRequestLength).
 * @param {AssemblerHandlers & { addresses: number[], byteCount?: boolean, staleMs?: number }} opts
 */
export function createRequestAssembler({ onFrame, onDiscard, addresses, byteCount = true, staleMs }) {
  return new FrameAssembler({
    sync: addresses.map((a) => [a]),
    length: (buf) => modbusRequestLength(buf, { byteCount }),
    validate: (f) => modbusCrcOk(f),
    onFrame,
    onDiscard,
    maxLength: (byteCount ? 9 : 8) + 2 * MAX_WRITE_COUNT,
    staleMs,
  });
}
