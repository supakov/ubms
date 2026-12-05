import { hmacSha256 } from './crypto.js';

/**
 * Elliptic curve Diffie-Hellman and ECDSA on short Weierstrass curves (y^2 = x^3 + ax + b over a
 * prime field), in pure JavaScript with BigInt, for protocols whose Bluetooth session starts with a
 * key exchange: EcoFlow on secp160r1, which WebCrypto does not offer, and BLUETTI on P-256, where
 * WebCrypto would be asynchronous and missing in insecure contexts (crypto.js explains why drivers
 * do not use it).
 *
 * Like the other helpers in this folder, this code serves protocol compatibility only: it is not
 * constant time and must not protect secrets.
 */

/**
 * @typedef {Object} Curve
 * @property {string} name
 * @property {bigint} p field prime
 * @property {bigint} a
 * @property {bigint} b
 * @property {bigint} gx
 * @property {bigint} gy
 * @property {bigint} n order of the base point
 * @property {number} size bytes of one coordinate
 *
 * @typedef {{ x: bigint, y: bigint } | null} Point null is the point at infinity
 */

/** secp160r1 (SEC 2 version 1.0, section 2.4.2). */
export const SECP160R1 = Object.freeze({
  name: 'secp160r1',
  p: 0xffffffffffffffffffffffffffffffff7fffffffn,
  a: 0xffffffffffffffffffffffffffffffff7ffffffcn,
  b: 0x1c97befc54bd7a8b65acf89f81d4d4adc565fa45n,
  gx: 0x4a96b5688ef573284664698968c38bb913cbfc82n,
  gy: 0x23a628553168947d59dcc912042351377ac5fb32n,
  n: 0x0100000000000000000001f4c8f927aed3ca752257n,
  size: 20,
});

/** P-256, also secp256r1 or prime256v1 (FIPS 186-4, D.1.2.3). */
export const P256 = Object.freeze({
  name: 'P-256',
  p: 0xffffffff00000001000000000000000000000000ffffffffffffffffffffffffn,
  a: 0xffffffff00000001000000000000000000000000fffffffffffffffffffffffcn,
  b: 0x5ac635d8aa3a93e7b3ebbd55769886bc651d06b0cc53b0f63bce3c3e27d2604bn,
  gx: 0x6b17d1f2e12c4247f8bce6e563a440f277037d812deb33a0f4a13945d898c296n,
  gy: 0x4fe342e2fe1a7f9b8ee7eb4a7c0f9e162bce33576b315ececbb6406837bf51f5n,
  n: 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n,
  size: 32,
});

/** @param {bigint} v @param {bigint} m */
const mod = (v, m) => {
  const r = v % m;
  return r < 0n ? r + m : r;
};

/**
 * Modular inverse (extended Euclid).
 * @param {bigint} v
 * @param {bigint} m
 */
function inverse(v, m) {
  let [a, b] = [mod(v, m), m];
  let [x0, x1] = [1n, 0n];
  while (b) {
    const q = a / b;
    [a, b] = [b, a - q * b];
    [x0, x1] = [x1, x0 - q * x1];
  }
  if (a !== 1n) throw new Error('Not invertible');
  return mod(x0, m);
}

/**
 * @param {Curve} c
 * @param {Point} P
 * @param {Point} Q
 * @returns {Point}
 */
function add(c, P, Q) {
  if (!P) return Q;
  if (!Q) return P;
  const { p } = c;
  let l;
  if (P.x === Q.x) {
    if (mod(P.y + Q.y, p) === 0n) return null;
    l = mod((3n * P.x * P.x + c.a) * inverse(2n * P.y, p), p);
  } else {
    l = mod((Q.y - P.y) * inverse(Q.x - P.x, p), p);
  }
  const x = mod(l * l - P.x - Q.x, p);
  return { x, y: mod(l * (P.x - x) - P.y, p) };
}

/**
 * Scalar multiplication (double and add).
 * @param {Curve} c
 * @param {bigint} k
 * @param {Point} P
 * @returns {Point}
 */
export function multiply(c, k, P) {
  /** @type {Point} */
  let r = null;
  /** @type {Point} */
  let q = P;
  for (let e = k; e > 0n; e >>= 1n) {
    if (e & 1n) r = add(c, r, q);
    q = add(c, q, q);
  }
  return r;
}

/**
 * Is (x, y) a point of the curve?
 * @param {Curve} c
 * @param {bigint} x
 * @param {bigint} y
 */
export function onCurve(c, x, y) {
  if (x < 0n || y < 0n || x >= c.p || y >= c.p) return false;
  return mod(y * y - (x * x * x + c.a * x + c.b), c.p) === 0n;
}

/** @param {ArrayLike<number>} bytes big-endian */
export function bytesToBigInt(bytes) {
  let v = 0n;
  for (let i = 0; i < bytes.length; i++) v = (v << 8n) | BigInt(bytes[i] & 0xff);
  return v;
}

/**
 * @param {bigint} v
 * @param {number} size bytes, big-endian, leading zeros kept
 */
export function bigIntToBytes(v, size) {
  const out = new Uint8Array(size);
  let x = v;
  for (let i = size - 1; i >= 0; i--) {
    out[i] = Number(x & 0xffn);
    x >>= 8n;
  }
  return out;
}

/**
 * Private scalar in [1, n-1] from random bytes (reduced modulo n - 1, plus 1).
 * @param {Curve} c
 * @param {ArrayLike<number>} random at least size + 8 bytes for a negligible bias
 */
export function privateKeyFrom(c, random) {
  return (bytesToBigInt(random) % (c.n - 1n)) + 1n;
}

/**
 * Raw public key X || Y (each coordinate `size` bytes, big-endian, no 04 prefix).
 * @param {Curve} c
 * @param {bigint} d private scalar
 */
export function publicKey(c, d) {
  const P = multiply(c, d, { x: c.gx, y: c.gy });
  if (!P) throw new Error('Invalid private key');
  const out = new Uint8Array(2 * c.size);
  out.set(bigIntToBytes(P.x, c.size), 0);
  out.set(bigIntToBytes(P.y, c.size), c.size);
  return out;
}

/**
 * ECDH shared secret: the X coordinate of d * Q, `size` bytes big-endian. Throws for a peer key
 * that is not on the curve.
 * @param {Curve} c
 * @param {bigint} d own private scalar
 * @param {ArrayLike<number>} peer raw public key X || Y
 */
export function sharedSecret(c, d, peer) {
  const S = multiply(c, d, pointOf(c, peer));
  if (!S) throw new Error('Invalid shared point');
  return bigIntToBytes(S.x, c.size);
}

/**
 * The point of a raw public key X || Y, checked to be on the curve.
 * @param {Curve} c
 * @param {ArrayLike<number>} raw
 * @returns {{ x: bigint, y: bigint }}
 */
function pointOf(c, raw) {
  if (raw.length !== 2 * c.size) throw new Error('Wrong public key length');
  const x = bytesToBigInt(Array.prototype.slice.call(raw, 0, c.size));
  const y = bytesToBigInt(Array.prototype.slice.call(raw, c.size));
  if (!onCurve(c, x, y)) throw new Error('The public key is not on the curve');
  return { x, y };
}

/** Bit length of the group order. @param {Curve} c */
const orderBits = (c) => c.n.toString(2).length;

/**
 * The leftmost bits of a digest as an integer (bits2int of RFC 6979, 2.3.2).
 * @param {Curve} c
 * @param {ArrayLike<number>} bytes
 */
function bitsToInt(c, bytes) {
  const v = bytesToBigInt(bytes);
  const excess = bytes.length * 8 - orderBits(c);
  return excess > 0 ? v >> BigInt(excess) : v;
}

/**
 * ECDSA signature of a message digest with a deterministic nonce (RFC 6979, 3.2, with
 * HMAC-SHA-256), as raw r || s (IEEE P1363: each half as long as the group order).
 * @param {Curve} c
 * @param {bigint} d private scalar in [1, n-1]
 * @param {ArrayLike<number>} digest message digest, for example SHA-256 of the message
 * @returns {Uint8Array}
 */
export function ecdsaSign(c, d, digest) {
  const { n } = c;
  if (d <= 0n || d >= n) throw new Error('Invalid private key');
  const len = Math.ceil(orderBits(c) / 8);
  const e = bitsToInt(c, digest);
  const x = bigIntToBytes(d, len);
  const h = bigIntToBytes(mod(e, n), len);
  let v = new Uint8Array(32).fill(1);
  let k = new Uint8Array(32);
  /** @param {...ArrayLike<number>} parts */
  const join = (...parts) => {
    const out = [];
    for (const p of parts) for (let i = 0; i < p.length; i++) out.push(p[i]);
    return out;
  };
  k = hmacSha256(k, join(v, [0], x, h));
  v = hmacSha256(k, v);
  k = hmacSha256(k, join(v, [1], x, h));
  v = hmacSha256(k, v);
  for (;;) {
    /** @type {number[]} */
    let t = [];
    while (t.length < len) {
      v = hmacSha256(k, v);
      t = join(t, v);
    }
    const nonce = bitsToInt(c, t.slice(0, len));
    if (nonce >= 1n && nonce < n) {
      const R = multiply(c, nonce, { x: c.gx, y: c.gy });
      const r = R ? mod(R.x, n) : 0n;
      const sig = r ? mod(inverse(nonce, n) * (e + r * d), n) : 0n;
      if (r && sig) {
        const out = new Uint8Array(2 * len);
        out.set(bigIntToBytes(r, len), 0);
        out.set(bigIntToBytes(sig, len), len);
        return out;
      }
    }
    k = hmacSha256(k, join(v, [0]));
    v = hmacSha256(k, v);
  }
}

/**
 * Checks a raw r || s ECDSA signature of a message digest. False for a malformed signature; throws
 * for a public key that is not on the curve.
 * @param {Curve} c
 * @param {ArrayLike<number>} pub raw public key X || Y
 * @param {ArrayLike<number>} digest
 * @param {ArrayLike<number>} signature r || s
 */
export function ecdsaVerify(c, pub, digest, signature) {
  const { n } = c;
  const Q = pointOf(c, pub);
  const len = Math.ceil(orderBits(c) / 8);
  if (signature.length !== 2 * len) return false;
  const r = bytesToBigInt(Array.prototype.slice.call(signature, 0, len));
  const s = bytesToBigInt(Array.prototype.slice.call(signature, len));
  if (r <= 0n || r >= n || s <= 0n || s >= n) return false;
  const w = inverse(s, n);
  const e = bitsToInt(c, digest);
  const X = add(c, multiply(c, mod(e * w, n), { x: c.gx, y: c.gy }), multiply(c, mod(r * w, n), Q));
  return !!X && mod(X.x, n) === r;
}
