/**
 * Elliptic curve Diffie-Hellman on short Weierstrass curves (y^2 = x^3 + ax + b over a prime
 * field), in pure JavaScript with BigInt, for protocols whose Bluetooth session starts with a key
 * exchange on a curve that WebCrypto does not offer (EcoFlow: secp160r1).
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
  if (peer.length !== 2 * c.size) throw new Error('Wrong public key length');
  const x = bytesToBigInt(Array.prototype.slice.call(peer, 0, c.size));
  const y = bytesToBigInt(Array.prototype.slice.call(peer, c.size));
  if (!onCurve(c, x, y)) throw new Error('The public key is not on the curve');
  const S = multiply(c, d, { x, y });
  if (!S) throw new Error('Invalid shared point');
  return bigIntToBytes(S.x, c.size);
}
