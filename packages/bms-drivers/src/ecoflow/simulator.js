import { every } from '../common/util.js';
import { EcoflowCipher, KEY_TABLE_SIZE, authToken } from './crypto.js';
import { ENVELOPE, createAssembler, encodeEnvelope, encodePacket, envelopePayload, isEnvelope, parsePacket } from './protocol.js';
import { bool, decodeMessage, floatField, uint, varintField } from './protobuf.js';

/**
 * Device side of an EcoFlow RIVER 3 Plus (docs/protocols/ecoflow.md) for the demo mode and the
 * tests: the type 7 key exchange, the login check, the protobuf status stream and the
 * `ConfigWrite` commands of spec 6.1.
 *
 * The key table is synthetic (`demoKeyTable()`): the driver gets the same one through its
 * connection options in the demo, so the session works without the EcoFlow table.
 */

/** @typedef {import('@ubms/transport').Link} Link */

export const DEMO_SERIAL = 'R631ZEB4ZE7Q0001';
export const DEMO_USER_ID = '1000000000000000001';

/** @type {Uint8Array | null} */
let demoTable = null;

/** Deterministic stand-in for the key table (xorshift32 bytes). */
export function demoKeyTable() {
  if (demoTable) return demoTable;
  const t = new Uint8Array(KEY_TABLE_SIZE);
  let x = 0x9e3779b9;
  for (let i = 0; i < t.length; i++) {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    t[i] = x & 0xff;
  }
  demoTable = t;
  return t;
}

/** @param {number} t @param {number} period */
const wave = (t, period) => 0.5 + 0.5 * Math.sin((2 * Math.PI * t) / period);

/**
 * @param {Link} link device side of a link
 * @param {Object} [opts]
 * @param {Uint8Array} [opts.keyTable] (default: the demo table)
 * @param {string} [opts.serial]
 * @param {string} [opts.userId] the account the simulated station is bound to
 * @param {number} [opts.soc] %
 * @param {number} [opts.stepMs] status period (0: no timer, call `step()` and `push()`)
 * @param {number} [opts.answerDelayMs]
 * @param {boolean} [opts.ignoreWrites] accept ConfigWrite without acting on it (tests)
 */
export function createEcoflowSimulator(link, opts = {}) {
  const table = opts.keyTable ?? demoKeyTable();
  const serial = opts.serial ?? DEMO_SERIAL;
  const userId = opts.userId ?? DEMO_USER_ID;
  const stepMs = opts.stepMs ?? 1000;
  const answerDelayMs = opts.answerDelayMs ?? 30;
  const state = {
    time: 0,
    soc: opts.soc ?? 68,
    capacityWh: 286,
    acOn: true,
    carOn: false,
    chargeLimit: 100,
    dischargeLimit: 5,
    acChargePower: 200,
    authed: false,
    logins: 0,
    seq: 0x1234,
    /** @type {Record<string, number>} */
    out: { acIn: 0, solar: 0, ac: 0, car: 0, usbA: 0, usbC: 0, battery: 0 },
  };
  /** @type {EcoflowCipher | null} */
  let cipher = null;
  /** @type {Uint8Array[]} */
  const received = [];

  /** @param {number} dt seconds */
  const step = (dt) => {
    state.time += dt;
    const t = state.time;
    const o = state.out;
    o.solar = Math.round((40 + 140 * wave(t, 600)) * 10) / 10;
    o.acIn = state.soc < 25 ? state.acChargePower : 0;
    o.ac = state.acOn ? Math.round((35 + 70 * wave(t, 240)) * 10) / 10 : 0;
    o.car = state.carOn ? 24.5 : 0;
    o.usbA = 6.2;
    o.usbC = Math.round((9 + 12 * wave(t, 90)) * 10) / 10;
    const inSum = o.solar + o.acIn;
    const outSum = o.ac + o.car + o.usbA + o.usbC;
    o.battery = Math.round((inSum - outSum * 1.08) * 10) / 10;
    state.soc = Math.max(0, Math.min(state.chargeLimit, state.soc + ((o.battery * dt) / 3600 / state.capacityWh) * 100));
  };

  /** @param {Uint8Array} bytes */
  const reply = (bytes) => {
    const send = () => {
      if (link.isOpen) link.write(bytes).catch(() => {});
    };
    if (answerDelayMs > 0) {
      const timer = setTimeout(send, answerDelayMs);
      /** @type {any} */ (timer).unref?.();
    } else send();
  };

  /** @param {Uint8Array} packet */
  const sendPacket = (packet) => {
    if (cipher?.key) reply(cipher.seal(packet));
  };

  /** Next XOR key of a status packet (seq byte 0, never 0). */
  const nextSeq = () => {
    state.seq = (state.seq + 0x0101) >>> 0;
    if (!(state.seq & 0xff)) state.seq += 1;
    return state.seq;
  };

  /** The status in two messages, like the real stations split it (spec 5.1). */
  const push = () => {
    if (!state.authed) return;
    const o = state.out;
    const power = [
      ...floatField(3, o.solar + o.acIn),
      ...floatField(4, -(o.ac + o.car + o.usbA + o.usbC)),
      ...floatField(9, -o.usbA),
      ...floatField(11, -o.usbC),
      ...floatField(37, -o.car),
      ...floatField(54, o.acIn),
      ...floatField(158, o.battery),
      ...floatField(242, state.soc),
      ...floatField(243, 100),
      ...varintField(259, 27),
      ...varintField(258, 25),
      ...varintField(261, 31),
      ...floatField(262, state.soc),
      ...varintField(268, o.battery < 0 ? Math.min(5999, Math.round(((state.soc / 100) * state.capacityWh * 60) / -o.battery)) : 5999),
      ...varintField(269, o.battery > 0 ? Math.min(5999, Math.round((((state.chargeLimit - state.soc) / 100) * state.capacityWh * 60) / o.battery)) : 5999),
      ...varintField(270, state.chargeLimit),
      ...varintField(271, state.dischargeLimit),
      ...floatField(361, o.solar),
      ...floatField(368, -o.ac),
    ];
    const flow = [
      ...varintField(13, 2),
      ...varintField(15, 2),
      ...varintField(33, state.carOn ? 2 : 0),
      ...varintField(47, o.acIn ? 2 : 0),
      ...varintField(202, o.acIn > 0),
      ...varintField(209, state.acChargePower),
      ...varintField(211, 50),
      ...varintField(367, state.acOn ? 2 : 0),
      ...varintField(458, 305),
    ];
    for (const body of [power, flow]) {
      const p = [...body, 0xbb, 0xbb];
      sendPacket(encodePacket({ version: 0x13, src: 0x02, dst: 0x21, cmdSet: 0xfe, cmdId: 0x15, payload: p, flags: 0x2c, seq: nextSeq() }));
    }
  };

  /** @param {import('./protocol.js').Packet} pk */
  const handlePacket = (pk) => {
    const answer = (/** @type {number} */ cmdId, /** @type {number[]} */ payload) =>
      sendPacket(encodePacket({ version: 0x03, src: 0x35, dst: 0x21, cmdSet: 0x35, cmdId, payload }));
    if (pk.cmdSet === 0x35 && pk.cmdId === 0x89) return answer(0x89, [0x01, 0x00]);
    if (pk.cmdSet === 0x35 && pk.cmdId === 0x86) {
      state.logins++;
      const token = String.fromCharCode(...pk.payload);
      const ok = token === authToken(userId, serial);
      answer(0x86, [ok ? 0 : 6]);
      if (ok && !state.authed) {
        state.authed = true;
        // A time request right after the login (spec 3.9).
        sendPacket(encodePacket({ version: 0x03, src: 0x35, dst: 0x21, cmdSet: 0x01, cmdId: 0x52 }));
        push();
      }
      return;
    }
    if (pk.cmdSet === 0xfe && pk.cmdId === 0x11 && state.authed && !opts.ignoreWrites) {
      const f = decodeMessage(pk.payload);
      if (!f) return;
      const b = (/** @type {number} */ n) => bool(f, n);
      if (b(76) !== undefined) state.acOn = /** @type {boolean} */ (b(76));
      if (b(18) !== undefined) state.carOn = /** @type {boolean} */ (b(18));
      const cl = uint(f, 33);
      if (cl !== undefined && cl >= 50 && cl <= 100) state.chargeLimit = cl;
      const dl = uint(f, 34);
      if (dl !== undefined && dl <= 30) state.dischargeLimit = dl;
      const w = uint(f, 54);
      if (w !== undefined && w >= 50 && w <= 305) state.acChargePower = w;
      step(0);
      push();
    }
  };

  /** @param {Uint8Array} f */
  const handle = (f) => {
    received.push(f);
    if (!isEnvelope(f)) return;
    const payload = envelopePayload(f);
    if (f[2] === ENVELOPE.COMMAND && payload[0] === 0x01 && payload.length >= 42) {
      cipher = new EcoflowCipher({ random: (n) => Uint8Array.from({ length: n }, () => Math.floor(Math.random() * 256)) });
      cipher.acceptPeerKey(payload.subarray(2, 42));
      state.authed = false;
      const body = new Uint8Array(43);
      body.set([0x01, 0x00, 0x01], 0);
      body.set(cipher.pub, 3);
      reply(encodeEnvelope(ENVELOPE.COMMAND, body));
      return;
    }
    if (f[2] === ENVELOPE.COMMAND && payload[0] === 0x02 && cipher) {
      const srand = Uint8Array.from({ length: 16 }, () => Math.floor(Math.random() * 256));
      const seed = Uint8Array.from([Math.floor(Math.random() * 16), 1 + Math.floor(Math.random() * 254)]);
      reply(cipher.keyInfo(table, srand, seed));
      return;
    }
    if (f[2] === ENVELOPE.PROTOCOL && cipher?.key) {
      const bytes = cipher.open(payload);
      const pk = bytes && parsePacket(bytes, { xor: false });
      if (pk) handlePacket(pk);
    }
  };

  const assembler = createAssembler({ onFrame: handle });
  const off = link.on('data', (/** @type {Uint8Array} */ c) => assembler.push(c));
  const stopTimer =
    stepMs > 0
      ? every(() => {
          step(stepMs / 1000);
          push();
        }, stepMs)
      : () => {};
  step(0);

  return {
    state,
    received,
    step,
    push,
    stop() {
      stopTimer();
      off();
    },
  };
}
