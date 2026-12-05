import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCipheriv, createECDH, createHmac, createPrivateKey, createPublicKey, randomBytes as nodeRandom, sign, verify } from 'node:crypto';
import { fromHex, hex } from '@ubms/transport';
import { aes128CbcEncrypt, aesCbcDecrypt, aesCbcEncrypt, aesExpandKey, hmacSha256, latin1, randomBytes, sha256 } from '../src/common/crypto.js';
import { P256, ecdsaSign, ecdsaVerify, publicKey, sharedSecret } from '../src/common/ecc.js';

/** @param {string} s */
const bytes = (s) => fromHex(s.replace(/\s+/g, ''));
/** @param {Uint8Array} b */
const b64 = (b) => Buffer.from(b).toString('base64url');

test('crypto: AES-256 against FIPS 197 C.3 and SP 800-38A F.2.5, all key sizes against Node', () => {
  const fips = bytes('000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f');
  assert.equal(hex(aesCbcEncrypt(fips, new Uint8Array(16), bytes('00112233445566778899aabbccddeeff'), { padding: false })).toLowerCase(), '8ea2b7ca516745bfeafc49904b496089');
  assert.equal(aesExpandKey(fips).length, 240, '15 round keys');
  const key = bytes('603deb1015ca71be2b73aef0857d77811f352c073b6108d72d9810a30914dff4');
  const iv = bytes('000102030405060708090a0b0c0d0e0f');
  const plain = bytes('6bc1bee22e409f96e93d7e117393172a ae2d8a571e03ac9c9eb76fac45af8e51 30c81c46a35ce411e5fbc1191a0a52ef f69f2445df4f9b17ad2b417be66c3710');
  const cipher = 'f58c4c04d6e5f1ba779eabfb5f7bfbd69cfc4e967edb808d679f777bc6702c7d39f23369a9d9bacfa530e26304231461b2eb05e2c39be9fcda6c19078c6a9d1b';
  assert.equal(hex(aesCbcEncrypt(key, iv, plain, { padding: false })).toLowerCase(), cipher);
  assert.equal(hex(aesCbcDecrypt(key, iv, bytes(cipher), { padding: false }) ?? new Uint8Array()), hex(plain));
  for (const size of [16, 24, 32]) {
    for (let i = 1; i <= 5; i++) {
      const k = nodeRandom(size);
      const v = nodeRandom(16);
      const d = nodeRandom(16 * i);
      const c = createCipheriv(`aes-${size * 8}-cbc`, k, v).setAutoPadding(false);
      assert.equal(hex(aesCbcEncrypt(k, v, d, { padding: false })), hex(Buffer.concat([c.update(d), c.final()])), `AES-${size * 8} ${i}`);
    }
  }
  assert.throws(() => aes128CbcEncrypt(key, iv, plain), /16 byte key/);
  assert.throws(() => aesExpandKey(new Uint8Array(20)), /16, 24 or 32 byte key/);
});

test('crypto: HMAC-SHA-256 (RFC 4231 case 2, long keys) and random bytes', () => {
  assert.equal(hex(hmacSha256(latin1('Jefe'), latin1('what do ya want for nothing?'))).toLowerCase(), '5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843');
  for (const n of [0, 1, 63, 64, 65, 200]) {
    const k = nodeRandom(n);
    const d = nodeRandom(n * 3);
    assert.equal(hex(hmacSha256(k, d)), hex(createHmac('sha256', k).update(d).digest()), `key of ${n} bytes`);
  }
  assert.equal(randomBytes(4).length, 4);
  assert.notEqual(hex(randomBytes(16)), hex(randomBytes(16)));
});

test('ecc: P-256 ECDSA with the deterministic nonce of RFC 6979 A.2.5, checked by Node both ways', () => {
  const d = 0xc9afa9d845ba75166b5c215767b1d6934e50c3db36e89b127b8a622b120f6721n;
  const pub = publicKey(P256, d);
  assert.equal(
    hex(pub).toLowerCase(),
    '60fed4ba255a9d31c961eb74c6356d68c049b8923b61fa6ce669622e60f29fb67903fe1008b8bc99a41ae9e95628bc64f2f1b20c2d7e9f5177a3c294d4462299',
  );
  const signature = ecdsaSign(P256, d, sha256(latin1('sample')));
  assert.equal(
    hex(signature).toLowerCase(),
    'efd48b2aacb6a8fd1140dd9cd45e81d69d2c877b56aaf991c34d0ea84eaf3716f7cb1c942d657c41d436c7a1b6e29f65f3e900dbb9aff4064dc4ab2f843acda8',
  );
  const jwk = { kty: 'EC', crv: 'P-256', x: b64(pub.subarray(0, 32)), y: b64(pub.subarray(32)) };
  assert.ok(verify('sha256', latin1('sample'), { key: createPublicKey({ key: jwk, format: 'jwk' }), dsaEncoding: 'ieee-p1363' }, signature));
  const nodeKey = createPrivateKey({ key: { ...jwk, d: b64(fromHex(d.toString(16).padStart(64, '0'))) }, format: 'jwk' });
  for (let i = 0; i < 5; i++) {
    const m = latin1(`message ${i}`);
    const s = sign('sha256', m, { key: nodeKey, dsaEncoding: 'ieee-p1363' });
    assert.ok(ecdsaVerify(P256, pub, sha256(m), s));
    assert.equal(ecdsaVerify(P256, pub, sha256(latin1('other')), s), false);
  }
  assert.equal(ecdsaVerify(P256, pub, sha256(latin1('sample')), new Uint8Array(64)), false, 'r = s = 0');
  assert.throws(() => ecdsaVerify(P256, new Uint8Array(64).fill(1), sha256(latin1('sample')), signature), /not on the curve/);
});

test('ecc: P-256 ECDH gives the X coordinate Node computes', () => {
  const ecdh = createECDH('prime256v1');
  ecdh.generateKeys();
  const d = 0x1f2e3d4c5b6a7988n;
  const ours = publicKey(P256, d);
  assert.equal(hex(sharedSecret(P256, d, ecdh.getPublicKey().subarray(1))), hex(ecdh.computeSecret(Buffer.concat([Buffer.from([4]), ours]))));
});
