import { BaseDriver, alarm, buildSchema, field, fieldMap, msg } from '@ubms/bms-core';
import { FrameChannel, hex, sleep } from '@ubms/transport';
import { keyMaterial } from '../common/key-files.js';
import { BluettiCipher, createSessionAssembler } from './encryption.js';
import { LOCAL_AES_KEY, PRIVATE_KEY_L1, PUBLIC_KEY_K2 } from './keys.js';
import { CAPACITY_WH, NAME_PATTERN, NAME_PREFIXES, boolRegister, layoutOf, modelFromName, switchesOf } from './models.js';
import { FN, KEX, decodeSerial, decodeText, decodeVersion, describe, encodeRead, encodeWrite, isChallenge, isException, isKex, registersOf, u16 } from './protocol.js';
import { createBluettiSimulator } from './simulator.js';

/**
 * Driver of the BLUETTI power stations over Bluetooth LE (docs/protocols/bluetti.md, "spec"
 * below): Modbus RTU through service FF00 (notify FF01, write FF02).
 *
 * Both register layouts are covered: V1 (AC200PL, AC200L, AC200M, AC300, AC500, EB3A, EP500,
 * EP500P) and V2 (AC180, AC70, AC2A, EL30V2 and others). The probe reads the device type of V2 at
 * register 110 first, then of V1 at register 10 (spec 3.4). Units that wrap Modbus in the
 * encrypted layer (spec 4) are recognised by their challenge: the driver runs the handshake
 * (encryption.js) and then reads them through the same register plan. The encrypted path follows
 * the sources of spec 4 and is not tested on hardware yet.
 *
 * Confirmed on a real AC200PL by the sources: registers 36 to 39 (powers), 43 (SOC), 70 (output
 * mode), 3007 and 3008 (AC and DC output switches). The other values come from drivers of the
 * AC200PL or its V1 siblings and are marked in the code; the input voltage and current are shown
 * only when they agree with the input power, because their scale differs between sources
 * (spec 7, items 1 to 4).
 *
 * @typedef {import('@ubms/bms-core/driver').DriverDefinition} DriverDefinition
 * @typedef {import('@ubms/bms-core/driver').DriverContext} DriverContext
 * @typedef {import('@ubms/bms-core/model').BmsSnapshot} BmsSnapshot
 * @typedef {import('@ubms/bms-core/model').DeviceInfo} DeviceInfo
 * @typedef {import('@ubms/bms-core/model').ExtraValue} ExtraValue
 * @typedef {import('@ubms/bms-core/model').PowerPort} PowerPort
 * @typedef {import('./models.js').SwitchMap} SwitchMap
 *
 * @typedef {Object} BluettiValues raw readings in engineering units; absent when not read
 * @property {number} [soc] %
 * @property {number} [acIn] W
 * @property {number} [dcIn] W
 * @property {number} [acOut] W
 * @property {number} [dcOut] W
 * @property {boolean} [acSet] AC output switch (set point)
 * @property {boolean} [dcSet] DC output switch (set point)
 * @property {boolean} [acOn] AC output state (V1 register 48)
 * @property {boolean} [dcOn] DC output state (V1 register 49)
 * @property {number} [outputMode] V1 register 70
 * @property {number} [acOutVoltage] V
 * @property {number} [acOutFrequency] Hz
 * @property {number} [dcInVoltage] V
 * @property {number} [dcInCurrent] A
 * @property {number} [acInVoltage] V
 * @property {number} [acInCurrent] A
 */

export const BLUETTI_VENDOR = 'BLUETTI';

/**
 * Variants: the register layout, plain or through the encrypted layer (spec 3); ENCRYPTED is a unit
 * whose encrypted session did not open or that did not report a known device type.
 */
export const VARIANT = Object.freeze({
  V1: 'BLUETTI V1',
  V2: 'BLUETTI V2',
  V1_ENCRYPTED: 'BLUETTI V1, encrypted',
  V2_ENCRYPTED: 'BLUETTI V2, encrypted',
  ENCRYPTED: 'BLUETTI (encrypted)',
});

const NO_ANSWER = msg('No answer from the power station. It may be out of range or connected to another app.');
const REFUSED = msg('The power station refused the value');
const NOT_APPLIED = msg('The power station did not take the new value');
const NO_SESSION = msg('The power station did not open the encrypted Bluetooth session. Reconnect to try again. If it keeps failing, its firmware may use keys that ubms does not know.');
const UNKNOWN_TYPE = msg('The encrypted session is open, but the power station did not report a known model.');

const AC_INPUT = msg('AC input');
const DC_INPUT = msg('Solar / DC input');
const AC_OUTPUT = msg('AC output');
const DC_OUTPUT = msg('DC output (12 V, USB)');

/** Output modes of V1 register 70 (spec 5.10). */
const OUTPUT_MODES = /** @type {Record<number, string>} */ ({
  0: msg('Stopped'),
  1: msg('Inverter'),
  2: msg('Bypass C'),
  3: msg('Bypass D'),
  4: msg('Load matching'),
});

/** Answer time per request (spec 2.5 uses 5 s; Bluetooth answers usually come within 0.5 s). */
const TIMEOUT_MS = 3000;
/** Wait for the effect of a switch write before reading it back (spec 5.5: 1 s on an AC200PL). */
const WRITE_SETTLE_MS = 1000;
const READBACK_TRIES = 4;
const READBACK_PAUSE_MS = 1500;
/** Wait for each answer of the unit during the encrypted handshake (spec 4.5: 15 to 20 s in all). */
const HANDSHAKE_STEP_MS = 5000;
/** An optional read that fails this often in a row is dropped for the connection. */
const OPTIONAL_FAILURES = 3;
/** Input power above which voltage and current must agree with it to be shown (W). */
const CHECK_POWER = 20;

/** @param {unknown} err */
const errorText = (err) => (err instanceof Error ? err.message : String(err));
/** @param {unknown} err */
const isTimeout = (err) => /** @type {any} */ (err)?.code === 'TIMEOUT';
/** @param {number} v @param {number} lo @param {number} hi */
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
/** @param {number | undefined} v @param {number} lo @param {number} hi */
const within = (v, lo, hi) => (v !== undefined && Number.isFinite(v) && v >= lo && v <= hi ? v : undefined);

class ModbusException extends Error {
  /** @param {number} code */
  constructor(code) {
    super(`Modbus exception ${code}`);
    this.code = code;
  }
}

/** The unit sent an encryption challenge instead of an answer (spec 3.4, 4.5 step 1). */
class ChallengeSeen extends Error {
  constructor() {
    super('BLUETTI: the unit sent an encryption challenge');
  }
}

/**
 * Model and layout of a device type text read at register 110 (V2, byte swapped) or 10 (V1). A
 * known model must belong to the layout that was read; an unknown text that looks like a BLUETTI
 * type (AC200P, AC200MAX) is accepted for that layout.
 * @param {string | null} text
 * @param {1 | 2} layout
 * @returns {string | null}
 */
export function modelFromType(text, layout) {
  if (!text) return null;
  const known = modelFromName(`${text}0`);
  if (known) return layoutOf(known) === layout ? known : null;
  return /^(AC|EB|EP|EL|AP|PR)\d{2,}[A-Z0-9]{0,6}$/.test(text) ? text : null;
}

/**
 * Hours until empty or full from the SOC and the power flow, when the capacity of the model is
 * known (an estimate: inverter losses are not included).
 * @param {string | null} model
 * @param {number | undefined} soc
 * @param {number} input W
 * @param {number} output W
 */
export function timeEstimate(model, soc, input, output) {
  const wh = model ? CAPACITY_WH[model] : undefined;
  if (!wh || soc === undefined) return {};
  const net = input - output;
  if (net < -5) return { timeToEmpty: ((soc / 100) * wh) / -net };
  if (net > 5 && soc < 100) return { timeToFull: (((100 - soc) / 100) * wh) / net };
  return {};
}

/**
 * Voltage and current of an input, only when they agree with its power (spec 7: the scales of
 * these registers differ between sources).
 * @param {number | undefined} power
 * @param {number | undefined} voltage
 * @param {number | undefined} current
 */
function checkedVI(power, voltage, current) {
  if (power === undefined || voltage === undefined || current === undefined || power <= CHECK_POWER) return {};
  const vi = voltage * current;
  return Math.abs(vi - power) <= Math.max(CHECK_POWER, power * 0.35) ? { voltage, current } : {};
}

/**
 * Snapshot of a power station from its readings.
 * @param {BluettiValues} v
 * @param {{ model?: string | null }} [opts]
 * @returns {Omit<BmsSnapshot, 'timestamp'>}
 */
export function bluettiSnapshot(v, { model = null } = {}) {
  /** @param {PowerPort} p */
  const clean = (p) => /** @type {PowerPort} */ (Object.fromEntries(Object.entries(p).filter(([, x]) => x !== undefined)));
  /** @type {PowerPort[]} */
  const ports = [
    clean({ id: 'ac_in', label: AC_INPUT, direction: 'in', power: v.acIn, ...checkedVI(v.acIn, v.acInVoltage, v.acInCurrent) }),
    clean({ id: 'solar_in', label: DC_INPUT, direction: 'in', power: v.dcIn, ...checkedVI(v.dcIn, v.dcInVoltage, v.dcInCurrent) }),
    clean({ id: 'ac_out', label: AC_OUTPUT, direction: 'out', power: v.acOut, voltage: within(v.acOutVoltage, 90, 260), on: v.acOn ?? v.acSet }),
    clean({ id: 'dc_out', label: DC_OUTPUT, direction: 'out', power: v.dcOut, on: v.dcOn ?? v.dcSet }),
  ];
  /** @type {Omit<BmsSnapshot, 'timestamp'>} */
  const snap = { ports, alarms: [] };
  if (v.soc !== undefined) snap.soc = v.soc;
  /** @type {Record<string, boolean>} */
  const switches = {};
  if (v.acSet !== undefined) switches.acOutput = v.acSet;
  if (v.dcSet !== undefined) switches.dcOutput = v.dcSet;
  if (Object.keys(switches).length) snap.switches = switches;
  /** @type {Record<string, ExtraValue>} */
  const extra = {};
  if (v.outputMode !== undefined) extra.outputMode = { label: msg('Inverter mode'), value: OUTPUT_MODES[v.outputMode] ?? String(v.outputMode) };
  const hz = within(v.acOutFrequency, 45, 65);
  if (hz !== undefined) extra.acFrequency = { label: msg('AC output frequency'), value: hz, unit: 'Hz', decimals: 1 };
  if (Object.keys(extra).length) snap.extra = extra;
  Object.assign(snap, timeEstimate(model, v.soc, (v.acIn ?? 0) + (v.dcIn ?? 0), (v.acOut ?? 0) + (v.dcOut ?? 0)));
  return snap;
}

/**
 * One register read of the poll plan.
 * @typedef {{ start: number, count: number, optional?: boolean, apply: (regs: number[], v: BluettiValues) => void }} PlannedRead
 */

/**
 * Poll plan of a layout (spec 5.6, 5.8).
 * @param {1 | 2} layout
 * @param {SwitchMap} switches
 * @returns {PlannedRead[]}
 */
export function pollPlan(layout, switches) {
  /** @param {import('./models.js').SwitchRegister | undefined} sw @param {'acSet'|'dcSet'} key @returns {PlannedRead[]} */
  const switchRead = (sw, key) =>
    sw ? [{ start: sw.register, count: 1, optional: true, apply: (r, v) => void (v[key] = (sw.isOn ?? boolRegister)(r[0])) }] : [];
  if (layout === 1) {
    return [
      // 36..43: powers and SOC, confirmed on a real AC200PL (spec 5.3).
      {
        start: 36,
        count: 8,
        apply: (r, v) => {
          v.dcIn = r[0];
          v.acIn = r[1];
          v.acOut = r[2];
          v.dcOut = r[3];
          if (r[7] <= 100) v.soc = r[7];
        },
      },
      // 48, 49: output state, confirmed on an AC200L (48); documented for the AC200M (spec 5.3).
      {
        start: 48,
        count: 2,
        optional: true,
        apply: (r, v) => {
          v.acOn = boolRegister(r[0]);
          v.dcOn = boolRegister(r[1]);
        },
      },
      // 70: output mode (real AC200PL); 71 inverter voltage in V and 74 frequency in 0.1 Hz from
      // the AC200PL driver of bluetti-bt-lib, not confirmed on hardware (spec 5.3).
      {
        start: 70,
        count: 5,
        optional: true,
        apply: (r, v) => {
          v.outputMode = r[0];
          v.acOutVoltage = r[1];
          v.acOutFrequency = r[4] / 10;
        },
      },
      // 86 DC input voltage (0.1 V) and 88 current (0.01 A): scale disputed (spec 7 item 1), so the
      // snapshot shows them only when they agree with the input power.
      {
        start: 86,
        count: 3,
        optional: true,
        apply: (r, v) => {
          v.dcInVoltage = r[0] / 10;
          v.dcInCurrent = r[2] / 100;
        },
      },
      // 3007 AC, 3008 DC output switches (real AC200PL, spec 5.5).
      {
        start: 3007,
        count: 2,
        apply: (r, v) => {
          v.acSet = boolRegister(r[0]);
          v.dcSet = boolRegister(r[1]);
        },
      },
    ];
  }
  return [
    // 102 SOC (spec 5.8).
    { start: 102, count: 1, apply: (r, v) => void (r[0] <= 100 && (v.soc = r[0])) },
    // 140 DC output, 142 AC output, 144 DC input, 146 AC input: low words of 32 bit values (spec 5.8).
    {
      start: 140,
      count: 7,
      apply: (r, v) => {
        v.dcOut = r[0];
        v.acOut = r[2];
        v.dcIn = r[4];
        v.acIn = r[6];
      },
    },
    ...switchRead(switches.ac, 'acSet'),
    ...switchRead(switches.dc, 'dcSet'),
    // 1213/1214 DC input and 1314/1315 AC input voltage and current, 0.1 V and 0.1 A (AC180
    // driver of bluetti-bt-lib, spec 5.8); some units refuse reads inside a block, so optional.
    {
      start: 1213,
      count: 2,
      optional: true,
      apply: (r, v) => {
        v.dcInVoltage = r[0] / 10;
        v.dcInCurrent = r[1] / 10;
      },
    },
    {
      start: 1314,
      count: 2,
      optional: true,
      apply: (r, v) => {
        v.acInVoltage = r[0] / 10;
        v.acInCurrent = r[1] / 10;
      },
    },
  ];
}

export class BluettiDriver extends BaseDriver {
  /**
   * @param {DriverDefinition} definition
   * @param {DriverContext} ctx
   */
  constructor(definition, ctx) {
    super(definition, ctx);
    this.options = ctx.options ?? {};
    /** Envelopes and keys of the encrypted layer; stays in the plain phase on other units. */
    this.cipher = new BluettiCipher();
    this.channel = new FrameChannel(ctx.link, {
      createAssembler: (h) => createSessionAssembler(this.cipher, h),
      describe: (f) => describe(f, 'rx'),
      log: ctx.log,
    }).start();
    /** Set when the unit sent the challenge of the encrypted layer (spec 3.4). */
    this.encrypted = false;
    /** The last challenge frame, and how many came; a handshake uses the last one. */
    /** @type {Uint8Array | null} */
    this.challenge = null;
    this.challenges = 0;
    /** Value of `challenges` at the last handshake: a retry needs a new challenge. */
    this.handshakeAt = -1;
    this.offFrame = this.channel.on('frame', (/** @type {Uint8Array} */ f) => {
      if (!isChallenge(f)) return;
      if (!this.encrypted) {
        this.encrypted = true;
        this.log?.event('BLUETTI: the unit sent an encryption challenge (spec 4.5)');
      }
      if (this.cipher.ready) {
        this.log?.warn('BLUETTI: the unit started a new handshake, the encrypted session is closed', { source: this.definition.id });
        this.cipher.reset();
      }
      this.challenge = f;
      this.challenges++;
    });
    /** @type {1 | 2 | null} */
    this.layout = null;
    /** @type {string | null} */
    this.model = null;
    /** @type {SwitchMap} */
    this.switchMap = {};
    /** @type {PlannedRead[]} */
    this.plan = [];
    /** Failures in a row of the optional reads, by start register. @type {Map<number, number>} */
    this.optionalFailures = new Map();
    /** Optional reads dropped for this connection. @type {Set<number>} */
    this.dropped = new Set();
    /** @type {BluettiValues} */
    this.values = {};
    this.schema = buildSchema([]);
    this.fields = fieldMap(this.schema);
  }

  /** @returns {import('@ubms/bms-core/driver').DriverCapabilities} */
  get capabilities() {
    const writable = !!(this.switchMap.ac?.writable || this.switchMap.dc?.writable);
    return { settings: this.layout !== null, writeSettings: writable, streaming: false, pollIntervalMs: 3000, minPollIntervalMs: 2000 };
  }

  getSettingsSchema() {
    return this.schema;
  }

  /**
   * Read registers. Only call inside `this.channel.exclusive()`.
   * @param {number} start
   * @param {number} count
   * @param {{ timeout?: number, retries?: number }} [opts]
   * @returns {Promise<number[]>}
   */
  async #read(start, count, { timeout = TIMEOUT_MS, retries = 0 } = {}) {
    const f = await this.#request(encodeRead(start, count), {
      match: (r) => (r[1] === FN.READ && r[2] === 2 * count) || (isException(r) && (r[1] & 0x7f) === FN.READ),
      timeout,
      retries,
    });
    if (isException(f)) throw new ModbusException(f[2]);
    return registersOf(f);
  }

  /**
   * Send a Modbus request, in an envelope once the encrypted session is open (spec 4.6), and wait
   * for the answer. A challenge instead of an answer means the unit encrypts (probe) or started
   * a new handshake: with a known layout the handshake runs again and the request is repeated
   * once. Only call inside `this.channel.exclusive()`.
   * @param {Uint8Array} bytes plaintext Modbus request
   * @param {{ match: (f: Uint8Array) => boolean, timeout?: number, retries?: number }} opts
   * @param {boolean} [again] the request may be repeated after a new handshake
   * @returns {Promise<Uint8Array>} the plaintext answer
   */
  async #request(bytes, { match, timeout = TIMEOUT_MS, retries = 0 }, again = true) {
    const d = describe(bytes, 'tx');
    const sealed = this.cipher.ready;
    const f = await this.channel.requestUnqueued(this.cipher.seal(bytes), {
      match: (r) => isChallenge(r) || (!isKex(r) && match(r)),
      timeout,
      retries,
      name: sealed ? `${d?.name ?? 'Request'} (encrypted)` : d?.name,
      decode: sealed ? () => ({ plain: hex(bytes), ...d?.decode?.() }) : d?.decode,
    });
    if (!isChallenge(f)) return f;
    if (!again || !this.layout || !this.encrypted) throw new ChallengeSeen();
    await this.#handshake();
    return this.#request(bytes, { match, timeout, retries }, false);
  }

  /**
   * Key material of the handshake: connection options (tests), a key file of the desktop app
   * (docs/key-files.md), else the copy built into the driver (spec 4.2).
   * @returns {import('./encryption.js').BluettiKeys}
   */
  #keys() {
    const o = this.options;
    return {
      localKey: o.bluettiLocalKey ?? keyMaterial('bluetti.localKey') ?? LOCAL_AES_KEY,
      signingKey: o.bluettiSigningKey ?? keyMaterial('bluetti.signingKey') ?? PRIVATE_KEY_L1,
      deviceKey: o.bluettiDeviceKey ?? keyMaterial('bluetti.deviceKey') ?? PUBLIC_KEY_K2,
    };
  }

  /**
   * The handshake of the encrypted layer with the last challenge (spec 4.5). Throws when a step
   * fails; the cipher is then back in the plain phase. Only call inside `this.channel.exclusive()`.
   */
  async #handshake() {
    const challenge = this.challenge;
    if (!challenge) throw new Error('BLUETTI: no encryption challenge to answer');
    this.handshakeAt = this.challenges;
    this.cipher.keys = this.#keys();
    try {
      // Steps 2 to 4: the answer, then "accepted" (plaintext) and the unit's signed key.
      const frames = await this.channel.requestManyUnqueued(this.cipher.answerChallenge(challenge), {
        match: (f) => isKex(f) && (f[2] === KEX.CHALLENGE_ACCEPTED || f[2] === KEX.DEVICE_KEY),
        until: (fs) => fs.some((f) => f[2] === KEX.DEVICE_KEY),
        timeout: HANDSHAKE_STEP_MS,
        partialOnTimeout: false,
        name: 'Challenge response',
      });
      const accepted = frames.find((f) => f[2] === KEX.CHALLENGE_ACCEPTED);
      if (accepted && !this.cipher.challengeAccepted(accepted)) throw new Error('BLUETTI: the unit refused the challenge response');
      // Steps 5 and 6: our signed key, then "accepted" in an envelope.
      const hostKey = this.cipher.acceptDeviceKey(/** @type {Uint8Array} */ (frames.find((f) => f[2] === KEX.DEVICE_KEY)));
      const done = await this.channel.requestUnqueued(hostKey, {
        match: (f) => isKex(f) && f[2] === KEX.KEY_ACCEPTED,
        timeout: HANDSHAKE_STEP_MS,
        name: 'Host public key',
      });
      this.cipher.finish(done);
    } catch (err) {
      this.cipher.reset();
      throw err;
    }
    this.log?.event('BLUETTI: encrypted session open (spec 4.5)');
  }

  /**
   * Opens the encrypted session again when it is closed and the unit sent a new challenge since the
   * last handshake. Only call inside `this.channel.exclusive()`.
   */
  async #ensureSession() {
    if (!this.encrypted || this.cipher.ready) return;
    if (this.challenges === this.handshakeAt) throw new Error(NO_SESSION);
    await this.#handshake();
  }

  /**
   * Set the layout and model, and build the poll plan and the settings schema.
   * @param {1 | 2} layout
   * @param {string} model
   */
  #configure(layout, model) {
    this.layout = layout;
    this.model = model;
    this.switchMap = switchesOf(model, layout);
    this.plan = pollPlan(layout, this.switchMap);
    const fields = [];
    if (this.switchMap.ac) fields.push(field('switch.ac_output', { readOnly: !this.switchMap.ac.writable, meta: { register: this.switchMap.ac.register } }));
    if (this.switchMap.dc) fields.push(field('switch.dc_output', { readOnly: !this.switchMap.dc.writable, meta: { register: this.switchMap.dc.register } }));
    this.schema = buildSchema(fields);
    this.fields = fieldMap(this.schema);
  }

  /**
   * Read only probe (spec 3.4): the device type of V2 (register 110, byte swapped), then of V1
   * (register 10). A unit that sends the challenge of the encrypted layer gets the handshake
   * first (no Modbus write, spec 4.5) and the same reads in envelopes; when the handshake fails,
   * it is still taken as an encrypted BLUETTI unit that cannot be read.
   * @param {{ timeout?: number }} [opts]
   */
  async probe({ timeout = 2500 } = {}) {
    const perTry = clamp(timeout / 2, 800, 2000);
    return this.channel.exclusive(async () => {
      if (!this.encrypted) {
        const found = await this.#detectLayout(perTry);
        if (found) return found;
      }
      if (!this.encrypted) {
        // The challenge comes right after the notifications are enabled and is repeated (spec
        // 4.5 step 1); give a late one a moment.
        try {
          await this.channel.waitFor(isChallenge, 800);
        } catch {
          return null;
        }
      }
      try {
        await this.#handshake();
      } catch (err) {
        this.log?.warn(`BLUETTI: the encrypted handshake failed: ${errorText(err)}`, { source: this.definition.id });
        return this.#encryptedUnit();
      }
      const found = await this.#detectLayout(perTry);
      if (found) return found;
      this.log?.warn('BLUETTI: the encrypted session is open, but no known device type was read', { source: this.definition.id });
      return this.#encryptedUnit();
    });
  }

  /**
   * Reads the device type of V2 (register 110, byte swapped), then of V1 (register 10), plain or
   * through the encrypted session (spec 3.4). Only call inside `this.channel.exclusive()`.
   * @param {number} perTry
   * @returns {Promise<import('@ubms/bms-core/driver').ProbeResult | false | null>} the result,
   *   false when no layout fits, null when the unit sent a challenge instead
   */
  async #detectLayout(perTry) {
    for (const [layout, start] of /** @type {const} */ ([
      [2, 110],
      [1, 10],
    ])) {
      /** @type {number[]} */
      let regs;
      try {
        regs = await this.#read(start, 6, { timeout: perTry });
      } catch (err) {
        if (err instanceof ChallengeSeen) return null;
        if (isTimeout(err) || err instanceof ModbusException) continue;
        this.log?.warn(`BLUETTI probe: ${errorText(err)}`, { source: this.definition.id });
        return false;
      }
      const text = decodeText(regs, { swapped: layout === 2 });
      const model = modelFromType(text, layout);
      if (!model) {
        if (text) this.log?.event(`BLUETTI probe: device type "${text}" at ${start} does not fit layout V${layout}`);
        continue;
      }
      this.#configure(layout, model);
      const encrypted = this.cipher.ready;
      const variant = layout === 1 ? (encrypted ? VARIANT.V1_ENCRYPTED : VARIANT.V1) : encrypted ? VARIANT.V2_ENCRYPTED : VARIANT.V2;
      this.setVariant(variant);
      const info = this.publishInfo({ vendor: BLUETTI_VENDOR, model, protocol: variant });
      this.log?.event(`BLUETTI ${model}, register layout V${layout}${encrypted ? ', encrypted' : ''}`);
      return { variant, confidence: 0.95, info };
    }
    return false;
  }

  /** Probe result of an encrypting unit that cannot be read (spec 4). */
  #encryptedUnit() {
    this.setVariant(VARIANT.ENCRYPTED);
    const info = this.publishInfo({ vendor: BLUETTI_VENDOR, model: 'BLUETTI', protocol: VARIANT.ENCRYPTED });
    return { variant: VARIANT.ENCRYPTED, confidence: 0.6, info };
  }

  async poll() {
    const snap = await this.channel.exclusive(async () => {
      try {
        await this.#ensureSession();
      } catch (err) {
        // Without a new challenge there was no new attempt: nothing new to log.
        if (errorText(err) !== NO_SESSION) this.log?.warn(`BLUETTI: ${errorText(err)}`, { source: this.definition.id });
        return { alarms: [alarm('bluetti.no_session', { severity: 'warning', label: NO_SESSION, source: 'ubms: encrypted handshake (spec 4.5)' })] };
      }
      if (!this.layout) {
        return { alarms: [alarm('bluetti.unknown_type', { severity: 'warning', label: UNKNOWN_TYPE, source: 'ubms: device type (spec 3.4)' })] };
      }
      /** @type {BluettiValues} */
      const v = {};
      for (const step of this.plan) {
        if (this.dropped.has(step.start)) continue;
        // A failed new handshake (#request) leaves no session for the remaining reads.
        if (this.encrypted && !this.cipher.ready) throw new Error(NO_SESSION);
        try {
          step.apply(await this.#read(step.start, step.count, { retries: step.optional ? 0 : 1 }), v);
          this.optionalFailures.delete(step.start);
        } catch (err) {
          if (!step.optional) {
            if (isTimeout(err)) throw new Error(NO_ANSWER);
            throw err;
          }
          const n = (this.optionalFailures.get(step.start) ?? 0) + 1;
          this.optionalFailures.set(step.start, n);
          // A refused register is not there on this model; a read that never answers is dropped
          // after a few polls, so it does not slow every poll down.
          if (err instanceof ModbusException || n >= OPTIONAL_FAILURES) {
            this.dropped.add(step.start);
            this.log?.event(`BLUETTI: registers ${step.start} x ${step.count} not available (${errorText(err)}), no longer read`);
          }
        }
      }
      this.values = v;
      return bluettiSnapshot(v, { model: this.model });
    });
    this.publish(snap);
  }

  async readInfo() {
    if (!this.layout) return this.lastInfo;
    const info = await this.channel.exclusive(async () => {
      await this.#ensureSession();
      /** @type {DeviceInfo} */
      const out = { vendor: BLUETTI_VENDOR, model: this.model ?? 'BLUETTI', protocol: this.variant };
      /**
       * @template T
       * @param {number} start @param {number} count @param {(r: number[]) => T}  parse
       * @returns {Promise<T | undefined>}
       */
      const optional = async (start, count, parse) => {
        try {
          return parse(await this.#read(start, count, { timeout: 1500 }));
        } catch (err) {
          this.log?.event(`BLUETTI: registers ${start} x ${count} not read (${errorText(err)})`);
          return undefined;
        }
      };
      // Serial number: 17 (V1) or 116 (V2), four registers, low word first (spec 5.2, 5.8).
      const serial = await optional(this.layout === 1 ? 17 : 116, 4, decodeSerial);
      if (serial && serial !== '0') out.serialNumber = serial;
      if (this.layout === 1) {
        // 23 ARM and 25 DSP firmware versions: documented for the AC200L and AC200M (spec 5.2).
        const versions = await optional(23, 4, (r) => [decodeVersion(r.slice(0, 2)), decodeVersion(r.slice(2, 4))]);
        if (versions) {
          out.softwareVersion = versions[0];
          out.extra = { dspVersion: { label: msg('DSP firmware version'), value: versions[1] } };
        }
      }
      return out;
    });
    return this.publishInfo(info);
  }

  async readSettings() {
    if (!this.layout) throw new Error(this.encrypted && !this.cipher.ready ? NO_SESSION : UNKNOWN_TYPE);
    return this.channel.exclusive(async () => {
      await this.#ensureSession();
      /** @type {Record<string, any>} */
      const out = {};
      for (const [id, sw] of /** @type {const} */ ([
        ['switch.ac_output', this.switchMap.ac],
        ['switch.dc_output', this.switchMap.dc],
      ])) {
        if (!sw) continue;
        try {
          const on = (sw.isOn ?? boolRegister)((await this.#read(sw.register, 1, { retries: 1 }))[0]);
          if (on !== undefined) out[id] = on;
        } catch (err) {
          if (isTimeout(err)) throw new Error(NO_ANSWER);
          if (!(err instanceof ModbusException)) throw err;
        }
      }
      return out;
    });
  }

  /**
   * Switch an output (spec 5.5): write 0x06, compare the echo, then read the register back until
   * it shows the new state.
   * @param {string} id
   * @param {any} value
   */
  async writeSetting(id, value) {
    const f = this.fields.get(id);
    if (!f) throw new Error(msg('Unknown setting'));
    if (f.readOnly || typeof f.meta?.register !== 'number') throw new Error(msg('This value is read only'));
    if (typeof value !== 'boolean') throw new Error(msg('Invalid value'));
    const register = /** @type {number} */ (f.meta.register);
    const sw = id === 'switch.ac_output' ? this.switchMap.ac : this.switchMap.dc;
    const isOn = sw?.isOn ?? boolRegister;
    const raw = value ? 1 : 0;
    await this.channel.exclusive(async () => {
      await this.#ensureSession();
      const bytes = encodeWrite(register, raw);
      /** @type {Uint8Array} */
      let echo;
      try {
        // Encrypted units take the same write in a data phase envelope (spec 4.10).
        echo = await this.#request(bytes, {
          match: (r) => (r[1] === FN.WRITE && u16(r, 2) === register) || (isException(r) && (r[1] & 0x7f) === FN.WRITE),
          timeout: TIMEOUT_MS,
        });
      } catch (err) {
        if (isTimeout(err)) throw new Error(NO_ANSWER);
        throw err;
      }
      if (isException(echo)) throw new Error(REFUSED);
      if (!echo.every((b, i) => b === bytes[i])) this.log?.warn(`BLUETTI: the echo of the write to ${register} differs from the request`, { source: this.definition.id });
      /** @type {boolean | undefined} */
      let now;
      for (let i = 0; i < READBACK_TRIES; i++) {
        await sleep(i === 0 ? WRITE_SETTLE_MS : READBACK_PAUSE_MS);
        try {
          now = isOn((await this.#read(register, 1))[0]);
        } catch (err) {
          if (!isTimeout(err)) throw err;
          continue;
        }
        if (now === value) {
          if (this.values) this.values[id === 'switch.ac_output' ? 'acSet' : 'dcSet'] = value;
          return;
        }
      }
      this.log?.warn(`BLUETTI: wrote ${raw} to ${register}, the read-back shows ${now}`, { source: this.definition.id });
      throw new Error(NOT_APPLIED);
    });
  }

  dispose() {
    this.offFrame?.();
    this.channel.stop();
    super.dispose();
  }
}

// ---------------------------------------------------------------------------------------------
// Definition
// ---------------------------------------------------------------------------------------------

/**
 * GATT profile (spec 1.1): service FF00, notify FF01, write FF02. Writes with response when the
 * characteristic allows it (spec 1.2). Writes are not split (512 bytes is the longest value of a
 * GATT attribute): plain requests are 8 bytes, and the envelopes of the encrypted layer (22 to 146
 * bytes) go out in one write, as in the Web Bluetooth implementation confirmed on hardware
 * (spec 1.3); the browser turns them into long writes.
 * The layout is the one of the JBD and KS modules: detection tells them apart by the frames.
 */
export const BLUETTI_BLE_PROFILE = Object.freeze({
  id: 'bluetti-ff00',
  label: 'FF00 (FF01/FF02)',
  service: 0xff00,
  notify: 0xff01,
  write: 0xff02,
  writeMode: /** @type {const} */ ('auto'),
  chunkSize: 512,
});

/** @type {import('../index.js').DriverDefinitionWithDemo} */
export const bluettiDefinition = {
  id: 'bluetti-ble',
  family: 'bluetti',
  vendor: BLUETTI_VENDOR,
  protocol: msg('BLUETTI Modbus (Bluetooth)'),
  deviceType: 'powerstation',
  description: msg(
    'BLUETTI power stations (AC200PL, AC200L, AC200M, AC300, AC500, EB3A, EP500 and the V2 models such as AC180P) over Bluetooth: input and output power, state of charge, AC and DC output switches, also on units with encrypted Bluetooth (for example AC180, AC70, Elite).',
  ),
  experimental: true,
  links: {
    ble: {
      profiles: [BLUETTI_BLE_PROFILE],
      namePrefixes: [...NAME_PREFIXES],
      namePatterns: [NAME_PATTERN],
      optionalServices: [0xff00],
    },
  },
  create: (ctx) => new BluettiDriver(bluettiDefinition, ctx),
  demo: { name: 'BLUETTI AC200PL (demo)', chunkSize: 20, create: (link) => createBluettiSimulator(link) },
};
