import { every } from '../common/util.js';
import { FLAG, FN, IN, REGISTER_COUNT, createRequestAssembler, encodeReadResponse, u16 } from './protocol.js';

/**
 * Device side of a Fossibot F2400 (docs/protocols/fossibot.md, V0 register map) for the demo mode
 * and tests.
 *
 * The holding registers start from the capture of spec 9 (a US unit) with the region set to the
 * European type A id and 50 Hz; the input registers follow a simulator model: solar input on a
 * slow wave, AC and 12 V loads while those outputs are on, USB loads on two ports.
 *
 * Writes of whitelisted values (spec 6) to holding 13, 24 to 27, 56, 57, 66 and 67 are applied
 * and echoed. Every other write is echoed and ignored, as the stations echo writes they do not act
 * on (spec 3).
 */

/** @typedef {import('@ubms/transport').Link} Link */

/** @param {number} t @param {number} period */
const wave = (t, period) => 0.5 + 0.5 * Math.sin((2 * Math.PI * t) / period);

/** Holding registers of the capture in spec 9 (US unit), 0..79. */
const CAPTURED_HOLDING = (() => {
  const h = new Array(REGISTER_COUNT).fill(0);
  Object.assign(h, {
    2: 255,
    3: 65535,
    5: 1,
    11: 0x0600,
    12: 9,
    13: 2,
    14: 1500,
    16: 2000,
    17: 20,
    18: 115,
    19: 1600,
    20: 20,
    21: 768,
    22: 233,
    30: 281,
    31: 266,
    32: 515,
    37: 3,
    40: 592,
    41: 3844,
    47: 38,
    48: 24,
    49: 27,
    50: 36,
    59: 3,
    60: 480,
    61: 480,
    62: 300,
    67: 1000,
    68: 5,
  });
  return h;
})();

/** Values a write may set, by holding register (spec 6, "Allowed writes"). @type {Record<number, (v: number) => boolean>} */
const WRITABLE = {
  13: (v) => v >= 1 && v <= 5,
  24: (v) => v <= 1,
  25: (v) => v <= 1,
  26: (v) => v <= 1,
  27: (v) => v <= 3,
  56: (v) => v <= 1,
  57: (v) => v <= 1,
  66: (v) => v <= 1000,
  67: (v) => v <= 1000,
};

/**
 * @param {Link} link device side of a link
 * @param {Object} [opts]
 * @param {number} [opts.soc] % (default 64)
 * @param {boolean} [opts.aferiy] report the AFERIY model constant (input 52 = 180)
 * @param {number} [opts.stepMs] simulation step (0: no timer, call `step()`)
 * @param {number} [opts.answerDelayMs]
 * @param {number[]} [opts.ignoreWrites] registers whose writes are echoed but not applied (tests)
 */
export function createFossibotSimulator(link, opts = {}) {
  const stepMs = opts.stepMs ?? 1000;
  const answerDelayMs = opts.answerDelayMs ?? 60;
  const holding = CAPTURED_HOLDING.slice();
  holding[11] = 0x0200; // EU type A
  holding[14] = 1100;
  holding[24] = 1;
  holding[26] = 1;
  const input = new Array(REGISTER_COUNT).fill(0);
  const state = { time: 0, soc: opts.soc ?? 64, capacityWh: 2048, reads: 0, writes: 0 };
  /** @type {Uint8Array[]} */
  const received = [];

  /** @param {number} dt seconds */
  const step = (dt) => {
    state.time += dt;
    const t = state.time;
    const solar = Math.round(180 + 220 * wave(t, 600));
    const acCharge = state.soc < 15 ? [300, 500, 700, 900, 1100][holding[13] - 1] ?? 500 : 0;
    const ac = holding[26] ? Math.round(80 + 260 * wave(t, 300)) : 0;
    const dc = holding[25] ? Math.round(24 + 10 * wave(t, 70)) : 0;
    const usbA = holding[24] ? Math.round(52 + 30 * wave(t, 45)) : 0; // 0.1 W
    const usbC = holding[24] ? Math.round(180 + 120 * wave(t, 130)) : 0; // 0.1 W
    const output = ac + dc + Math.round((usbA + usbC) / 10);
    const totalIn = solar + acCharge;
    state.soc = Math.max(0, Math.min(holding[67] / 10, state.soc + (((totalIn - output * 1.1) * dt) / 3600 / state.capacityWh) * 100));
    input.fill(0);
    input[2] = holding[13];
    input[IN.AC_INPUT] = acCharge;
    input[IN.DC_INPUT] = solar;
    input[IN.TOTAL_INPUT] = totalIn;
    input[IN.AC_OUT_VOLTAGE] = holding[26] ? 2301 : 0;
    input[IN.AC_OUT_FREQUENCY] = 500;
    input[20] = output;
    input[IN.AC_IN_VOLTAGE] = acCharge ? 2297 : 9;
    input[IN.USB_A[0]] = usbA;
    input[IN.USB_C[0]] = usbC;
    input[IN.TOTAL_OUTPUT] = output;
    input[IN.OUTPUT_FLAGS] = (holding[24] ? FLAG.USB : 0) | (holding[25] ? FLAG.DC : 0) | (holding[26] ? FLAG.AC : 0) | (holding[27] ? FLAG.LIGHT : 0);
    input[47] = 0x3000;
    input[48] = acCharge ? 0x8000 : 0x4000;
    input[IN.MODEL] = opts.aferiy ? 180 : 0;
    input[IN.CAPACITY] = 788;
    input[IN.SOC] = Math.round(state.soc * 10);
    const net = totalIn - output;
    input[IN.TIME_TO_FULL] = net > 5 ? Math.min(65535, Math.round((((100 - state.soc) / 100) * state.capacityWh * 60) / net)) : 0;
    input[IN.TIME_TO_EMPTY] = net < -5 ? Math.min(65535, Math.round(((state.soc / 100) * state.capacityWh * 60) / -net)) : 44017;
    input[62] = 255;
    input[63] = 65535;
  };

  /** @param {Uint8Array} bytes */
  const reply = (bytes) => {
    const send = async () => {
      for (let i = 0; i < bytes.length && link.isOpen; i += 20) await link.write(bytes.subarray(i, i + 20)).catch(() => {});
    };
    if (answerDelayMs > 0) {
      const t = setTimeout(send, answerDelayMs);
      /** @type {any} */ (t).unref?.();
    } else void send();
  };

  /** @param {Uint8Array} f */
  const handle = (f) => {
    received.push(f);
    const fn = f[1];
    if (fn === FN.READ_INPUT || fn === FN.READ_HOLDING) {
      const start = u16(f, 2);
      const count = u16(f, 4);
      const src = fn === FN.READ_INPUT ? input : holding;
      if (start + count > REGISTER_COUNT) return;
      state.reads++;
      return reply(encodeReadResponse(fn, start, src.slice(start, start + count)));
    }
    if (fn === FN.WRITE) {
      const register = u16(f, 2);
      const value = u16(f, 4);
      state.writes++;
      if (WRITABLE[register]?.(value) && !opts.ignoreWrites?.includes(register)) {
        holding[register] = value;
        step(0);
      }
      return reply(Uint8Array.from(f));
    }
  };

  const assembler = createRequestAssembler({ onFrame: handle });
  const off = link.on('data', (/** @type {Uint8Array} */ c) => assembler.push(c));
  const stopTimer = stepMs > 0 ? every(() => step(stepMs / 1000), stepMs) : () => {};
  step(0);

  return {
    state,
    input,
    holding,
    received,
    step,
    stop() {
      stopTimer();
      off();
    },
  };
}
