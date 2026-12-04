import { every } from '../common/util.js';
import { CMD, createAssembler, encodeFrame, parseFrame } from './protocol.js';

/**
 * Device side of a Marstek Venus E (v1/v2, Control firmware 158 layout of 111 bytes) for the
 * demo mode and the tests (docs/protocols/marstek.md): runtime info, BMS data, device info and
 * the whitelisted commands of spec 8, each answered with an echo.
 */

/** @typedef {import('@ubms/transport').Link} Link */

/** @param {number} t @param {number} period */
const wave = (t, period) => Math.sin((2 * Math.PI * t) / period);

/**
 * @param {Link} link device side of a link
 * @param {Object} [opts]
 * @param {number} [opts.soc] %
 * @param {number} [opts.stepMs] simulation step (0: no timer, call `step()`)
 * @param {number} [opts.answerDelayMs]
 * @param {boolean} [opts.ignoreWrites] echo commands without acting on them (tests)
 */
export function createMarstekSimulator(link, opts = {}) {
  const stepMs = opts.stepMs ?? 1000;
  const answerDelayMs = opts.answerDelayMs ?? 40;
  const state = {
    time: 0,
    soc: opts.soc ?? 62,
    capacityWh: 5120,
    workMode: 0,
    backupOn: true,
    chargeLimit: 2500,
    dischargeLimit: 800,
    depthOfDischarge: 88,
    acPower: 0,
    backupPower: 0,
    chargedTodayWh: 1850,
    dischargedTodayWh: 2310,
    chargedTotalWh: 741200,
    dischargedTotalWh: 652900,
    /** @type {number[]} */
    cellOffsets: Array.from({ length: 16 }, (_, i) => ((i * 7) % 5) - 2),
  };
  /** @type {Uint8Array[]} */
  const received = [];

  /** @param {number} dt seconds */
  const step = (dt) => {
    state.time += dt;
    const t = state.time;
    state.backupPower = state.backupOn ? Math.round(45 + 30 * (0.5 + 0.5 * wave(t, 70))) : 0;
    // Self-consumption: charge from a solar surplus, cover the house load from the battery.
    const surplus = Math.round(900 * wave(t, 300) - 150);
    let ac = 0;
    if (state.workMode !== 1) {
      if (surplus > 0 && state.soc < 100) ac = -Math.min(surplus, state.chargeLimit || 2500);
      else if (surplus < 0 && state.soc > 100 - state.depthOfDischarge) ac = Math.min(-surplus, state.dischargeLimit);
    }
    state.acPower = ac;
    const battery = -ac - state.backupPower;
    state.soc = Math.max(0, Math.min(100, state.soc + ((battery * dt) / 3600 / state.capacityWh) * 100));
    if (battery > 0) state.chargedTodayWh += (battery * dt) / 3600;
    else state.dischargedTodayWh += (-battery * dt) / 3600;
  };

  const runtimePayload = () => {
    const p = new Uint8Array(111);
    const v = new DataView(p.buffer);
    const soc = Math.round(state.soc);
    v.setInt16(0, state.backupPower, true);
    v.setInt16(2, state.acPower, true);
    p[4] = state.acPower < 0 ? 2 : state.acPower > 0 ? 3 : 1;
    p[7] = 1;
    v.setInt16(9, Math.round((state.soc / 100) * state.capacityWh / 10), true);
    p[11] = soc;
    v.setUint16(12, 158, true);
    v.setUint32(14, Math.round(state.chargedTodayWh / 10), true);
    v.setUint32(18, Math.round(state.chargedTodayWh * 9), true);
    v.setUint32(22, Math.round(state.dischargedTodayWh / 10), true);
    v.setUint32(26, Math.round(state.dischargedTodayWh * 0.9), true);
    p[38] = state.workMode;
    v.setUint32(41, Math.round(state.chargedTotalWh / 10), true);
    v.setUint32(45, Math.round(state.dischargedTotalWh / 10), true);
    p[49] = state.backupOn ? 1 : 0;
    v.setUint16(72, state.chargeLimit, true);
    v.setUint16(74, state.dischargeLimit, true);
    p[76] = 4;
    p[77] = 1;
    p[78] = 0;
    p.set(Array.from('202409090159', (c) => c.charCodeAt(0)), 81);
    p[109] = 1;
    p[110] = state.depthOfDischarge;
    return p;
  };

  const bmsPayload = () => {
    const p = new Uint8Array(80);
    const v = new DataView(p.buffer);
    const battery = -state.acPower - state.backupPower;
    const cellBase = 3290 + (state.soc - 50) * 0.9 + battery * 0.02;
    const cells = state.cellOffsets.map((o) => Math.round(cellBase + o));
    const voltage = cells.reduce((a, b) => a + b, 0) / 1000;
    v.setUint16(0, 215, true);
    v.setUint16(2, 576, true);
    v.setUint16(4, 1000, true);
    v.setInt16(6, 1000, true);
    v.setUint16(8, Math.round(state.soc), true);
    v.setUint16(10, 100, true);
    v.setUint16(12, state.capacityWh, true);
    v.setUint16(14, Math.round(voltage * 100), true);
    v.setInt16(16, Math.round((battery / voltage) * 10), true);
    v.setUint16(18, 26, true);
    v.setUint16(38, 31, true);
    [25, 26, 26, 27].forEach((t, i) => v.setUint16(40 + 2 * i, t, true));
    cells.forEach((mv, i) => v.setUint16(48 + 2 * i, mv, true));
    return p;
  };

  const INFO = 'type=HMG-50,id=0123456789abcdef,mac=00a0b0c0d0e0,dev_ver=158,bms_ver=215,fc_ver=202409090159,inv_ver=113';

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

  /** @param {Uint8Array} f */
  const handle = (f) => {
    received.push(f);
    const p = parseFrame(f);
    if (!p) return;
    const { cmd, payload } = p;
    if (cmd === CMD.RUNTIME) return reply(encodeFrame(CMD.RUNTIME, runtimePayload()));
    if (cmd === CMD.BMS) return reply(encodeFrame(CMD.BMS, bmsPayload()));
    if (cmd === CMD.DEVICE_INFO) return reply(encodeFrame(CMD.DEVICE_INFO, Array.from(INFO, (c) => c.charCodeAt(0))));
    const u16 = payload.length >= 2 ? payload[0] | (payload[1] << 8) : undefined;
    if (!opts.ignoreWrites) {
      if (cmd === CMD.WORK_MODE && [0, 1, 5].includes(payload[0])) state.workMode = payload[0];
      else if (cmd === CMD.BACKUP && payload.length === 1) state.backupOn = payload[0] === 1;
      else if (cmd === CMD.CHARGE_LIMIT && u16 !== undefined && u16 <= 2500) state.chargeLimit = u16;
      else if (cmd === CMD.DISCHARGE_LIMIT && u16 !== undefined && u16 <= 2500) state.dischargeLimit = u16;
      else if (cmd === CMD.DEPTH_OF_DISCHARGE && payload[0] >= 30 && payload[0] <= 90) state.depthOfDischarge = payload[0];
      else return;
      step(0);
    }
    // Commands are echoed (the vendor app capture shows it for the work mode, spec 8).
    reply(encodeFrame(cmd, payload));
  };

  const assembler = createAssembler({ onFrame: handle });
  const off = link.on('data', (/** @type {Uint8Array} */ c) => assembler.push(c));
  const stopTimer = stepMs > 0 ? every(() => step(stepMs / 1000), stepMs) : () => {};
  step(0);

  return {
    state,
    received,
    step,
    stop() {
      stopTimer();
      off();
    },
  };
}
