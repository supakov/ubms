import { FrameAssembler } from '@ubms/transport';

/**
 * EcoFlow power stations over Bluetooth LE: framing (docs/protocols/ecoflow.md, "spec" below).
 *
 * Two layers (spec 4):
 * - the outer envelope `5A 5A type 01 len_lo len_hi payload crc16` of encrypt type 7: type 0x00
 *   carries the key exchange in clear, type 0x10 one AES encrypted inner packet;
 * - the inner packet `AA version len_lo len_hi crc8 flags seq(4) ? ? src dst [dsrc ddst] cmd_set
 *   cmd_id payload crc16`, sent bare by devices of encrypt type 0. Version 0x02 has no dsrc/ddst.
 *
 * CRC-8/SMBUS covers the first 4 bytes of an inner packet, CRC-16/ARC (stored low byte first) the
 * rest of a packet or envelope.
 */

export const ENVELOPE = Object.freeze({ COMMAND: 0x00, PROTOCOL: 0x10 });

/** Largest envelope or packet the assembler accepts (spec 4.1 allows up to 10000). */
export const MAX_FRAME = 2048;

/**
 * CRC-8/SMBUS: poly 0x07, init 0, no reflection.
 * @param {ArrayLike<number>} bytes
 * @param {number} [start]
 * @param {number} [end]
 */
export function crc8(bytes, start = 0, end = bytes.length) {
  let crc = 0;
  for (let i = start; i < end; i++) {
    crc ^= bytes[i] & 0xff;
    for (let b = 0; b < 8; b++) crc = crc & 0x80 ? ((crc << 1) ^ 0x07) & 0xff : (crc << 1) & 0xff;
  }
  return crc;
}

/**
 * CRC-16/ARC: poly 0x8005 reflected (0xA001), init 0.
 * @param {ArrayLike<number>} bytes
 * @param {number} [start]
 * @param {number} [end]
 */
export function crc16Arc(bytes, start = 0, end = bytes.length) {
  let crc = 0;
  for (let i = start; i < end; i++) {
    crc ^= bytes[i] & 0xff;
    for (let b = 0; b < 8; b++) crc = crc & 1 ? (crc >>> 1) ^ 0xa001 : crc >>> 1;
  }
  return crc;
}

/** @param {ArrayLike<number>} f @param {number} o */
export const u16le = (f, o) => (f[o] | (f[o + 1] << 8)) >>> 0;

/** @param {ArrayLike<number>} f @param {number} o */
export const u32le = (f, o) => (f[o] | (f[o + 1] << 8) | (f[o + 2] << 16) | (f[o + 3] << 24)) >>> 0;

/**
 * Outer envelope (spec 4.1).
 * @param {number} type ENVELOPE.COMMAND or ENVELOPE.PROTOCOL
 * @param {ArrayLike<number>} payload
 */
export function encodeEnvelope(type, payload) {
  const n = payload.length + 2;
  const out = new Uint8Array(8 + payload.length);
  out.set([0x5a, 0x5a, type, 0x01, n & 0xff, n >> 8], 0);
  out.set(payload, 6);
  const crc = crc16Arc(out, 0, 6 + payload.length);
  out[6 + payload.length] = crc & 0xff;
  out[7 + payload.length] = crc >> 8;
  return out;
}

/** @param {Uint8Array} f */
export const isEnvelope = (f) => f.length >= 8 && f[0] === 0x5a && f[1] === 0x5a;

/** Payload of an envelope. @param {Uint8Array} f */
export const envelopePayload = (f) => f.subarray(6, f.length - 2);

/** Header bytes before the payload of an inner packet. @param {number} version */
const headerSize = (version) => (version === 2 ? 16 : 18);

/**
 * @typedef {Object} Packet
 * @property {number} version 2, 3 or 0x13
 * @property {number} src
 * @property {number} dst
 * @property {number} [dsrc] versions 3 and 0x13
 * @property {number} [ddst]
 * @property {number} cmdSet
 * @property {number} cmdId
 * @property {Uint8Array} payload clear payload (XOR removed, `BB BB` stripped)
 * @property {number} [flags]
 * @property {number} [seq]
 */

/**
 * Inner packet (spec 4.3). Packets from the app use seq 0, so their payload is never XOR-ed.
 * @param {{ version?: number, src?: number, dst: number, dsrc?: number, ddst?: number, cmdSet: number, cmdId: number, payload?: ArrayLike<number>, flags?: number, seq?: number }} p
 */
export function encodePacket({ version = 3, src = 0x21, dst, dsrc = 1, ddst = 1, cmdSet, cmdId, payload = [], flags = 0x0d, seq = 0 }) {
  const h = headerSize(version);
  const out = new Uint8Array(h + payload.length + 2);
  out[0] = 0xaa;
  out[1] = version;
  out[2] = payload.length & 0xff;
  out[3] = payload.length >> 8;
  out[4] = crc8(out, 0, 4);
  out[5] = flags;
  out[6] = seq & 0xff;
  out[7] = (seq >>> 8) & 0xff;
  out[8] = (seq >>> 16) & 0xff;
  out[9] = (seq >>> 24) & 0xff;
  out[12] = src;
  out[13] = dst;
  if (version === 2) {
    out[14] = cmdSet;
    out[15] = cmdId;
  } else {
    out[14] = dsrc;
    out[15] = ddst;
    out[16] = cmdSet;
    out[17] = cmdId;
  }
  const key = seq & 0xff;
  for (let i = 0; i < payload.length; i++) out[h + i] = (payload[i] ^ key) & 0xff;
  const crc = crc16Arc(out, 0, h + payload.length);
  out[h + payload.length] = crc & 0xff;
  out[h + payload.length + 1] = crc >> 8;
  return out;
}

/**
 * Total length of the inner packet at the start of `buf`, 0 when the header is incomplete, -1
 * for an invalid header (unknown version or CRC-8 mismatch).
 * @param {ArrayLike<number>} buf
 */
export function packetLength(buf) {
  if (buf.length < 5) return 0;
  if (buf[0] !== 0xaa) return -1;
  const version = buf[1];
  if (version !== 2 && version !== 3 && version !== 0x13) return -1;
  if (crc8(buf, 0, 4) !== buf[4]) return -1;
  return headerSize(version) + u16le(buf, 2) + 2;
}

/**
 * Parse an inner packet. The CRC-16 must match for versions 2 and 3; version 0x13 frames are
 * accepted without it (spec 4.3: captured frames carry none or a wrong one).
 * @param {Uint8Array} f
 * @param {{ xor?: boolean }} [opts] undo the payload XOR with seq[0] (spec 4.5)
 * @returns {Packet | null}
 */
export function parsePacket(f, { xor = true } = {}) {
  const len = packetLength(f);
  if (len <= 0 || f.length < len) return null;
  const version = f[1];
  const h = headerSize(version);
  const n = u16le(f, 2);
  if (version !== 0x13 && crc16Arc(f, 0, h + n) !== u16le(f, h + n)) return null;
  const cmdSet = f[version === 2 ? 14 : 16];
  const cmdId = f[version === 2 ? 15 : 17];
  let payload = f.slice(h, h + n);
  // Authentication replies are never XOR-ed (spec 4.5, ARS).
  const key = xor && cmdSet !== 0x35 ? f[6] : 0;
  if (key) payload = payload.map((b) => b ^ key);
  if (version === 0x13 && payload.length >= 2 && payload[payload.length - 2] === 0xbb && payload[payload.length - 1] === 0xbb) payload = payload.slice(0, -2);
  /** @type {Packet} */
  const p = { version, src: f[12], dst: f[13], cmdSet, cmdId, payload, flags: f[5], seq: u32le(f, 6) };
  if (version !== 2) {
    p.dsrc = f[14];
    p.ddst = f[15];
  }
  return p;
}

/**
 * Length of the frame at the start of `buf` for the assembler: a `5A5A` envelope or a bare
 * inner packet (encrypt type 0).
 * @param {Uint8Array} buf
 */
export function frameLength(buf) {
  if (buf.length < 2) return 0;
  if (buf[0] === 0x5a && buf[1] === 0x5a) {
    if (buf.length < 6) return 0;
    const n = u16le(buf, 4);
    return n >= 2 && n <= MAX_FRAME ? 6 + n : -1;
  }
  return packetLength(buf);
}

/** @param {Uint8Array} f */
export function frameCrcOk(f) {
  if (isEnvelope(f)) return crc16Arc(f, 0, f.length - 2) === u16le(f, f.length - 2);
  return parsePacket(f, { xor: false }) !== null;
}

/**
 * Host side assembler for envelopes and bare packets.
 * @param {{ onFrame: (frame: Uint8Array) => void, onDiscard?: (bytes: Uint8Array, reason: string) => void }} handlers
 */
export function createAssembler({ onFrame, onDiscard }) {
  return new FrameAssembler({
    sync: [
      [0x5a, 0x5a],
      [0xaa, 0x02],
      [0xaa, 0x03],
      [0xaa, 0x13],
    ],
    length: frameLength,
    validate: frameCrcOk,
    maxLength: MAX_FRAME + 8,
    staleMs: 2000,
    onFrame,
    onDiscard,
  });
}

/**
 * Name of a frame for the protocol log (the encrypted content is logged by the driver after
 * decryption).
 * @param {Uint8Array} f
 * @returns {import('@ubms/transport').FrameDescription | null}
 */
export function describe(f) {
  if (isEnvelope(f)) {
    const p = envelopePayload(f);
    if (f[2] === ENVELOPE.PROTOCOL) return { name: `Encrypted packet (${p.length} bytes)` };
    if (p[0] === 0x01) return { name: 'Key exchange: public key' };
    if (p[0] === 0x02) return { name: 'Key exchange: session key info' };
    return { name: 'Key exchange' };
  }
  const pk = parsePacket(f);
  return pk ? describePacket(pk) : null;
}

/**
 * @param {Packet} p
 * @returns {import('@ubms/transport').FrameDescription}
 */
export function describePacket(p) {
  const hex = (/** @type {number} */ v) => v.toString(16).padStart(2, '0');
  const known = PACKET_NAMES[`${hex(p.cmdSet)}/${hex(p.cmdId)}`];
  return {
    name: `${known ?? `Packet ${hex(p.cmdSet)}/${hex(p.cmdId)}`} ${hex(p.src)}>${hex(p.dst)}`,
    decode: () => ({ version: p.version, src: p.src, dst: p.dst, cmdSet: p.cmdSet, cmdId: p.cmdId, payload: Array.from(p.payload, hex).join(' ') }),
  };
}

/** Log names of known commands (spec 4.10). @type {Record<string, string>} */
const PACKET_NAMES = {
  '35/89': 'Auth status',
  '35/86': 'Auth',
  '35/85': 'Bind',
  '35/20': 'Ping',
  '01/52': 'Time request',
  '01/53': 'Time check',
  '01/55': 'Time sync',
  'fe/11': 'Config write',
  'fe/15': 'Status',
  '20/02': 'Heartbeat',
  '20/32': 'BMS heartbeat',
  '03/0e': 'Kit info',
};
