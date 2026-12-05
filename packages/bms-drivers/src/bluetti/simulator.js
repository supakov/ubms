import { latin1, randomBytes, sha256 } from '../common/crypto.js';
import { P256, bytesToBigInt, privateKeyFrom, publicKey, sharedSecret } from '../common/ecc.js';
import { every } from '../common/util.js';
import {
  DATA_HEADER,
  TEMP_HEADER,
  challengeKeys,
  createEnvelopeAssembler,
  encodeKeyMessage,
  keyMessageParts,
  openData,
  openTemporary,
  sealData,
  sealTemporary,
  signKey,
  verifyKey,
} from './encryption.js';
import { LOCAL_AES_KEY, PRIVATE_KEY_L1 } from './keys.js';
import { FN, KEX, crcOk, createRequestAssembler, encodeException, encodeKex, encodeReadResponse, encodeSerial, encodeText, isKex, kexValid, u16 } from './protocol.js';

/**
 * Device side of a BLUETTI power station (docs/protocols/bluetti.md) for the demo mode and tests.
 *
 * The register image follows the maps of the spec: V1 (AC200PL by default) or V2 (`layout: 2`,
 * AC180P by default). A read that touches a register outside the image gets exception 2, as the
 * stations answer reads of unknown registers (spec 2.1). Writes of 0 or 1 to the output switches
 * are applied and echoed; other writes get exception 2 (simulator choice).
 *
 * With `encrypted: true` the station behaves like a unit with the encrypted layer (spec 4.5): it
 * repeats the challenge `2A 2A 01 04 ...` every second until it is answered, ignores plain
 * Modbus, runs the key exchange and then answers Modbus requests in data phase envelopes. The
 * BLUETTI private key that belongs to PUBLIC_KEY_K2 is not known, so the simulated unit signs with
 * a key of its own (`devicePublicKey`); a driver must be given that key as `bluettiDeviceKey`.
 * The host's signature is checked with the public key of PRIVATE_KEY_L1, as on a real unit.
 *
 * The power flow is a simulator model: solar input on a slow wave, a varying AC load while the AC
 * output is on, a small DC load while the DC output is on, grid charging below 20 % until 80 %.
 */

/** @typedef {import('@ubms/transport').Link} Link */

/** Signing key of the simulated encrypted unit: a test value of ubms, not a BLUETTI key. */
const SIM_DEVICE_KEY = sha256(latin1('ubms BLUETTI simulator device key'));

/** @param {Uint8Array} a @param {Uint8Array} b */
const same = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);

/** Pseudo random but deterministic wave in 0..1. @param {number} t seconds @param {number} period */
const wave = (t, period) => 0.5 + 0.5 * Math.sin((2 * Math.PI * t) / period);

/**
 * @param {Link} link device side of a link
 * @param {Object} [opts]
 * @param {1 | 2} [opts.layout] register layout (default 1)
 * @param {string} [opts.model] default AC200PL (V1) or AC180P (V2)
 * @param {number} [opts.capacityWh]
 * @param {number} [opts.soc]
 * @param {boolean} [opts.encrypted]
 * @param {number[]} [opts.challenge] the 4 challenge bytes (default: the real capture of spec 6.8)
 * @param {Uint8Array} [opts.deviceSigningKey] 32 byte P-256 scalar of the unit (default: a test key)
 * @param {Uint8Array} [opts.hostPublicKey] key that checks the host's signature (default: of L1)
 * @param {Uint8Array} [opts.localKey] default LOCAL_AES_KEY
 * @param {number} [opts.stepMs] simulation step (0: no timer, call `step()`)
 * @param {number} [opts.answerDelayMs]
 * @param {number} [opts.chunk] split answers into notifications of this many bytes (default 20)
 * @param {number[]} [opts.ignoreWrites] registers whose writes are echoed but not applied (tests)
 */
export function createBluettiSimulator(link, opts = {}) {
  const layout = opts.layout ?? 1;
  const model = opts.model ?? (layout === 1 ? 'AC200PL' : 'AC180P');
  const stepMs = opts.stepMs ?? 1000;
  const answerDelayMs = opts.answerDelayMs ?? 60;
  const chunk = opts.chunk ?? 20;
  const state = {
    time: 0,
    soc: opts.soc ?? 72,
    capacityWh: opts.capacityWh ?? (layout === 1 ? 2304 : 1440),
    acSwitch: 1,
    dcSwitch: 1,
    gridCharging: false,
    acIn: 0,
    dcIn: 0,
    acOut: 0,
    dcOut: 0,
    reads: 0,
    writes: 0,
  };
  /** @type {Uint8Array[]} */
  const received = [];
  /** Register image. @type {Map<number, number>} */
  const regs = new Map();
  /** @param {number} start @param {number[]} values */
  const put = (start, values) => values.forEach((v, i) => regs.set(start + i, v & 0xffff));
  const serial = layout === 1 ? '2425000061395' : '2345000012345';
  const switchRegs = layout === 1 ? { ac: 3007, dc: 3008 } : { ac: 2011, dc: 2012 };

  /** @param {number} dt seconds */
  const step = (dt) => {
    state.time += dt;
    const t = state.time;
    state.dcIn = Math.round(260 + 160 * wave(t, 600) - 90 * wave(t, 47) * wave(t, 131));
    if (state.soc < 20) state.gridCharging = true;
    if (state.soc > 80) state.gridCharging = false;
    state.acIn = state.gridCharging ? 520 : 0;
    state.acOut = state.acSwitch ? Math.round(95 + 210 * wave(t, 240) + (wave(t, 37) > 0.93 ? 650 : 0)) : 0;
    state.dcOut = state.dcSwitch ? Math.round(9 + 14 * wave(t, 90)) : 0;
    const net = state.acIn + state.dcIn - state.acOut * 1.1 - state.dcOut * 1.05;
    state.soc = Math.max(0, Math.min(100, state.soc + ((net * dt) / 3600 / state.capacityWh) * 100));
    const soc = Math.round(state.soc);
    const pvVolts = state.dcIn > 0 ? 41.3 + 2 * wave(t, 300) : 0;
    if (layout === 1) {
      put(36, [state.dcIn, state.acIn, state.acOut, state.dcOut, 0, 0, 0, soc]);
      put(48, [state.acSwitch, state.dcSwitch]);
      // 70 output mode (1 inverter), 71 voltage V, 72 current 0.1 A, 73 power W, 74 frequency 0.1 Hz.
      put(70, [state.acSwitch ? 1 : 0, state.acSwitch ? 230 : 0, Math.round((state.acOut / 230) * 10), state.acOut, state.acSwitch ? 500 : 0]);
      // 86 DC input voltage 0.1 V, 87 power W, 88 current 0.01 A.
      put(86, [Math.round(pvVolts * 10), state.dcIn, pvVolts ? Math.round((state.dcIn / pvVolts) * 100) : 0]);
      put(3007, [state.acSwitch, state.dcSwitch]);
    } else {
      put(102, [soc]);
      put(140, [state.dcOut, 0, state.acOut, 0, state.dcIn, 0, state.acIn, 0]);
      put(1213, [Math.round(pvVolts * 10), pvVolts ? Math.round((state.dcIn / pvVolts) * 10) : 0]);
      put(1314, [state.acIn ? 2302 : 0, state.acIn ? Math.round((state.acIn / 230.2) * 10) : 0]);
      put(2011, [state.acSwitch, state.dcSwitch]);
    }
  };

  if (layout === 1) {
    put(10, encodeText(model, 6));
    put(17, encodeSerial(serial));
    // ARM 1028.06 and DSP 1027.07 (version registers: low word first, hundredths).
    put(23, [102806 & 0xffff, 102806 >> 16, 102707 & 0xffff, 102707 >> 16]);
  } else {
    put(110, encodeText(model, 6, { swapped: true }));
    put(116, encodeSerial(serial));
  }

  /** Answers go out one after the other, so the notifications of two answers never mix. */
  let sending = Promise.resolve();
  /** @param {Uint8Array} bytes */
  const reply = (bytes) => {
    const send = () => {
      sending = sending.then(async () => {
        for (let i = 0; i < bytes.length && link.isOpen; i += chunk) await link.write(bytes.subarray(i, i + chunk)).catch(() => {});
      });
    };
    if (answerDelayMs > 0) {
      const t = setTimeout(send, answerDelayMs);
      /** @type {any} */ (t).unref?.();
    } else send();
  };

  // Encrypted layer (spec 4.5): phase 'challenge' until the host answers, 'temporary' during the
  // key exchange, 'data' afterwards.
  const crypt = opts.encrypted
    ? {
        phase: /** @type {'challenge' | 'temporary' | 'data'} */ ('challenge'),
        challenge: opts.challenge ?? [0x84, 0x69, 0x0f, 0x5a],
        ...challengeKeys(opts.challenge ?? [0x84, 0x69, 0x0f, 0x5a], opts.localKey ?? LOCAL_AES_KEY),
        signingKey: opts.deviceSigningKey ?? SIM_DEVICE_KEY,
        hostKey: opts.hostPublicKey ?? publicKey(P256, bytesToBigInt(PRIVATE_KEY_L1)),
        /** @type {bigint | null} */
        ephemeral: null,
        /** @type {Uint8Array | null} */
        dataKey: null,
        rejectedKeys: 0,
      }
    : null;

  /** Answer to a Modbus request, in an envelope in the data phase. @param {Uint8Array} bytes */
  const answer = (bytes) => reply(crypt ? sealData(/** @type {Uint8Array} */ (crypt.dataKey), bytes) : bytes);

  /** Key exchange frames of the host (plaintext answer, decrypted key message). @param {Uint8Array} f */
  const handleKex = (f) => {
    if (!crypt) return;
    received.push(f);
    if (crypt.phase === 'challenge' && f[2] === KEX.CHALLENGE_RESPONSE) {
      // A wrong answer is ignored: the challenge keeps coming.
      if (f[3] !== 4 || !same(f.subarray(4, 8), crypt.iv.subarray(8, 12))) return;
      crypt.phase = 'temporary';
      stopChallenge();
      reply(encodeKex(KEX.CHALLENGE_ACCEPTED, [0]));
      const d = privateKeyFrom(P256, randomBytes(P256.size + 8));
      const pub = publicKey(P256, d);
      crypt.ephemeral = d;
      reply(sealTemporary(crypt.key, crypt.iv, encodeKeyMessage(KEX.DEVICE_KEY, pub, signKey(pub, crypt.iv, crypt.signingKey))));
      return;
    }
    if (crypt.phase === 'temporary' && f[2] === KEX.HOST_KEY && crypt.ephemeral) {
      const parts = keyMessageParts(f);
      if (!parts || !verifyKey(parts.pub, crypt.iv, parts.signature, crypt.hostKey)) {
        crypt.rejectedKeys++;
        return;
      }
      crypt.dataKey = sharedSecret(P256, crypt.ephemeral, parts.pub);
      reply(sealTemporary(crypt.key, crypt.iv, encodeKex(KEX.KEY_ACCEPTED, [0])));
      crypt.phase = 'data';
    }
  };

  /** @param {Uint8Array} f */
  const handle = (f) => {
    if (crypt && crypt.phase !== 'data') return;
    received.push(f);
    const fn = f[1];
    if (fn === FN.READ) {
      const start = u16(f, 2);
      const count = u16(f, 4);
      /** @type {number[]} */
      const values = [];
      for (let a = start; a < start + count; a++) {
        const v = regs.get(a);
        if (v === undefined) return answer(encodeException(FN.READ, 2));
        values.push(v);
      }
      state.reads++;
      return answer(encodeReadResponse(values));
    }
    if (fn === FN.WRITE) {
      const register = u16(f, 2);
      const value = u16(f, 4);
      const key = register === switchRegs.ac ? 'acSwitch' : register === switchRegs.dc ? 'dcSwitch' : null;
      if (!key || value > 1) return answer(encodeException(FN.WRITE, 2));
      state.writes++;
      if (!opts.ignoreWrites?.includes(register)) {
        state[key] = value;
        step(0);
      }
      return answer(Uint8Array.from(f));
    }
  };

  /** @type {{ push: (chunk: Uint8Array) => void }} */
  let assembler = createRequestAssembler({ onFrame: handle });
  if (crypt) {
    /** @param {boolean} envelopes */
    const sealedAssembler = (envelopes) =>
      createEnvelopeAssembler({
        header: () => (crypt.phase === 'data' ? DATA_HEADER : TEMP_HEADER),
        open: (envelope) =>
          crypt.phase === 'data' ? openData(/** @type {Uint8Array} */ (crypt.dataKey), envelope) : crypt.phase === 'temporary' ? openTemporary(crypt.key, crypt.iv, envelope) : null,
        inner: (plain) => (crypt.phase === 'data' ? plain.length === 8 && crcOk(plain) : kexValid(plain)),
        envelopes,
        onFrame: (f) => (isKex(f) ? handleKex(f) : handle(f)),
      });
    // Before the answer only key exchange frames count: plain Modbus requests are dropped.
    const waiting = sealedAssembler(false);
    const session = sealedAssembler(true);
    assembler = { push: (c) => (crypt.phase === 'challenge' ? waiting : session).push(c) };
  }
  const off = link.on('data', (/** @type {Uint8Array} */ c) => assembler.push(c));
  const stopTimer = stepMs > 0 ? every(() => step(stepMs / 1000), stepMs) : () => {};
  let challenge = encodeKex(KEX.CHALLENGE, crypt?.challenge ?? []);
  let stopChallenge = crypt ? every(() => reply(challenge), 1000) : () => {};
  if (crypt) reply(challenge);
  step(0);

  return {
    state,
    registers: regs,
    received,
    step,
    /** Public key X || Y of the simulated encrypted unit, for the driver's `bluettiDeviceKey`. */
    devicePublicKey: crypt ? publicKey(P256, bytesToBigInt(crypt.signingKey)) : null,
    /** Phase of the encrypted layer ('plain' for a plaintext unit). */
    get phase() {
      return crypt?.phase ?? 'plain';
    },
    /** Host keys whose signature did not verify. */
    get rejectedKeys() {
      return crypt?.rejectedKeys ?? 0;
    },
    /**
     * The encrypted unit drops its session and starts a new handshake with another challenge.
     * @param {number[]} [next] 4 challenge bytes
     */
    restartHandshake(next = [0x11, 0x22, 0x33, 0x44]) {
      if (!crypt) return;
      Object.assign(crypt, { phase: 'challenge', challenge: next, ...challengeKeys(next, opts.localKey ?? LOCAL_AES_KEY), ephemeral: null, dataKey: null });
      challenge = encodeKex(KEX.CHALLENGE, next);
      stopChallenge();
      stopChallenge = every(() => reply(challenge), 1000);
      reply(challenge);
    },
    stop() {
      stopTimer();
      stopChallenge();
      off();
    },
  };
}
