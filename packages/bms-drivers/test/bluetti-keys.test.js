import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createPublicKey } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { LOCAL_AES_KEY, PRIVATE_KEY_L1, PUBLIC_KEY_K2 } from '../src/bluetti/keys.js';

const SPEC = readFileSync(new URL('../../../docs/protocols/bluetti.md', import.meta.url), 'utf8');

/** @param {Uint8Array} bytes */
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
/** @param {Uint8Array} bytes */
const big = (bytes) => BigInt(`0x${Buffer.from(bytes).toString('hex')}`);

// P-256 (secp256r1) domain parameters, FIPS 186-4 D.1.2.3.
const P = 0xffffffff00000001000000000000000000000000ffffffffffffffffffffffffn;
const B = 0x5ac635d8aa3a93e7b3ebbd55769886bc651d06b0cc53b0f63bce3c3e27d2604bn;
const N = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;

test('bluetti keys: sizes and the SHA-256 digests recorded in spec 4.2', () => {
  assert.equal(LOCAL_AES_KEY.length, 16);
  assert.equal(PRIVATE_KEY_L1.length, 32);
  assert.equal(PUBLIC_KEY_K2.length, 64);
  for (const [name, bytes] of /** @type {const} */ ([
    ['LOCAL_AES_KEY', LOCAL_AES_KEY],
    ['PRIVATE_KEY_L1', PRIVATE_KEY_L1],
    ['PUBLIC_KEY_K2', PUBLIC_KEY_K2],
  ])) {
    assert.ok(SPEC.includes(sha256(bytes)), `the spec records the digest of ${name}`);
  }
});

test('bluetti keys: L1 is a valid P-256 scalar and K2 a point on the curve', () => {
  const d = big(PRIVATE_KEY_L1);
  assert.ok(d > 0n && d < N);
  const x = big(PUBLIC_KEY_K2.subarray(0, 32));
  const y = big(PUBLIC_KEY_K2.subarray(32));
  const mod = (/** @type {bigint} */ v) => ((v % P) + P) % P;
  assert.equal(mod(y * y), mod(x * x * x - 3n * x + B));
  // Node accepts it as a P-256 public key as well.
  const b64url = (/** @type {Uint8Array} */ b) => Buffer.from(b).toString('base64url');
  const key = createPublicKey({ key: { kty: 'EC', crv: 'P-256', x: b64url(PUBLIC_KEY_K2.subarray(0, 32)), y: b64url(PUBLIC_KEY_K2.subarray(32)) }, format: 'jwk' });
  assert.equal(key.asymmetricKeyDetails?.namedCurve, 'prime256v1');
});
