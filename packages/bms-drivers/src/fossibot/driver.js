import { BaseDriver, alarm, buildSchema, field, fieldMap, msg } from '@ubms/bms-core';
import { FrameChannel, sleep } from '@ubms/transport';
import { FLAG, FN, IN, REGISTER_COUNT, createAssembler, describe, encodeRead, encodeWrite, registersOf, u16 } from './protocol.js';
import { createFossibotSimulator } from './simulator.js';

/**
 * Driver of the Fossibot, AFERIY and other Sydpower power stations with the original ("V0")
 * register map over Bluetooth LE (docs/protocols/fossibot.md, "spec" below): Fossibot F2400 and
 * F3600 Pro, AFERIY P210, P280 and P310, Sydpower N052 and N066.
 *
 * It polls the 80 input registers (status) and reads the 80 holding registers (settings) when the
 * settings are opened and after each write. Writes are limited to the registers and values of the
 * whitelist in spec 6 and 8: writing 0 to holding register 68 is reported to have bricked a unit,
 * register 0 is a factory reset, and neither is ever written.
 *
 * Values agreed by the independent sources are used; disputed ones (spec 10) are left out or
 * marked in the code.
 *
 * @typedef {import('@ubms/bms-core/driver').DriverDefinition} DriverDefinition
 * @typedef {import('@ubms/bms-core/driver').DriverContext} DriverContext
 * @typedef {import('@ubms/bms-core/model').BmsSnapshot} BmsSnapshot
 * @typedef {import('@ubms/bms-core/model').DeviceInfo} DeviceInfo
 * @typedef {import('@ubms/bms-core/model').ExtraValue} ExtraValue
 * @typedef {import('@ubms/bms-core/model').PowerPort} PowerPort
 * @typedef {import('@ubms/bms-core/settings').SettingField} SettingField
 */

export const FOSSIBOT_VENDOR = 'Fossibot / AFERIY';

const NO_ANSWER = msg('No answer from the power station. It may be out of range or connected to another app.');
const NOT_APPLIED = msg('The power station did not take the new value');
const IMPLAUSIBLE = msg('The power station sent implausible data');

/** Time estimates above this many minutes mean "not running down" (idle reads 44017, spec 9). */
const MAX_MINUTES = 7 * 24 * 60;
const TIMEOUT_MS = 3000;
const WRITE_SETTLE_MS = 500;
const READBACK_TRIES = 3;

/** @param {unknown} err */
const isTimeout = (err) => /** @type {any} */ (err)?.code === 'TIMEOUT';
/** @param {number} v @param {number} lo @param {number} hi */
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

/**
 * Settings: holding registers with the values that may be written (spec 6, "Allowed writes").
 * Registers 0 (factory reset), 64 (power off) and 68 (auto shutdown, 0 bricks a unit) are never
 * written; 68 is shown read only.
 * @returns {import('@ubms/bms-core/settings').SettingsSchema}
 */
export function buildFossibotSchema() {
  /** @param {number} register @param {{ scale?: number }} [o] */
  const meta = (register, o = {}) => ({ register, scale: o.scale ?? 1 });
  return buildSchema(
    [
      field('switch.ac_output', { meta: meta(26) }),
      field('switch.car_output', { meta: meta(25) }),
      field('switch.usb_output', { meta: meta(24) }),
      field('fossibot.light', {
        label: msg('Light'),
        group: 'controls',
        options: [
          { value: 0, label: msg('Off') },
          { value: 1, label: msg('On') },
          { value: 2, label: msg('Flashing') },
          { value: 3, label: msg('SOS') },
        ],
        meta: meta(27),
      }),
      field('fossibot.ac_charge_level', {
        label: msg('AC charging level'),
        group: 'station',
        description: msg('1 is the slowest, 5 the fastest AC charging (about 300 to 1100 W on European units).'),
        options: [1, 2, 3, 4, 5].map((value) => ({ value, label: String(value) })),
        meta: meta(13),
      }),
      field('fossibot.silent_charging', { label: msg('Silent AC charging'), group: 'station', type: 'boolean', meta: meta(57) }),
      field('fossibot.key_sound', { label: msg('Key sound'), group: 'station', type: 'boolean', meta: meta(56) }),
      field('station.charge_limit', { decimals: 1, min: 0, max: 100, step: 0.1, meta: meta(67, { scale: 10 }) }),
      field('station.discharge_limit', { decimals: 1, min: 0, max: 100, step: 0.1, meta: meta(66, { scale: 10 }) }),
      field('fossibot.max_charge_power', { label: msg('Maximum AC charging power'), group: 'station', unit: 'W', decimals: 0, readOnly: true, meta: meta(14) }),
      field('fossibot.screen_timeout', { label: msg('Screen timeout'), group: 'station', unit: 's', decimals: 0, readOnly: true, meta: meta(62) }),
      field('fossibot.ac_standby', { label: msg('AC standby time'), group: 'station', unit: 'min', decimals: 0, readOnly: true, meta: meta(60) }),
      field('fossibot.dc_standby', { label: msg('DC standby time'), group: 'station', unit: 'min', decimals: 0, readOnly: true, meta: meta(61) }),
      field('fossibot.auto_shutdown', { label: msg('Automatic shutdown'), group: 'station', unit: 'min', decimals: 0, readOnly: true, meta: meta(68) }),
    ],
  );
}

/**
 * Engineering value of a field from the holding registers.
 * @param {SettingField} f
 * @param {number[]} holding
 */
export function fieldValue(f, holding) {
  const raw = holding[f.meta.register];
  if (raw === undefined) return undefined;
  if (f.type === 'boolean') return raw === 1 ? true : raw === 0 ? false : undefined;
  return raw / f.meta.scale;
}

/**
 * Raw register value of a write, or undefined when the value is not on the whitelist (spec 6).
 * @param {SettingField} f
 * @param {any} value
 */
export function writeRaw(f, value) {
  if (f.readOnly) return undefined;
  if (f.type === 'boolean') return typeof value === 'boolean' ? (value ? 1 : 0) : undefined;
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  if (f.options) return f.options.some((o) => o.value === value) ? value : undefined;
  if (value < (f.min ?? -Infinity) || value > (f.max ?? Infinity)) return undefined;
  return Math.round(value * f.meta.scale);
}

/**
 * Why a status read is not a V0 station, or null.
 * @param {number[]} r input registers 0..79
 */
export function statusProblem(r) {
  if (r.length < REGISTER_COUNT) return `${r.length} registers`;
  if (r[IN.SOC] > 1000) return `SOC ${r[IN.SOC] / 10} %`;
  return null;
}

/**
 * Snapshot from the input registers (spec 5).
 * @param {number[]} r input registers 0..79
 * @returns {Omit<BmsSnapshot, 'timestamp'>}
 */
export function fossibotSnapshot(r) {
  const flags = r[IN.OUTPUT_FLAGS];
  const acOn = (flags & FLAG.AC) !== 0;
  const dcOn = (flags & FLAG.DC) !== 0;
  const usbOn = (flags & FLAG.USB) !== 0;
  const usb = [...IN.USB_A, ...IN.USB_C].reduce((sum, i) => sum + r[i], 0) / 10;
  const total = r[IN.TOTAL_OUTPUT];
  // Register 20 is "AC output" in one source and "total output" in two (spec 10), so the AC and
  // 12 V power is the total minus USB; with both outputs on it cannot be split.
  const rest = Math.max(0, total - usb);
  const acInVoltage = r[IN.AC_IN_VOLTAGE] / 10;
  /** @type {PowerPort[]} */
  const ports = [
    { id: 'ac_in', label: msg('AC input'), direction: 'in', power: r[IN.AC_INPUT], ...(acInVoltage > 50 ? { voltage: acInVoltage } : {}) },
    { id: 'solar_in', label: msg('Solar / DC input'), direction: 'in', power: r[IN.DC_INPUT] },
  ];
  /** @type {PowerPort} */
  const ac = { id: 'ac_out', label: msg('AC output'), direction: 'out', on: acOn };
  /** @type {PowerPort} */
  const dc = { id: 'dc_out', label: msg('12 V output'), direction: 'out', on: dcOn };
  if (acOn && dcOn) {
    ac.label = msg('AC and 12 V outputs');
    ac.power = rest;
  } else if (dcOn) {
    dc.power = rest;
  } else {
    ac.power = rest;
  }
  if (acOn) {
    const v = r[IN.AC_OUT_VOLTAGE] / 10;
    if (v > 50) ac.voltage = v;
  }
  ports.push(ac, dc, { id: 'usb_out', label: msg('USB output'), direction: 'out', power: Math.round(usb * 10) / 10, on: usbOn });

  /** @type {Omit<BmsSnapshot, 'timestamp'>} */
  const snap = { ports, soc: r[IN.SOC] / 10, switches: { acOutput: acOn, carOutput: dcOn, usbOutput: usbOn }, alarms: [] };
  if (r[IN.CAPACITY] > 0) snap.capacityFull = r[IN.CAPACITY] / 10;
  const output = total;
  const input = r[IN.TOTAL_INPUT];
  if (input > output && r[IN.TIME_TO_FULL] > 0 && r[IN.TIME_TO_FULL] < MAX_MINUTES) snap.timeToFull = r[IN.TIME_TO_FULL] / 60;
  if (output > input && r[IN.TIME_TO_EMPTY] > 0 && r[IN.TIME_TO_EMPTY] < MAX_MINUTES) snap.timeToEmpty = r[IN.TIME_TO_EMPTY] / 60;
  /** @type {Record<string, ExtraValue>} */
  const extra = {
    light: { label: msg('Light'), value: (flags & FLAG.LIGHT) !== 0 },
  };
  const hz = r[IN.AC_OUT_FREQUENCY] / 10;
  if (acOn && hz >= 45 && hz <= 65) extra.acFrequency = { label: msg('AC output frequency'), value: hz, unit: 'Hz', decimals: 1 };
  const extLabels = [msg('Extra battery 1'), msg('Extra battery 2'), msg('Extra battery 3'), msg('Extra battery 4')];
  IN.EXTENSIONS.forEach((reg, i) => {
    const v = r[reg];
    // 0 = no battery, else (v - 10) / 10 % (spec 5).
    if (v >= 10 && v <= 1010) extra[`ext${i + 1}`] = { label: extLabels[i], value: (v - 10) / 10, unit: '%', decimals: 0 };
  });
  if (r[IN.ERROR]) {
    // Error codes from one source only (spec 5): 78 inverter fault, 79 AC charging interrupted.
    extra.errorCode = { label: msg('Error code'), value: r[IN.ERROR], decimals: 0 };
    snap.alarms?.push(alarm('fossibot.error', { severity: 'warning', label: msg('The power station reports an error code'), source: `input register 8 = ${r[IN.ERROR]}` }));
  }
  snap.extra = extra;
  return snap;
}

export class FossibotDriver extends BaseDriver {
  /**
   * @param {DriverDefinition} definition
   * @param {DriverContext} ctx
   */
  constructor(definition, ctx) {
    super(definition, ctx);
    this.channel = new FrameChannel(ctx.link, {
      createAssembler: (h) => createAssembler(h),
      describe: (f) => describe(f, 'rx'),
      log: ctx.log,
    }).start();
    this.schema = buildFossibotSchema();
    this.fields = fieldMap(this.schema);
    /** @type {number[] | null} */
    this.holding = null;
  }

  /** @returns {import('@ubms/bms-core/driver').DriverCapabilities} */
  get capabilities() {
    return { settings: true, writeSettings: true, streaming: false, pollIntervalMs: 2000, minPollIntervalMs: 1000 };
  }

  getSettingsSchema() {
    return this.schema;
  }

  /**
   * Read the 80 input or holding registers. Only call inside `this.channel.exclusive()`.
   * @param {number} fn
   * @param {{ timeout?: number, retries?: number }} [opts]
   */
  async #read(fn, { timeout = TIMEOUT_MS, retries = 0 } = {}) {
    const bytes = encodeRead(fn);
    const d = describe(bytes, 'tx');
    const f = await this.channel.requestUnqueued(bytes, {
      match: (r) => r[1] === fn && u16(r, 2) === 0 && u16(r, 4) === REGISTER_COUNT,
      timeout,
      retries,
      name: d?.name,
    });
    return registersOf(f);
  }

  /**
   * Read only probe: one status read, accepted for a plausible answer (spec 4, 8).
   * @param {{ timeout?: number }} [opts]
   */
  async probe({ timeout = 2500 } = {}) {
    return this.channel.exclusive(async () => {
      /** @type {number[]} */
      let r;
      try {
        r = await this.#read(FN.READ_INPUT, { timeout: clamp(timeout, 800, TIMEOUT_MS) });
      } catch (err) {
        if (!isTimeout(err)) this.log?.warn(`Fossibot probe: ${err instanceof Error ? err.message : err}`, { source: this.definition.id });
        return null;
      }
      const problem = statusProblem(r);
      if (problem) {
        this.log?.event(`Fossibot probe: implausible status (${problem})`);
        return null;
      }
      const vendor = r[IN.MODEL] === 180 ? 'AFERIY' : 'Fossibot';
      const info = this.publishInfo({ vendor: FOSSIBOT_VENDOR, model: vendor, protocol: 'Sydpower V0' });
      this.log?.event(`${vendor} power station, SOC ${r[IN.SOC] / 10} %`);
      return { variant: 'Sydpower V0', confidence: 0.9, info };
    });
  }

  async poll() {
    const snap = await this.channel.exclusive(async () => {
      /** @type {number[]} */
      let r;
      try {
        r = await this.#read(FN.READ_INPUT, { retries: 1 });
      } catch (err) {
        if (isTimeout(err)) throw new Error(NO_ANSWER);
        throw err;
      }
      if (statusProblem(r)) throw new Error(IMPLAUSIBLE);
      return fossibotSnapshot(r);
    });
    this.publish(snap);
  }

  async readInfo() {
    const holding = await this.channel.exclusive(async () => {
      try {
        return await this.#read(FN.READ_HOLDING, { timeout: 2000 });
      } catch {
        return null;
      }
    });
    if (!holding) return this.lastInfo;
    this.holding = holding;
    /** @type {DeviceInfo} */
    const info = { vendor: FOSSIBOT_VENDOR, softwareVersion: String(holding[32]) };
    // Module firmware versions, holding 47 to 50 (spec 6); raw numbers.
    info.extra = {
      acVersion: { label: msg('AC module firmware'), value: String(holding[47]) },
      bmsVersion: { label: msg('BMS firmware'), value: String(holding[48]) },
      pvVersion: { label: msg('Solar module firmware'), value: String(holding[49]) },
      panelVersion: { label: msg('Panel firmware'), value: String(holding[50]) },
    };
    return this.publishInfo(info);
  }

  async readSettings() {
    return this.channel.exclusive(async () => {
      try {
        this.holding = await this.#read(FN.READ_HOLDING, { retries: 1 });
      } catch (err) {
        if (isTimeout(err)) throw new Error(NO_ANSWER);
        throw err;
      }
      /** @type {Record<string, any>} */
      const out = {};
      for (const f of this.fields.values()) {
        const v = fieldValue(f, /** @type {number[]} */ (this.holding));
        if (v !== undefined) out[f.id] = v;
      }
      return out;
    });
  }

  /**
   * Write one whitelisted holding register (spec 7, 8), then read the settings back until the
   * value shows: the station echoes a write also when it does not act on it.
   * @param {string} id
   * @param {any} value
   */
  async writeSetting(id, value) {
    const f = this.fields.get(id);
    if (!f) throw new Error(msg('Unknown setting'));
    if (f.readOnly) throw new Error(msg('This value is read only'));
    const raw = writeRaw(f, value);
    if (raw === undefined) throw new Error(msg('Invalid value'));
    const register = /** @type {number} */ (f.meta.register);
    // Belt and braces for the registers that must never be written (spec 8).
    if (register === 0 || register === 64 || register === 68) throw new Error(msg('This value is read only'));
    await this.channel.exclusive(async () => {
      const bytes = encodeWrite(register, raw);
      const d = describe(bytes, 'tx');
      try {
        await this.channel.requestUnqueued(bytes, { match: (r) => r[1] === FN.WRITE && u16(r, 2) === register, timeout: TIMEOUT_MS, name: d?.name });
      } catch (err) {
        if (isTimeout(err)) throw new Error(NO_ANSWER);
        throw err;
      }
      /** @type {number | undefined} */
      let now;
      for (let i = 0; i < READBACK_TRIES; i++) {
        await sleep(WRITE_SETTLE_MS);
        try {
          this.holding = await this.#read(FN.READ_HOLDING);
        } catch (err) {
          if (!isTimeout(err)) throw err;
          continue;
        }
        now = this.holding[register];
        if (now === raw) return;
      }
      this.log?.warn(`Fossibot: wrote ${raw} to holding ${register}, the read-back shows ${now}`, { source: this.definition.id });
      throw new Error(NOT_APPLIED);
    });
  }

  dispose() {
    this.channel.stop();
    super.dispose();
  }
}

// ---------------------------------------------------------------------------------------------
// Definition
// ---------------------------------------------------------------------------------------------

/**
 * GATT profile (spec 2): service A002, write C304, notify C305, written without response. The
 * same service holds characteristic C301 with cloud secrets, which the driver never reads.
 */
export const FOSSIBOT_BLE_PROFILE = Object.freeze({
  id: 'fossibot-a002',
  label: 'A002 (C305/C304)',
  service: 0xa002,
  notify: 0xc305,
  write: 0xc304,
  writeMode: /** @type {const} */ ('prefer-without-response'),
  chunkSize: 20,
});

/** @type {import('../index.js').DriverDefinitionWithDemo} */
export const fossibotDefinition = {
  id: 'fossibot-ble',
  family: 'fossibot',
  vendor: FOSSIBOT_VENDOR,
  protocol: msg('Sydpower V0 (Bluetooth)'),
  deviceType: 'powerstation',
  description: msg(
    'Fossibot (F2400, F3600 Pro), AFERIY (P210, P280, P310) and other Sydpower power stations with the original register map, over Bluetooth: input and output power, state of charge, AC, 12 V, USB and light switches, charging settings. The 2026 F1800, the F7200, the FBP1200 and the AFERIY PS240 use other protocols.',
  ),
  experimental: true,
  links: {
    ble: {
      profiles: [FOSSIBOT_BLE_PROFILE],
      namePrefixes: ['FOSSIBOT', 'AFERIY', 'POWER'],
    },
  },
  create: (ctx) => new FossibotDriver(fossibotDefinition, ctx),
  demo: { name: 'Fossibot F2400 (demo)', chunkSize: 20, create: (link) => createFossibotSimulator(link) },
};
