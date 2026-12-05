import { FrameAssembler } from '@ubms/transport';
import { aesCbcDecrypt, aesCbcEncrypt, md5, randomBytes, sha256 } from '../common/crypto.js';
import { P256, bytesToBigInt, ecdsaSign, ecdsaVerify, privateKeyFrom, publicKey, sharedSecret } from '../common/ecc.js';
import { LOCAL_AES_KEY, PRIVATE_KEY_L1, PUBLIC_KEY_K2 } from './keys.js';
import { KEX, KEX_MAGIC, createAssembler, encodeKex, isKex, kexValid, modbusResponseValid, responseLength } from './protocol.js';

/**
 * The encrypted layer of the newer BLUETTI IoT modules (docs/protocols/bluetti.md, spec 4).
 *
 * 1. The unit sends a plaintext challenge of 4 random bytes. Both sides derive a temporary
 *    AES-128 key and IV from it and LOCAL_AES_KEY; the host answers with 4 bytes of that IV.
 * 2. Signed P-256 public keys are exchanged inside envelopes of the temporary key. The host checks
 *    the unit's signature with PUBLIC_KEY_K2 and signs its own ephemeral key with PRIVATE_KEY_L1.
 * 3. The X coordinate of the ECDH secret is the AES-256 key of the data phase: every Modbus frame
 *    travels in an envelope with a fresh 4 byte seed whose MD5 is the IV.
 *
 * Envelopes (spec 4.4): `LEN(2) | AES-128-CBC` in the temporary phase and
 * `LEN(2) | SEED(4) | AES-256-CBC` in the data phase; LEN is the plaintext length before the zero
 * padding. No source publishes a complete handshake with known keys, so the tests check the
 * steps against the real challenge of spec 6.8 and the rest by round trips (spec 6.8, last
 * paragraph).
 *
 * @typedef {Object} BluettiKeys static key material (spec 4.2)
 * @property {Uint8Array} localKey 16 bytes, XORed with the challenge MD5
 * @property {Uint8Array} signingKey 32 bytes, P-256 scalar that signs the host's key
 * @property {Uint8Array} deviceKey 64 bytes, P-256 public key X || Y that checks the unit's key
 */

/** Envelope headers (spec 4.4, 4.7): LEN in the temporary phase, LEN and SEED in the data phase. */
export const TEMP_HEADER = 2;
export const DATA_HEADER = 6;
/** Longest envelope: a Modbus response of 125 registers (255 bytes) in the data phase. */
const MAX_ENVELOPE = DATA_HEADER + 256;
/** Bytes of a raw P-256 public key and of a raw signature. */
const KEY_BYTES = 64;

/** @type {Readonly<BluettiKeys>} */
export const BUILT_IN_KEYS = Object.freeze({ localKey: LOCAL_AES_KEY, signingKey: PRIVATE_KEY_L1, deviceKey: PUBLIC_KEY_K2 });

/**
 * Zero padding to whole AES blocks; nothing is added when the length is already a multiple of 16
 * (spec 4.4).
 * @param {ArrayLike<number>} data
 */
export function zeroPad(data) {
  const out = new Uint8Array(Math.ceil(data.length / 16) * 16);
  out.set(Uint8Array.from(data));
  return out;
}

/**
 * Temporary IV and key of a challenge (spec 4.5 step 2): `IV_u = MD5(r3 r2 r1 r0)`, the challenge
 * bytes reversed, and `K_u = IV_u XOR LOCAL_AES_KEY`.
 * @param {ArrayLike<number>} challenge the 4 bytes r0..r3
 * @param {ArrayLike<number>} [localKey]
 */
export function challengeKeys(challenge, localKey = LOCAL_AES_KEY) {
  if (challenge.length !== 4 || localKey.length !== 16) throw new Error('A BLUETTI challenge has 4 bytes and the local key 16');
  const iv = md5([challenge[3], challenge[2], challenge[1], challenge[0]]);
  return { iv, key: iv.map((b, i) => b ^ localKey[i]) };
}

/**
 * Plaintext answer to the challenge: `2A 2A 02 04 IV_u[8..11] S S` (spec 4.5 step 2).
 * @param {Uint8Array} iv
 */
export const encodeChallengeResponse = (iv) => encodeKex(KEX.CHALLENGE_RESPONSE, Array.from(iv.subarray(8, 12)));

/** @param {number} n */
const lengthBytes = (n) => [(n >> 8) & 0xff, n & 0xff];

/**
 * Temporary phase envelope: `LEN | AES-128-CBC(K_u, IV_u, zero padded)` (spec 4.4).
 * @param {ArrayLike<number>} key
 * @param {ArrayLike<number>} iv
 * @param {ArrayLike<number>} plain
 */
export function sealTemporary(key, iv, plain) {
  return Uint8Array.from([...lengthBytes(plain.length), ...aesCbcEncrypt(key, iv, zeroPad(plain), { padding: false })]);
}

/**
 * Data phase envelope: `LEN | SEED | AES-256-CBC(K_s, MD5(SEED), zero padded)`, the seed in wire
 * order (spec 4.4).
 * @param {ArrayLike<number>} key 32 bytes
 * @param {ArrayLike<number>} plain
 * @param {ArrayLike<number>} [seed] 4 bytes, random by default
 */
export function sealData(key, plain, seed = randomBytes(4)) {
  return Uint8Array.from([...lengthBytes(plain.length), ...Array.from(seed), ...aesCbcEncrypt(key, md5(seed), zeroPad(plain), { padding: false })]);
}

/**
 * @param {ArrayLike<number>} key
 * @param {ArrayLike<number>} iv
 * @param {Uint8Array} envelope
 * @param {number} header
 */
function open(key, iv, envelope, header) {
  const len = (envelope[0] << 8) | envelope[1];
  const body = envelope.subarray(header);
  if (!len || body.length !== Math.ceil(len / 16) * 16) return null;
  return aesCbcDecrypt(key, iv, body, { padding: false })?.slice(0, len) ?? null;
}

/**
 * Plaintext of a temporary phase envelope, or null when the envelope is malformed.
 * @param {ArrayLike<number>} key
 * @param {ArrayLike<number>} iv
 * @param {Uint8Array} envelope
 */
export const openTemporary = (key, iv, envelope) => open(key, iv, envelope, TEMP_HEADER);

/**
 * Plaintext of a data phase envelope, or null when the envelope is malformed.
 * @param {ArrayLike<number>} key 32 bytes
 * @param {Uint8Array} envelope
 */
export const openData = (key, envelope) => (envelope.length < DATA_HEADER ? null : open(key, md5(envelope.subarray(2, DATA_HEADER)), envelope, DATA_HEADER));

/**
 * Length of the envelope at the start of `buf` (spec 4.7): `header + ceil(LEN / 16) * 16`, 0 while
 * LEN is incomplete, -1 for LEN 0.
 * @param {Uint8Array} buf
 * @param {number} header
 */
export function envelopeLength(buf, header) {
  if (buf.length < 2) return 0;
  const len = (buf[0] << 8) | buf[1];
  return len ? header + Math.ceil(len / 16) * 16 : -1;
}

/**
 * The digest a key message signs: SHA-256 of the public key followed by IV_u (spec 4.5 steps 4, 5).
 * @param {ArrayLike<number>} pub
 * @param {ArrayLike<number>} iv
 */
const keyDigest = (pub, iv) => sha256([...Array.from(pub), ...Array.from(iv)]);

/**
 * ECDSA P-256 signature r || s of a public key and IV_u.
 * @param {ArrayLike<number>} pub 64 bytes
 * @param {ArrayLike<number>} iv
 * @param {ArrayLike<number>} signingKey 32 byte scalar
 */
export const signKey = (pub, iv, signingKey) => ecdsaSign(P256, bytesToBigInt(signingKey), keyDigest(pub, iv));

/**
 * Checks the signature of a key message.
 * @param {ArrayLike<number>} pub
 * @param {ArrayLike<number>} iv
 * @param {ArrayLike<number>} signature
 * @param {ArrayLike<number>} verifyKey 64 byte public key
 */
export const verifyKey = (pub, iv, signature, verifyKey) => ecdsaVerify(P256, verifyKey, keyDigest(pub, iv), signature);

/**
 * Key message `2A 2A T 80 | public key (64) | signature (64) | S S` (spec 4.3, types 4 and 5).
 * @param {number} type
 * @param {ArrayLike<number>} pub
 * @param {ArrayLike<number>} signature
 */
export const encodeKeyMessage = (type, pub, signature) => encodeKex(type, [...Array.from(pub), ...Array.from(signature)]);

/**
 * Public key and signature of a key message, or null for another frame.
 * @param {Uint8Array} f
 */
export function keyMessageParts(f) {
  if (!kexValid(f) || f[3] !== 2 * KEY_BYTES) return null;
  return { pub: f.slice(4, 4 + KEY_BYTES), signature: f.slice(4 + KEY_BYTES, 4 + 2 * KEY_BYTES) };
}

/** A short key exchange frame with the single data byte 00 (types 3 and 6). @param {Uint8Array} f @param {number} type */
const isAck = (f, type) => kexValid(f) && f[2] === type && f[3] === 1 && f[4] === 0;

/**
 * Host side of the encrypted layer: the handshake steps and the envelopes of both phases.
 * `phase` is `plain` before the challenge is answered, `temporary` during the key exchange and
 * `data` once the session key is known.
 */
export class BluettiCipher {
  /**
   * @param {Object} [opts]
   * @param {Readonly<BluettiKeys>} [opts.keys]
   * @param {(n: number) => Uint8Array} [opts.random]
   */
  constructor({ keys = BUILT_IN_KEYS, random = randomBytes } = {}) {
    this.keys = keys;
    this.random = random;
    /** @type {'plain' | 'temporary' | 'data'} */
    this.phase = 'plain';
    /** @type {Uint8Array | null} */
    this.tempKey = null;
    /** @type {Uint8Array | null} */
    this.tempIv = null;
    /** @type {Uint8Array | null} */
    this.dataKey = null;
    /** @type {Uint8Array | null} */
    this.deviceKey = null;
    /** @type {bigint | null} */
    this.ephemeral = null;
  }

  get ready() {
    return this.phase === 'data';
  }

  /** Header length of the envelopes the unit sends now (spec 4.7). */
  get header() {
    return this.phase === 'data' ? DATA_HEADER : TEMP_HEADER;
  }

  /** Back to plaintext: the session keys are dropped. */
  reset() {
    this.phase = 'plain';
    this.tempKey = this.tempIv = this.dataKey = this.deviceKey = null;
    this.ephemeral = null;
  }

  /**
   * Step 2: derives the temporary key from a challenge frame and starts the temporary phase.
   * @param {Uint8Array} challenge the frame `2A 2A 01 04 r0 r1 r2 r3 S S`
   * @returns {Uint8Array} the plaintext answer
   */
  answerChallenge(challenge) {
    this.reset();
    const { iv, key } = challengeKeys(challenge.subarray(4, 8), this.keys.localKey);
    this.tempIv = iv;
    this.tempKey = key;
    this.phase = 'temporary';
    return encodeChallengeResponse(iv);
  }

  /** Step 3: the unit's answer to our challenge response must carry 00. @param {Uint8Array} f */
  challengeAccepted(f) {
    return isAck(f, KEX.CHALLENGE_ACCEPTED);
  }

  /**
   * Steps 4 and 5: checks the unit's signed public key and returns our signed ephemeral key as a
   * temporary envelope. Throws when the signature does not verify.
   * @param {Uint8Array} f the decrypted frame `2A 2A 04 80 ...`
   */
  acceptDeviceKey(f) {
    const parts = keyMessageParts(f);
    if (this.phase !== 'temporary' || !this.tempIv || !parts || f[2] !== KEX.DEVICE_KEY) throw new Error('BLUETTI: unexpected key message');
    if (!verifyKey(parts.pub, this.tempIv, parts.signature, this.keys.deviceKey)) {
      throw new Error('BLUETTI: the signature of the unit does not match the device key');
    }
    const d = privateKeyFrom(P256, this.random(P256.size + 8));
    const pub = publicKey(P256, d);
    // Compute the shared secret now: it also checks that the unit's key is on the curve.
    this.dataKey = sharedSecret(P256, d, parts.pub);
    this.deviceKey = parts.pub;
    return this.seal(encodeKeyMessage(KEX.HOST_KEY, pub, signKey(pub, this.tempIv, this.keys.signingKey)));
  }

  /**
   * Step 6: the unit accepted our key; the data phase starts.
   * @param {Uint8Array} f the decrypted frame `2A 2A 06 01 00 S S`
   */
  finish(f) {
    if (this.phase !== 'temporary' || !this.dataKey) throw new Error('BLUETTI: key accepted before the key exchange');
    if (!isAck(f, KEX.KEY_ACCEPTED)) throw new Error('BLUETTI: the unit refused our public key');
    this.phase = 'data';
  }

  /**
   * Envelope of a plaintext frame for the current phase (plaintext before the challenge).
   * @param {ArrayLike<number>} plain
   */
  seal(plain) {
    if (this.phase === 'data') return sealData(/** @type {Uint8Array} */ (this.dataKey), plain, this.random(4));
    if (this.phase === 'temporary') return sealTemporary(/** @type {Uint8Array} */ (this.tempKey), /** @type {Uint8Array} */ (this.tempIv), plain);
    return Uint8Array.from(plain);
  }

  /**
   * Plaintext of an envelope of the current phase, or null.
   * @param {Uint8Array} envelope
   */
  open(envelope) {
    if (this.phase === 'data') return openData(/** @type {Uint8Array} */ (this.dataKey), envelope);
    if (this.phase === 'temporary') return openTemporary(/** @type {Uint8Array} */ (this.tempKey), /** @type {Uint8Array} */ (this.tempIv), envelope);
    return null;
  }
}

/**
 * Assembler for both sides of the encrypted layer: plaintext key exchange frames (`2A 2A`) and
 * envelopes cut by their LEN (spec 4.7). `inner` says whether the plaintext of an envelope is
 * complete; the frames handed on are the plaintext key exchange frames and the opened envelopes.
 * LEN is below 256 in every message of the protocol, so an envelope starts with 00.
 * @param {Object} opts
 * @param {() => number} opts.header envelope header length now
 * @param {(envelope: Uint8Array) => Uint8Array | null} opts.open
 * @param {(plain: Uint8Array) => boolean} opts.inner
 * @param {boolean} [opts.envelopes] false: only key exchange frames are accepted
 * @param {(frame: Uint8Array) => void} opts.onFrame
 * @param {(bytes: Uint8Array, reason: string) => void} [opts.onDiscard]
 */
export function createEnvelopeAssembler({ header, open: openEnvelope, inner, envelopes = true, onFrame, onDiscard }) {
  /** @type {Uint8Array | null} */
  let opened = null;
  return new FrameAssembler({
    sync: envelopes ? [[KEX_MAGIC, KEX_MAGIC], [0x00]] : [[KEX_MAGIC, KEX_MAGIC]],
    length: (buf) => (buf[0] === KEX_MAGIC ? responseLength(buf) : envelopeLength(buf, header())),
    validate: (f) => {
      if (f[0] === KEX_MAGIC) return kexValid(f);
      opened = openEnvelope(f);
      return !!opened && inner(opened);
    },
    maxLength: MAX_ENVELOPE,
    staleMs: 1500,
    onFrame: (f) => onFrame(f[0] === KEX_MAGIC ? f : /** @type {Uint8Array} */ (opened)),
    onDiscard,
  });
}

/**
 * Host side assembler of a driver: plaintext Modbus and key exchange frames until the challenge is
 * answered, then plaintext key exchange frames and the unit's envelopes, which come out decrypted
 * (key messages in the temporary phase, Modbus responses in the data phase).
 * @param {BluettiCipher} cipher
 * @param {{ onFrame: (frame: Uint8Array) => void, onDiscard?: (bytes: Uint8Array, reason: string) => void }} handlers
 */
export function createSessionAssembler(cipher, { onFrame, onDiscard }) {
  const plain = createAssembler({ onFrame, onDiscard });
  const sealed = createEnvelopeAssembler({
    header: () => cipher.header,
    open: (envelope) => cipher.open(envelope),
    inner: (f) => (cipher.phase === 'data' ? modbusResponseValid(f) : isKex(f) && kexValid(f)),
    onFrame,
    onDiscard,
  });
  let last = cipher.phase;
  return {
    /** @param {Uint8Array} chunk */
    push(chunk) {
      // Partial data of the old phase cannot be read in the new one.
      if ((last === 'plain') !== (cipher.phase === 'plain')) {
        plain.reset();
        sealed.reset();
      }
      last = cipher.phase;
      (cipher.phase === 'plain' ? plain : sealed).push(chunk);
    },
    reset() {
      plain.reset();
      sealed.reset();
    },
  };
}
