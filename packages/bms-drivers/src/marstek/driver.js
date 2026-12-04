import { BaseDriver, alarm, buildSchema, field, fieldMap, msg } from '@ubms/bms-core';
import { FrameChannel, sleep } from '@ubms/transport';
import {
  CMD,
  createAssembler,
  decodeBms,
  decodeDeviceInfo,
  decodeRuntime,
  describe,
  encodeBackup,
  encodeBmsRequest,
  encodeChargeLimit,
  encodeDepthOfDischarge,
  encodeDischargeLimit,
  encodeInfoRequest,
  encodeLed,
  encodeRuntimeRequest,
  encodeWorkMode,
  parseFrame,
} from './protocol.js';
import { createMarstekSimulator } from './simulator.js';

/**
 * Driver of Marstek Venus home batteries over Bluetooth LE (docs/protocols/marstek.md, "spec"
 * below): Venus E (v1/v2 and 3.0), Venus A and Venus D. No encryption and no account; the battery
 * answers requests on service FF00 (write FF01, notify FF02).
 *
 * Each poll reads the runtime info (0x03) and the BMS data (0x14). Writes are whitelisted
 * commands (spec 8) confirmed by reading the runtime info again: the sources document no
 * acknowledgement besides an echo.
 *
 * @typedef {import('@ubms/bms-core/driver').DriverDefinition} DriverDefinition
 * @typedef {import('@ubms/bms-core/driver').DriverContext} DriverContext
 * @typedef {import('@ubms/bms-core/model').BmsSnapshot} BmsSnapshot
 * @typedef {import('@ubms/bms-core/model').DeviceInfo} DeviceInfo
 * @typedef {import('@ubms/bms-core/model').ExtraValue} ExtraValue
 * @typedef {import('@ubms/bms-core/model').PowerPort} PowerPort
 * @typedef {import('@ubms/bms-core/model').TemperatureReading} TemperatureReading
 * @typedef {import('@ubms/bms-core/settings').SettingField} SettingField
 * @typedef {ReturnType<typeof decodeRuntime>} Runtime
 * @typedef {ReturnType<typeof decodeBms>} Bms
 */

export const MARSTEK_VENDOR = 'Marstek';

const NO_ANSWER = msg('No answer from the battery. It may be out of range or connected to another app.');
const NOT_APPLIED = msg('The battery did not take the new value');
const TIMEOUT_MS = 2500;
const WRITE_SETTLE_MS = 600;
const READBACK_TRIES = 6;
/** Nominal cell voltage of the LiFePO4 packs, for capacities in Ah. */
const NOMINAL_CELL_V = 3.2;

/** Models by advertised name and by the `type` of the device info (spec 1, 6). */
const MODELS = [
  { name: 'MST_ACCP', type: 'HMG', model: 'Venus E' },
  { name: 'MST_VNSE3', type: 'VNSE3', model: 'Venus E 3.0' },
  { name: 'MST_VNSA', type: 'VNSA', model: 'Venus A' },
  { name: 'MST_VNSD', type: 'VNSD', model: 'Venus D' },
];

/** @param {unknown} err */
const isTimeout = (err) => /** @type {any} */ (err)?.code === 'TIMEOUT';

/** @param {number | undefined} v */
const round1 = (v) => (v === undefined ? undefined : Math.round(v * 10) / 10);

/**
 * Model name from the advertised name or the device info type, or undefined.
 * @param {{ name?: string, type?: string }} hints
 */
export function marstekModel({ name, type }) {
  const t = (type ?? '').toUpperCase();
  const byType = t ? MODELS.find((m) => t.startsWith(m.type)) : undefined;
  if (byType) return byType.model;
  const n = (name ?? '').toUpperCase();
  return MODELS.find((m) => n.startsWith(m.name))?.model;
}

/**
 * Settings of one runtime layout (spec 5, 8). The power limits of the Venus E 3.0 have no command
 * in the sources and are read only.
 * @param {Runtime['layout']} layout
 * @param {{ model?: string, hasDepthOfDischarge?: boolean }} [opts]
 */
export function buildMarstekSchema(layout, { model, hasDepthOfDischarge = false } = {}) {
  const maxPower = model === 'Venus A' ? 1500 : 2500;
  /** @type {SettingField[]} */
  const fields = [
    field('switch.ac_output', {
      label: msg('Backup (EPS) output'),
      description: msg('The backup socket, which keeps working when the grid fails.'),
      meta: { kind: 'backup' },
    }),
    field('marstek.work_mode', {
      label: msg('Work mode'),
      group: 'station',
      type: 'enum',
      options: [
        { value: 0, label: msg('Self-consumption') },
        { value: 1, label: msg('Manual (time schedule)') },
        ...(layout === 'e12' ? [{ value: 5, label: msg('AI (economy)') }] : []),
      ],
      description: msg('Self-consumption follows the meter; manual follows the time schedule set in the Marstek app.'),
      meta: { kind: 'workMode' },
    }),
    field('marstek.charge_power_limit', {
      label: msg('Charge power limit'),
      group: 'station',
      unit: 'W',
      decimals: 0,
      min: 0,
      max: maxPower,
      step: 50,
      readOnly: layout === 'e3',
      meta: { kind: 'chargeLimit' },
    }),
    field('marstek.discharge_power_limit', {
      label: msg('Discharge power limit'),
      group: 'station',
      unit: 'W',
      decimals: 0,
      min: 0,
      max: maxPower,
      step: 50,
      readOnly: layout === 'e3',
      meta: { kind: 'dischargeLimit' },
    }),
  ];
  if (hasDepthOfDischarge) {
    fields.push(
      field('marstek.depth_of_discharge', {
        label: msg('Depth of discharge'),
        group: 'station',
        unit: '%',
        decimals: 0,
        min: 30,
        max: layout === 'e12' ? 90 : 88,
        step: 1,
        description: msg('Share of the capacity the battery may use: 80 % keeps 20 % in reserve.'),
        meta: { kind: 'dod' },
      }),
    );
  }
  if (layout === 'ad' || layout === 'e3') fields.push(field('marstek.led', { label: msg('LED'), group: 'station', type: 'boolean', meta: { kind: 'led' } }));
  return buildSchema(fields);
}

/**
 * Value of a setting in the runtime info.
 * @param {string} kind
 * @param {Runtime} rt
 */
export function settingValue(kind, rt) {
  if (kind === 'backup') return rt.backupOn;
  if (kind === 'workMode') return rt.workMode;
  if (kind === 'chargeLimit') return rt.chargeLimit;
  if (kind === 'dischargeLimit') return rt.dischargeLimit;
  if (kind === 'dod') return rt.depthOfDischarge;
  if (kind === 'led') return rt.ledOn;
  return undefined;
}

/**
 * Command frame of a setting (spec 8).
 * @param {string} kind
 * @param {number | boolean} value
 */
export function commandFrame(kind, value) {
  const n = Math.round(Number(value));
  if (kind === 'backup') return encodeBackup(!!value);
  if (kind === 'workMode') return encodeWorkMode(n);
  if (kind === 'chargeLimit') return encodeChargeLimit(n);
  if (kind === 'dischargeLimit') return encodeDischargeLimit(n);
  if (kind === 'dod') return encodeDepthOfDischarge(n);
  if (kind === 'led') return encodeLed(!!value);
  throw new Error(msg('Unknown setting'));
}

const SOLAR_LABELS = [msg('Solar input 1'), msg('Solar input 2'), msg('Solar input 3'), msg('Solar input 4')];

/**
 * Snapshot from the runtime info and the BMS data (spec 5, 7).
 * @param {Runtime | null} rt
 * @param {Bms | null} bms
 * @returns {Omit<BmsSnapshot, 'timestamp'>}
 */
export function marstekSnapshot(rt, bms) {
  /** @type {PowerPort[]} */
  const ports = [];
  /** @type {Omit<BmsSnapshot, 'timestamp'>} */
  const snap = { ports, alarms: [] };
  if (rt) {
    const ac = rt.acPower;
    // The inverter power is negative while the battery charges from the grid (spec 5).
    if (ac !== undefined) {
      ports.push({ id: 'ac_in', label: msg('AC input (grid)'), direction: 'in', power: Math.max(0, -ac) });
      ports.push({ id: 'ac_out', label: msg('AC output (grid)'), direction: 'out', power: Math.max(0, ac) });
    }
    for (const m of rt.mppt ?? []) {
      if (m.on || m.power) ports.push({ id: `solar${m.index}_in`, label: SOLAR_LABELS[m.index - 1], direction: 'in', power: round1(m.power ?? 0) });
    }
    ports.push({ id: 'backup_out', label: msg('Backup (EPS) output'), direction: 'out', power: Math.max(0, rt.backupPower ?? 0), ...(rt.backupOn !== undefined ? { on: rt.backupOn } : {}) });
    if (rt.backupOn !== undefined) snap.switches = { acOutput: rt.backupOn };
  }
  const soc = bms?.soc ?? rt?.soc;
  if (soc !== undefined && soc >= 0 && soc <= 100) snap.soc = soc;
  if (bms) {
    if (bms.soh !== undefined) snap.soh = bms.soh;
    if (bms.voltage !== undefined && bms.voltage > 5) snap.voltage = bms.voltage;
    if (bms.cells.length) snap.cells = bms.cells;
    // The sign of the BMS current is not documented (spec 7): its direction comes from the
    // battery power, or from the inverter and backup power, when they show a clear flow.
    const flow = rt?.batteryPower ?? (rt?.acPower !== undefined ? -rt.acPower - (rt.backupPower ?? 0) : undefined);
    let current = bms.current;
    if (current !== undefined && flow !== undefined && Math.abs(flow) >= 20) current = Math.sign(flow) * Math.abs(current);
    if (current !== undefined && Math.abs(current) < 500) snap.current = current;
    if (rt?.batteryPower !== undefined) snap.power = rt.batteryPower;
    else if (snap.voltage !== undefined && snap.current !== undefined) snap.power = Math.round(snap.voltage * snap.current * 10) / 10;
    const nominalV = bms.cells.length ? bms.cells.length * NOMINAL_CELL_V : undefined;
    if (nominalV && bms.designWh) snap.capacityNominal = Math.round((bms.designWh / nominalV) * 10) / 10;
    if (nominalV && rt?.remainingWh !== undefined) snap.capacityRemaining = Math.round((rt.remainingWh / nominalV) * 10) / 10;
    /** @type {TemperatureReading[]} */
    const temps = [];
    if (bms.temperature !== undefined) temps.push({ id: 'battery', label: msg('Battery'), value: bms.temperature, kind: 'cell' });
    if (bms.mosTemperature !== undefined) temps.push({ id: 'mos', label: msg('MOSFET'), value: bms.mosTemperature, kind: 'mos' });
    bms.sensors.forEach((t, i) => {
      if (t !== undefined && t > -40 && t < 120) temps.push({ id: `t${i + 1}`, label: [msg('Cell sensor 1'), msg('Cell sensor 2'), msg('Cell sensor 3'), msg('Cell sensor 4')][i], value: t, kind: 'cell' });
    });
    if (temps.length) snap.temperatures = temps;
  } else if (rt?.batteryPower !== undefined) {
    snap.power = rt.batteryPower;
  }
  /** @type {Record<string, ExtraValue>} */
  const extra = {};
  if (rt?.remainingWh !== undefined) extra.remainingEnergy = { label: msg('Remaining energy'), value: rt.remainingWh / 1000, unit: 'kWh', decimals: 2 };
  if (bms?.designWh) extra.designEnergy = { label: msg('Design capacity'), value: bms.designWh / 1000, unit: 'kWh', decimals: 2 };
  if (rt?.gridPower !== undefined) extra.gridPower = { label: msg('Grid power'), value: rt.gridPower, unit: 'W', decimals: 0, chart: true };
  if (rt?.chargedTodayWh !== undefined) extra.chargedToday = { label: msg('Charged today'), value: rt.chargedTodayWh / 1000, unit: 'kWh', decimals: 2 };
  if (rt?.dischargedTodayWh !== undefined) extra.dischargedToday = { label: msg('Discharged today'), value: rt.dischargedTodayWh / 1000, unit: 'kWh', decimals: 2 };
  if (rt?.chargedTotalWh !== undefined) extra.chargedTotal = { label: msg('Charged in total'), value: rt.chargedTotalWh / 1000, unit: 'kWh', decimals: 1 };
  if (rt?.dischargedTotalWh !== undefined) extra.dischargedTotal = { label: msg('Discharged in total'), value: rt.dischargedTotalWh / 1000, unit: 'kWh', decimals: 1 };
  if (rt?.ctConnected !== undefined) extra.ctConnected = { label: msg('Smart meter connected'), value: rt.ctConnected };
  if (bms?.errorCode) {
    extra.errorCode = { label: msg('Error code'), value: bms.errorCode, decimals: 0 };
    snap.alarms?.push(alarm('marstek.error', { severity: 'warning', label: msg('The battery reports an error code'), source: `BMS error 0x${bms.errorCode.toString(16)}` }));
  }
  if (bms?.warningCode) {
    extra.warningCode = { label: msg('Warning code'), value: bms.warningCode, decimals: 0 };
    snap.alarms?.push(alarm('marstek.warning', { severity: 'info', label: msg('The battery reports a warning code'), source: `BMS warning 0x${bms.warningCode.toString(16)}` }));
  }
  if (Object.keys(extra).length) snap.extra = extra;
  return snap;
}

export class MarstekDriver extends BaseDriver {
  /**
   * @param {DriverDefinition} definition
   * @param {DriverContext} ctx
   */
  constructor(definition, ctx) {
    super(definition, ctx);
    this.channel = new FrameChannel(ctx.link, {
      createAssembler: (h) => createAssembler(h),
      describe: (f) => describe(f),
      log: ctx.log,
    }).start();
    /** @type {Runtime | null} */
    this.runtime = null;
    /** @type {Bms | null} */
    this.bms = null;
    /** @type {string | undefined} */
    this.model = marstekModel({ name: ctx.link?.name });
  }

  /** @returns {import('@ubms/bms-core/driver').DriverCapabilities} */
  get capabilities() {
    return { settings: true, writeSettings: true, streaming: false, pollIntervalMs: 2000, minPollIntervalMs: 1000 };
  }

  getSettingsSchema() {
    const layout = this.runtime?.layout ?? 'e12';
    return buildMarstekSchema(layout, { model: this.model, hasDepthOfDischarge: this.runtime?.depthOfDischarge !== undefined });
  }

  /**
   * One request and its answer, matched by the command id. Only call inside `this.channel.exclusive()`.
   * @param {Uint8Array} bytes
   * @param {{ timeout?: number, retries?: number }} [opts]
   */
  async #request(bytes, { timeout = TIMEOUT_MS, retries = 0 } = {}) {
    const cmd = bytes[3];
    const f = await this.channel.requestUnqueued(bytes, {
      match: (r) => parseFrame(r)?.cmd === cmd,
      timeout,
      retries,
      name: describe(bytes).name,
    });
    return /** @type {{ cmd: number, payload: Uint8Array }} */ (parseFrame(f));
  }

  /** @param {{ retries?: number, timeout?: number }} [opts] */
  async #readRuntime(opts) {
    const { payload } = await this.#request(encodeRuntimeRequest(), opts);
    this.runtime = decodeRuntime(payload);
    return this.runtime;
  }

  /**
   * Read only probe: one runtime info request, accepted for a battery sized answer (spec 4).
   * The CT002 meter answers 0x03 with a short payload and is not taken.
   * @param {{ timeout?: number }} [opts]
   */
  async probe({ timeout = TIMEOUT_MS } = {}) {
    return this.channel.exclusive(async () => {
      /** @type {Runtime} */
      let rt;
      try {
        rt = await this.#readRuntime({ timeout: Math.max(800, Math.min(timeout, TIMEOUT_MS)) });
      } catch (err) {
        if (!isTimeout(err)) this.log?.warn(`Marstek probe: ${err instanceof Error ? err.message : err}`, { source: this.definition.id });
        return null;
      }
      if (rt.layout === 'unknown' || rt.soc === undefined || rt.soc > 100) {
        this.log?.event(`Marstek probe: not a Venus runtime answer (layout ${rt.layout}, SOC ${rt.soc})`);
        return null;
      }
      const info = this.publishInfo({ vendor: MARSTEK_VENDOR, protocol: 'Marstek Venus BLE', ...(this.model ? { model: this.model } : {}) });
      this.log?.event(`Marstek battery, layout ${rt.layout}, SOC ${rt.soc} %`);
      return { variant: rt.layout, confidence: 0.9, info };
    });
  }

  async poll() {
    const snap = await this.channel.exclusive(async () => {
      try {
        await this.#readRuntime({ retries: 1 });
      } catch (err) {
        if (isTimeout(err)) throw new Error(NO_ANSWER);
        throw err;
      }
      try {
        this.bms = decodeBms((await this.#request(encodeBmsRequest(), { retries: 1 })).payload);
      } catch (err) {
        // Runtime info alone still gives the powers and the state of charge.
        if (!isTimeout(err)) throw err;
        this.log?.debug('Marstek: no BMS data answer', { source: this.definition.id });
      }
      return marstekSnapshot(this.runtime, this.bms);
    });
    this.publish(snap);
  }

  async readInfo() {
    const info = await this.channel.exclusive(async () => {
      try {
        return decodeDeviceInfo((await this.#request(encodeInfoRequest(), { timeout: 2000 })).payload);
      } catch {
        return null;
      }
    });
    /** @type {DeviceInfo} */
    const out = { vendor: MARSTEK_VENDOR, protocol: 'Marstek Venus BLE' };
    const model = marstekModel({ name: this.link?.name, type: info?.type });
    if (model) {
      this.model = model;
      out.model = model;
    }
    if (info?.dev_ver) out.softwareVersion = info.dev_ver;
    /** @type {Record<string, ExtraValue>} */
    const extra = {};
    if (info?.type) extra.deviceType = { label: msg('Device type'), value: info.type };
    if (info?.bms_ver) extra.bmsVersion = { label: msg('BMS firmware'), value: info.bms_ver };
    if (info?.inv_ver) extra.inverterVersion = { label: msg('Inverter firmware'), value: info.inv_ver };
    const comm = info?.fc_ver ?? this.runtime?.commFirmware;
    if (comm) extra.commVersion = { label: msg('Communication module firmware'), value: comm };
    if (Object.keys(extra).length) out.extra = extra;
    return this.publishInfo(out);
  }

  async readSettings() {
    const rt = await this.channel.exclusive(async () => {
      try {
        return await this.#readRuntime({ retries: 1 });
      } catch (err) {
        if (isTimeout(err)) throw new Error(NO_ANSWER);
        throw err;
      }
    });
    /** @type {Record<string, any>} */
    const out = {};
    for (const f of fieldMap(this.getSettingsSchema()).values()) {
      const v = settingValue(f.meta?.kind, rt);
      if (v !== undefined) out[f.id] = v;
    }
    return out;
  }

  /**
   * Send one whitelisted command (spec 8), then read the runtime info until the value shows.
   * @param {string} id
   * @param {any} value
   */
  async writeSetting(id, value) {
    const f = fieldMap(this.getSettingsSchema()).get(id);
    if (!f) throw new Error(msg('Unknown setting'));
    if (f.readOnly) throw new Error(msg('This value is read only'));
    const kind = /** @type {string} */ (f.meta.kind);
    const want = f.type === 'boolean' ? !!value : Math.round(Number(value));
    if (typeof want === 'number' && (!Number.isFinite(want) || want < (f.min ?? 0) || want > (f.max ?? 0xffff))) throw new Error(msg('Invalid value'));
    if (f.options && !f.options.some((o) => o.value === want)) throw new Error(msg('Invalid value'));
    const bytes = commandFrame(kind, want);
    await this.channel.exclusive(async () => {
      try {
        // The battery echoes some commands (spec 8); the read-back below decides.
        await this.#request(bytes, { timeout: 1200 });
      } catch (err) {
        if (!isTimeout(err)) throw err;
      }
      /** @type {any} */
      let now;
      for (let i = 0; i < READBACK_TRIES; i++) {
        await sleep(WRITE_SETTLE_MS);
        try {
          now = settingValue(kind, await this.#readRuntime());
        } catch (err) {
          if (!isTimeout(err)) throw err;
          continue;
        }
        if (now === want) return;
      }
      this.log?.warn(`Marstek: ${id} = ${want} not confirmed, the runtime info shows ${now}`, { source: this.definition.id });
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
 * GATT profile (spec 2): service FF00 with write FF01 and notify FF02. JBD, KS and BLUETTI use the
 * same service with the two characteristics the other way round.
 */
export const MARSTEK_BLE_PROFILE = Object.freeze({
  id: 'marstek-ff00',
  label: 'FF00 (FF02/FF01)',
  service: 0xff00,
  notify: 0xff02,
  write: 0xff01,
  writeMode: /** @type {const} */ ('auto'),
  chunkSize: 20,
});

/** @type {import('../index.js').DriverDefinitionWithDemo} */
export const marstekDefinition = {
  id: 'marstek-ble',
  family: 'marstek',
  vendor: MARSTEK_VENDOR,
  protocol: 'Marstek Venus BLE',
  deviceType: 'powerstation',
  description: msg(
    'Marstek Venus home batteries (Venus E, Venus E 3.0, Venus A, Venus D) over Bluetooth: grid and backup power, state of charge, 16 cell voltages and temperatures from the BMS, backup output, work mode, power limits and depth of discharge.',
  ),
  experimental: true,
  links: {
    ble: {
      profiles: [MARSTEK_BLE_PROFILE],
      namePrefixes: ['MST_'],
    },
  },
  create: (ctx) => new MarstekDriver(marstekDefinition, ctx),
  demo: { name: 'Marstek Venus E (demo)', chunkSize: 20, create: (link) => createMarstekSimulator(link) },
};

export { CMD };
