/**
 * Minimal protocol buffers wire format codec for the EcoFlow status and command messages
 * (spec 5.1, 6.1). No schema: the decoder returns the raw values by field number, and the status
 * decoder picks the fields it knows.
 */

/**
 * @typedef {{ wire: 0, value: bigint } | { wire: 1, value: Uint8Array } | { wire: 2, value: Uint8Array } | { wire: 5, value: Uint8Array }} WireValue
 * @typedef {Map<number, WireValue[]>} Fields
 */

/**
 * Decode one message. Returns null for malformed input (truncated value, unknown wire type).
 * @param {Uint8Array} bytes
 * @returns {Fields | null}
 */
export function decodeMessage(bytes) {
  /** @type {Fields} */
  const out = new Map();
  let i = 0;
  const varint = () => {
    let v = 0n;
    let shift = 0n;
    for (;;) {
      if (i >= bytes.length || shift > 63n) return null;
      const b = bytes[i++];
      v |= BigInt(b & 0x7f) << shift;
      if (!(b & 0x80)) return v;
      shift += 7n;
    }
  };
  while (i < bytes.length) {
    const key = varint();
    if (key === null) return null;
    const field = Number(key >> 3n);
    const wire = Number(key & 7n);
    if (field < 1) return null;
    /** @type {WireValue} */
    let entry;
    if (wire === 0) {
      const v = varint();
      if (v === null) return null;
      entry = { wire: 0, value: v };
    } else if (wire === 1 || wire === 5) {
      const n = wire === 1 ? 8 : 4;
      if (i + n > bytes.length) return null;
      entry = { wire, value: bytes.slice(i, i + n) };
      i += n;
    } else if (wire === 2) {
      const n = varint();
      if (n === null || i + Number(n) > bytes.length) return null;
      entry = { wire: 2, value: bytes.slice(i, i + Number(n)) };
      i += Number(n);
    } else return null;
    const list = out.get(field);
    if (list) list.push(entry);
    else out.set(field, [entry]);
  }
  return out;
}

/** Last value of a field (proto3 semantics for repeated scalars do not occur here). @param {Fields} f @param {number} n */
const last = (f, n) => {
  const list = f.get(n);
  return list ? list[list.length - 1] : undefined;
};

/**
 * Unsigned varint field as a number (uint32, enum, bool).
 * @param {Fields} f
 * @param {number} n
 */
export function uint(f, n) {
  const e = last(f, n);
  return e?.wire === 0 ? Number(BigInt.asUintN(32, e.value)) : undefined;
}

/**
 * Signed varint field as a number (int32, sign extended to 64 bits on the wire).
 * @param {Fields} f
 * @param {number} n
 */
export function int(f, n) {
  const e = last(f, n);
  return e?.wire === 0 ? Number(BigInt.asIntN(32, e.value)) : undefined;
}

/** @param {Fields} f @param {number} n */
export function bool(f, n) {
  const v = uint(f, n);
  return v === undefined ? undefined : v !== 0;
}

/**
 * float32 field.
 * @param {Fields} f
 * @param {number} n
 */
export function float(f, n) {
  const e = last(f, n);
  if (e?.wire !== 5) return undefined;
  return new DataView(e.value.buffer, e.value.byteOffset, 4).getFloat32(0, true);
}

/**
 * Length delimited field (bytes, string or nested message).
 * @param {Fields} f
 * @param {number} n
 */
export function bytes(f, n) {
  const e = last(f, n);
  return e?.wire === 2 ? e.value : undefined;
}

/**
 * All occurrences of a repeated message field.
 * @param {Fields} f
 * @param {number} n
 */
export function messages(f, n) {
  return (f.get(n) ?? []).filter((e) => e.wire === 2).map((e) => /** @type {Uint8Array} */ (e.value));
}

/**
 * @param {number | bigint} value
 * @returns {number[]}
 */
export function encodeVarint(value) {
  let v = BigInt.asUintN(64, BigInt(value));
  /** @type {number[]} */
  const out = [];
  do {
    const b = Number(v & 0x7fn);
    v >>= 7n;
    out.push(v ? b | 0x80 : b);
  } while (v);
  return out;
}

/**
 * Varint field (uint32, int32, bool, enum).
 * @param {number} field
 * @param {number | boolean} value
 */
export function varintField(field, value) {
  return [...encodeVarint(field * 8), ...encodeVarint(typeof value === 'boolean' ? (value ? 1 : 0) : value)];
}

/**
 * Length delimited field (nested message).
 * @param {number} field
 * @param {ArrayLike<number>} body
 */
export function messageField(field, body) {
  return [...encodeVarint(field * 8 + 2), ...encodeVarint(body.length), ...Array.from(body)];
}

/**
 * float32 field.
 * @param {number} field
 * @param {number} value
 */
export function floatField(field, value) {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setFloat32(0, value, true);
  return [...encodeVarint(field * 8 + 5), ...b];
}
