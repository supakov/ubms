import { aes128CbcDecrypt, aes128CbcEncrypt, latin1, md5, pkcs7Unpad } from '../common/crypto.js';
import { SECP160R1, privateKeyFrom, publicKey, sharedSecret } from '../common/ecc.js';
import { ENVELOPE, encodeEnvelope } from './protocol.js';

/**
 * The encrypted Bluetooth session of EcoFlow devices with encrypt type 7 (spec 3.2 to 3.4):
 * ECDH on secp160r1, then a session key from the embedded key table, AES-128-CBC with one IV for
 * the whole session. Used by the driver (app side) and by the simulator (device side).
 */

/** Bytes of the embedded key table (spec 3.3): 255 rows of 256 bytes. */
export const KEY_TABLE_SIZE = 65280;

/**
 * Login token (spec 3.7): hex of MD5(user id + serial number), upper case (lower case for the
 * Rapid Pro charger, which is not a power station).
 * @param {string} userId
 * @param {string} serial
 */
export function authToken(userId, serial) {
  let s = '';
  for (const b of md5(latin1(`${userId}${serial}`))) s += b.toString(16).padStart(2, '0');
  return s.toUpperCase();
}

/**
 * Offset of the session key material in the key table (spec 3.2), or -1 for a seed outside the
 * table.
 * @param {ArrayLike<number>} seed 2 bytes
 */
export function seedPosition(seed) {
  const pos = seed[0] * 0x10 + ((seed[1] - 1) & 0xff) * 0x100;
  return pos + 16 <= KEY_TABLE_SIZE ? pos : -1;
}

/**
 * session key = MD5(table[pos .. pos+15] || srand)
 * @param {Uint8Array} table key table
 * @param {ArrayLike<number>} srand 16 bytes
 * @param {ArrayLike<number>} seed 2 bytes
 */
export function sessionKey(table, srand, seed) {
  const pos = seedPosition(seed);
  if (pos < 0 || table.length < pos + 16) throw new Error('Key seed outside the key table');
  const input = new Uint8Array(32);
  input.set(table.subarray(pos, pos + 16), 0);
  input.set(Array.from(srand).slice(0, 16), 16);
  return md5(input);
}

/**
 * Decrypt whole blocks only, with PKCS#7 removed when it is valid (spec 3.4: the inner packet
 * carries its own length, so leftover padding is harmless).
 * @param {ArrayLike<number>} key
 * @param {ArrayLike<number>} iv
 * @param {ArrayLike<number>} data
 */
export function decryptLoose(key, iv, data) {
  const whole = data.length - (data.length % 16);
  if (!whole) return null;
  const plain = aes128CbcDecrypt(key, iv, Array.prototype.slice.call(data, 0, whole), { padding: false });
  if (!plain) return null;
  return pkcs7Unpad(plain) ?? plain;
}

/**
 * State of one key exchange, from either side.
 */
export class EcoflowCipher {
  /**
   * @param {{ random: (n: number) => Uint8Array }} opts random byte source (the driver uses
   *   Math.random based bytes: the exchange protects nothing, spec 3)
   */
  constructor({ random }) {
    this.random = random;
    this.priv = privateKeyFrom(SECP160R1, random(SECP160R1.size + 8));
    this.pub = publicKey(SECP160R1, this.priv);
    /** @type {Uint8Array | null} MD5 of the shared secret, fixed for the session */
    this.iv = null;
    /** @type {Uint8Array | null} first 16 bytes of the shared secret, for step B only */
    this.key0 = null;
    /** @type {Uint8Array | null} */
    this.key = null;
  }

  /** Step A, own public key: envelope payload `01 00` + X || Y. */
  publicKeyFrame() {
    const payload = new Uint8Array(2 + this.pub.length);
    payload.set([0x01, 0x00], 0);
    payload.set(this.pub, 2);
    return encodeEnvelope(ENVELOPE.COMMAND, payload);
  }

  /**
   * Step A, the peer's public key: the shared secret gives the IV and the step B key.
   * @param {ArrayLike<number>} peer raw X || Y
   */
  acceptPeerKey(peer) {
    const shared = sharedSecret(SECP160R1, this.priv, peer);
    this.iv = md5(shared);
    this.key0 = shared.slice(0, 16);
  }

  /**
   * Step B, app side: decrypt `srand[16] || seed[2]` and derive the session key.
   * @param {ArrayLike<number>} cipher envelope payload after the `02` type byte
   * @param {Uint8Array} table key table
   */
  acceptKeyInfo(cipher, table) {
    if (!this.key0 || !this.iv) throw new Error('No shared secret');
    const plain = decryptLoose(this.key0, this.iv, cipher);
    if (!plain || plain.length < 18) throw new Error('Short key info');
    this.key = sessionKey(table, plain.subarray(0, 16), plain.subarray(16, 18));
    return { srand: plain.slice(0, 16), seed: plain.slice(16, 18) };
  }

  /**
   * Step B, device side (simulator): encrypt `srand || seed` with the step B key and derive the
   * same session key.
   * @param {Uint8Array} table
   * @param {Uint8Array} srand
   * @param {Uint8Array} seed
   */
  keyInfo(table, srand, seed) {
    if (!this.key0 || !this.iv) throw new Error('No shared secret');
    const plain = new Uint8Array(18);
    plain.set(srand, 0);
    plain.set(seed, 16);
    this.key = sessionKey(table, srand, seed);
    const cipher = aes128CbcEncrypt(this.key0, this.iv, plain);
    const payload = new Uint8Array(1 + cipher.length);
    payload[0] = 0x02;
    payload.set(cipher, 1);
    return encodeEnvelope(ENVELOPE.COMMAND, payload);
  }

  /**
   * An inner packet in an encrypted envelope (PKCS#7 padding).
   * @param {Uint8Array} packet
   */
  seal(packet) {
    if (!this.key || !this.iv) throw new Error('No session key');
    return encodeEnvelope(ENVELOPE.PROTOCOL, aes128CbcEncrypt(this.key, this.iv, packet));
  }

  /**
   * The inner packet bytes of an encrypted envelope payload.
   * @param {ArrayLike<number>} payload
   */
  open(payload) {
    if (!this.key || !this.iv) return null;
    return decryptLoose(this.key, this.iv, payload);
  }
}
