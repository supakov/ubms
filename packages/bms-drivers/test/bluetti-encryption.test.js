import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCipheriv, createDecipheriv, createECDH, createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify } from 'node:crypto';
import { fromHex, hex } from '@ubms/transport';
import { bluettiEncryption as E, bluettiProtocol as P } from '../src/bluetti/index.js';
import { LOCAL_AES_KEY, PRIVATE_KEY_L1, PUBLIC_KEY_K2 } from '../src/bluetti/keys.js';
import { P256, bytesToBigInt, publicKey } from '../src/common/ecc.js';

/** @param {string} s */
const bytes = (s) => fromHex(s.replace(/\s+/g, ''));
/** Hex with a space between bytes. @param {Uint8Array} b */
const hx = (b) => (hex(b).match(/../g) ?? []).join(' ');
/** @param {ArrayLike<number>} b */
const md5 = (b) => new Uint8Array(createHash('md5').update(Uint8Array.from(b)).digest());
/** @param {...ArrayLike<number>} parts */
const cat = (...parts) => Uint8Array.from(parts.flatMap((p) => Array.from(p)));
/** @param {number} n */
const u16 = (n) => [n >> 8, n & 0xff];

// Envelopes built and opened with Node's own AES, independent of common/crypto.js.
/** @param {Uint8Array} key @param {Uint8Array} iv @param {Uint8Array} plain */
function nodeSeal(key, iv, plain) {
  const c = createCipheriv(`aes-${key.length * 8}-cbc`, key, iv).setAutoPadding(false);
  const padded = new Uint8Array(Math.ceil(plain.length / 16) * 16);
  padded.set(plain);
  return new Uint8Array(Buffer.concat([c.update(padded), c.final()]));
}
/** @param {Uint8Array} key @param {Uint8Array} iv @param {Uint8Array} body @param {number} len */
function nodeOpen(key, iv, body, len) {
  const d = createDecipheriv(`aes-${key.length * 8}-cbc`, key, iv).setAutoPadding(false);
  return new Uint8Array(Buffer.concat([d.update(body), d.final()])).subarray(0, len);
}
/** Raw X || Y of a Node key object. @param {import('node:crypto').KeyObject} key */
const rawPublic = (key) => {
  const jwk = key.export({ format: 'jwk' });
  return cat(Buffer.from(/** @type {string} */ (jwk.x), 'base64url'), Buffer.from(/** @type {string} */ (jwk.y), 'base64url'));
};
/** Node public key from raw X || Y. @param {Uint8Array} raw */
const nodePublic = (raw) =>
  createPublicKey({ key: { kty: 'EC', crv: 'P-256', x: Buffer.from(raw.subarray(0, 32)).toString('base64url'), y: Buffer.from(raw.subarray(32)).toString('base64url') }, format: 'jwk' });

const CHALLENGE = bytes('2A 2A 01 04 84 69 0F 5A 01 5B');

test('encryption: the real AC180 challenge gives IV_u, K_u and the answer of spec 6.8', () => {
  assert.ok(P.isChallenge(CHALLENGE) && P.kexValid(CHALLENGE));
  const { iv, key } = E.challengeKeys(CHALLENGE.subarray(4, 8));
  const expectedIv = md5([0x5a, 0x0f, 0x69, 0x84]);
  assert.equal(hex(iv), hex(expectedIv), 'IV_u = MD5 of the challenge bytes reversed');
  assert.equal(hex(key), hex(expectedIv.map((b, i) => b ^ LOCAL_AES_KEY[i])), 'K_u = IV_u XOR LOCAL_AES_KEY');
  const answer = E.encodeChallengeResponse(iv);
  const sum = 0x06 + iv[8] + iv[9] + iv[10] + iv[11];
  assert.equal(hx(answer), hx(cat([0x2a, 0x2a, 0x02, 0x04], iv.subarray(8, 12), u16(sum))));
  assert.equal(P.describe(answer, 'tx')?.name, 'Challenge response');
  // j4m3z0r's vector: random_md5_from_hello(01 02 03 04) == MD5(04 03 02 01).
  assert.equal(hex(E.challengeKeys([1, 2, 3, 4]).iv), hex(md5([4, 3, 2, 1])));
});

test('encryption: short key exchange frames and the envelope sizes of spec 6.8', () => {
  assert.equal(hx(P.encodeKex(P.KEX.CHALLENGE_ACCEPTED, [0])), '2A 2A 03 01 00 00 04');
  assert.equal(hx(P.encodeKex(P.KEX.KEY_ACCEPTED, [0])), '2A 2A 06 01 00 00 07');
  const { iv, key } = E.challengeKeys([0x84, 0x69, 0x0f, 0x5a]);
  const accepted = E.sealTemporary(key, iv, P.encodeKex(P.KEX.KEY_ACCEPTED, [0]));
  assert.equal(accepted.length, 18);
  assert.equal(hx(accepted.subarray(0, 2)), '00 07');
  const keyMessage = E.encodeKeyMessage(P.KEX.HOST_KEY, new Uint8Array(64).fill(1), new Uint8Array(64).fill(2));
  assert.equal(keyMessage.length, 134);
  const sealedKey = E.sealTemporary(key, iv, keyMessage);
  assert.equal(sealedKey.length, 146);
  assert.equal(hx(sealedKey.subarray(0, 2)), '00 86');
  assert.equal(hx(E.openTemporary(key, iv, sealedKey) ?? new Uint8Array()), hx(keyMessage));
  const dataKey = new Uint8Array(32).map((_, i) => i * 7);
  const request = E.sealData(dataKey, P.encodeRead(36, 8), [1, 2, 3, 4]);
  assert.equal(request.length, 22);
  assert.equal(hx(request.subarray(0, 6)), '00 08 01 02 03 04');
  const response = E.sealData(dataKey, P.encodeReadResponse([0, 0, 0, 0, 0, 0, 0, 72]), [9, 8, 7, 6]);
  assert.equal(response.length, 38);
  assert.equal(hx(response.subarray(0, 2)), '00 15');
  assert.equal(E.envelopeLength(response, E.DATA_HEADER), 38);
  assert.equal(E.envelopeLength(accepted, E.TEMP_HEADER), 18);
  assert.equal(E.envelopeLength(bytes('00 00'), E.DATA_HEADER), -1);
  assert.equal(E.openData(dataKey, response.subarray(0, 37)), null, 'a cut envelope is refused');
});

test('encryption: envelopes agree with Node AES (zero padding, IV MD5 of the seed in wire order)', () => {
  const { iv, key } = E.challengeKeys([0x84, 0x69, 0x0f, 0x5a]);
  const plain = P.encodeKex(P.KEX.KEY_ACCEPTED, [0]);
  assert.equal(hex(E.sealTemporary(key, iv, plain)), hex(cat(u16(7), nodeSeal(key, iv, plain))));
  const dataKey = new Uint8Array(32).map((_, i) => 255 - i);
  const seed = [0xde, 0xad, 0xbe, 0xef];
  const frame = P.encodeReadResponse(Array.from({ length: 8 }, (_, i) => i * 1000));
  const sealed = E.sealData(dataKey, frame, seed);
  assert.equal(hex(sealed), hex(cat(u16(frame.length), seed, nodeSeal(dataKey, md5(seed), frame))));
  // A plaintext of whole blocks gets no padding block.
  assert.equal(E.sealData(dataKey, new Uint8Array(32), seed).length, 6 + 32);
});

test('encryption: key signatures with L1 verify with its public key, also in Node, and Node signatures verify here', () => {
  const pub = publicKey(P256, 0x1234567890abcdefn);
  const { iv } = E.challengeKeys([0x84, 0x69, 0x0f, 0x5a]);
  const l1Public = publicKey(P256, bytesToBigInt(PRIVATE_KEY_L1));
  const signature = E.signKey(pub, iv, PRIVATE_KEY_L1);
  assert.equal(signature.length, 64);
  assert.ok(E.verifyKey(pub, iv, signature, l1Public));
  assert.ok(verify('sha256', cat(pub, iv), { key: nodePublic(l1Public), dsaEncoding: 'ieee-p1363' }, signature));
  assert.equal(E.verifyKey(pub, iv, signature, PUBLIC_KEY_K2), false, 'K2 is not the public key of L1');
  const tampered = Uint8Array.from(signature);
  tampered[40] ^= 1;
  assert.equal(E.verifyKey(pub, iv, tampered, l1Public), false);
  const device = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const nodeSignature = sign('sha256', cat(pub, iv), { key: device.privateKey, dsaEncoding: 'ieee-p1363' });
  assert.ok(E.verifyKey(pub, iv, nodeSignature, rawPublic(device.publicKey)));
});

test('encryption: the host cipher completes the handshake with a unit built on Node crypto', () => {
  // The unit: Node ECDH, ECDSA, AES and MD5, following spec 4.5 step by step.
  const signer = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const cipher = new E.BluettiCipher({ keys: { ...E.BUILT_IN_KEYS, deviceKey: rawPublic(signer.publicKey) } });
  assert.equal(cipher.phase, 'plain');
  const answer = cipher.answerChallenge(CHALLENGE);
  assert.equal(cipher.phase, 'temporary');
  const ivU = md5([0x5a, 0x0f, 0x69, 0x84]);
  const kU = ivU.map((b, i) => b ^ LOCAL_AES_KEY[i]);
  assert.equal(hx(answer.subarray(4, 8)), hx(ivU.subarray(8, 12)));
  assert.ok(cipher.challengeAccepted(bytes('2A 2A 03 01 00 00 04')));
  assert.equal(cipher.challengeAccepted(bytes('2A 2A 03 01 01 00 05')), false);

  const ecdh = createECDH('prime256v1');
  ecdh.generateKeys();
  const pd = new Uint8Array(ecdh.getPublicKey()).subarray(1);
  const sigD = sign('sha256', cat(pd, ivU), { key: signer.privateKey, dsaEncoding: 'ieee-p1363' });
  const message4 = P.encodeKex(P.KEX.DEVICE_KEY, [...pd, ...sigD]);
  const opened4 = cipher.open(cat(u16(message4.length), nodeSeal(kU, ivU, message4)));
  assert.equal(hx(opened4 ?? new Uint8Array()), hx(message4));

  const envelope5 = cipher.acceptDeviceKey(/** @type {Uint8Array} */ (opened4));
  assert.equal(hx(envelope5.subarray(0, 2)), '00 86');
  const message5 = nodeOpen(kU, ivU, envelope5.subarray(2), 134);
  assert.ok(P.kexValid(message5));
  assert.equal(message5[2], P.KEX.HOST_KEY);
  const ph = message5.subarray(4, 68);
  const sigH = message5.subarray(68, 132);
  // The unit checks the host's key with the public key of L1 (spec 4.5 step 5).
  const l1 = createECDH('prime256v1');
  l1.setPrivateKey(PRIVATE_KEY_L1);
  assert.ok(verify('sha256', cat(ph, ivU), { key: nodePublic(new Uint8Array(l1.getPublicKey()).subarray(1)), dsaEncoding: 'ieee-p1363' }, sigH));

  const message6 = P.encodeKex(P.KEX.KEY_ACCEPTED, [0]);
  cipher.finish(/** @type {Uint8Array} */ (cipher.open(cat(u16(7), nodeSeal(kU, ivU, message6)))));
  assert.equal(cipher.phase, 'data');
  const kS = new Uint8Array(ecdh.computeSecret(cat([4], ph)));

  // Data phase: the unit opens our request and answers in its own envelope.
  const request = P.encodeRead(102, 1);
  const sealed = cipher.seal(request);
  assert.equal(sealed.length, 22);
  assert.equal(hx(nodeOpen(kS, md5(sealed.subarray(2, 6)), sealed.subarray(6), 8)), hx(request));
  const response = P.encodeReadResponse([72]);
  const seed = [5, 6, 7, 8];
  assert.equal(hx(cipher.open(cat(u16(response.length), seed, nodeSeal(kS, md5(seed), response))) ?? new Uint8Array()), hx(response));
});

test('encryption: a wrong signature, a refused key and a cipher out of order are errors', () => {
  const cipher = new E.BluettiCipher();
  assert.throws(() => cipher.acceptDeviceKey(E.encodeKeyMessage(P.KEX.DEVICE_KEY, new Uint8Array(64), new Uint8Array(64))), /unexpected key message/);
  cipher.answerChallenge(CHALLENGE);
  const pub = publicKey(P256, 99n);
  const { iv } = E.challengeKeys([0x84, 0x69, 0x0f, 0x5a]);
  // Signed with L1 instead of the unit's key: K2 refuses it.
  const message = E.encodeKeyMessage(P.KEX.DEVICE_KEY, pub, E.signKey(pub, iv, PRIVATE_KEY_L1));
  assert.throws(() => cipher.acceptDeviceKey(message), /does not match the device key/);
  assert.throws(() => cipher.finish(bytes('2A 2A 06 01 00 00 07')), /before the key exchange/);
  cipher.reset();
  assert.equal(cipher.phase, 'plain');
  assert.equal(hx(cipher.seal([1, 2, 3])), '01 02 03', 'plaintext before the challenge');
});

test('encryption: the session assembler joins notifications and opens envelopes of both phases', () => {
  const cipher = new E.BluettiCipher();
  /** @type {string[]} */
  const frames = [];
  /** @type {string[]} */
  const discarded = [];
  const asm = E.createSessionAssembler(cipher, { onFrame: (f) => frames.push(hx(f)), onDiscard: (_b, reason) => discarded.push(reason) });
  asm.push(CHALLENGE);
  assert.deepEqual(frames, [hx(CHALLENGE)]);
  cipher.answerChallenge(CHALLENGE);
  const { iv, key } = E.challengeKeys([0x84, 0x69, 0x0f, 0x5a]);
  const accepted = bytes('2A 2A 03 01 00 00 04');
  const message4 = E.encodeKeyMessage(P.KEX.DEVICE_KEY, new Uint8Array(64).fill(3), new Uint8Array(64).fill(4));
  const stream = cat(accepted, E.sealTemporary(key, iv, message4), CHALLENGE);
  for (let i = 0; i < stream.length; i += 20) asm.push(stream.subarray(i, i + 20));
  assert.deepEqual(frames.slice(1), [hx(accepted), hx(message4), hx(CHALLENGE)]);
  // Data phase: a Modbus answer in 20 byte notifications.
  cipher.phase = 'data';
  cipher.dataKey = new Uint8Array(32).fill(9);
  const response = P.encodeReadResponse([1, 2, 3, 4, 5, 6, 7, 8]);
  const sealed = E.sealData(cipher.dataKey, response, [1, 1, 1, 1]);
  for (let i = 0; i < sealed.length; i += 20) asm.push(sealed.subarray(i, i + 20));
  assert.equal(frames.at(-1), hx(response));
  // An envelope that does not open to a valid frame is dropped.
  const broken = Uint8Array.from(sealed);
  broken[10] ^= 0xff;
  asm.push(broken);
  assert.equal(frames.at(-1), hx(response));
  assert.ok(discarded.length > 0);
});
