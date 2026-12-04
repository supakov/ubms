import { BaseDriver, buildSchema, field, fieldMap, msg } from '@ubms/bms-core';
import { FrameChannel, sleep } from '@ubms/transport';
import { EcoflowCipher, authToken } from './crypto.js';
import { keyMaterial } from '../common/key-files.js';
import { isUnsupportedSerial, modelFromSerial, normaliseSerial, NAME_PREFIXES } from './models.js';
import { ENVELOPE, createAssembler, describe, describePacket, encodeEnvelope, encodePacket, envelopePayload, isEnvelope, parsePacket } from './protocol.js';
import { varintField } from './protobuf.js';
import { mergeDisplay, mergeHeartbeat, stationSnapshot, valuesFromDisplay, valuesFromHeartbeats } from './status.js';
import { createEcoflowSimulator, DEMO_SERIAL, DEMO_USER_ID, demoKeyTable } from './simulator.js';

/**
 * Driver of EcoFlow power stations over Bluetooth LE (docs/protocols/ecoflow.md, "spec" below):
 * RIVER 2 and RIVER 3, DELTA 2, DELTA 2 Max, DELTA 3 and DELTA Pro 3 families.
 *
 * Session (spec 3): the probe runs the key exchange of encrypt type 7 (ECDH on secp160r1, no
 * secret involved, it does not change the device); the device then expects the login token
 * MD5(user id + serial number) of the EcoFlow account that bound it. The user enters both in the
 * settings (local fields, remembered by the app for this device). Until then the snapshot carries
 * an alarm that asks for them; the device may drop the link after about 10 s without a login.
 *
 * Data (spec 5): the device pushes its status after the login (streaming). Protobuf messages are
 * merged field by field, heartbeats of the older families are kept per source, and each poll
 * publishes the merged state. Commands (spec 6) are confirmed by the next status that shows the
 * new value, as no acknowledgement is documented.
 *
 * @typedef {import('@ubms/bms-core/driver').DriverDefinition} DriverDefinition
 * @typedef {import('@ubms/bms-core/driver').DriverContext} DriverContext
 * @typedef {import('@ubms/bms-core/settings').SettingField} SettingField
 * @typedef {import('./protocol.js').Packet} Packet
 * @typedef {import('./models.js').ModelInfo} ModelInfo
 */

export const ECOFLOW_VENDOR = 'EcoFlow';

/** Setting ids of the login values (local fields, kept by the app per device). */
export const USER_ID_FIELD = 'ecoflow.user_id';
export const SERIAL_FIELD = 'ecoflow.serial';

const NO_KEYS = msg('The encrypted EcoFlow session needs the key file ecoflow-key-table.bin in the keys folder of the desktop app.');
const LOGIN_NEEDED = msg('Enter the serial number and the user ID of the EcoFlow account in Settings to read this power station.');
const SERIAL_NEEDED = msg('Enter the serial number of the power station (EcoFlow app: device settings, About).');
const USER_ID_NEEDED = msg('Enter the user ID of the EcoFlow account that the power station is bound to.');
const UNKNOWN_MODEL = msg('ubms does not know this EcoFlow model yet. Check the serial number.');
const UNSUPPORTED_MODEL = msg('ubms does not support this EcoFlow model yet: it needs a different session.');
const NO_ANSWER = msg('No answer from the power station. It may be out of range or connected to another app.');
const NOT_APPLIED = msg('The power station did not take the new value');
const NOT_LOGGED_IN = msg('Not logged in to the power station');
const NO_SESSION = msg('The power station did not open the encrypted session. Reconnect to try again.');
const NO_DATA = msg('The power station sends no data');

/** Login refusals (spec 3.7). @type {Record<number, string>} */
const AUTH_ERRORS = {
  1: msg('The power station asks for a new login (code 1).'),
  2: msg('The power station reports an internal error (code 2).'),
  3: msg('The power station refused the login: binding problem (code 3). Bind it in the EcoFlow app first.'),
  4: msg('The power station refused the login: binding problem (code 4). Bind it in the EcoFlow app first.'),
  5: msg('The power station refused the login data (code 5).'),
  6: msg('Wrong user ID or serial number: the power station is bound to another account or the serial number is wrong (code 6).'),
  7: msg('The power station has too many bound devices (code 7).'),
};

const HANDSHAKE_TIMEOUT_MS = 2500;
const AUTH_TIMEOUT_MS = 4000;
const CONFIRM_MS = 6000;
/** No status for this long means the session is gone (the device streams about once a second). */
const STALE_MS = 12000;
const TIME_SYNC_INTERVAL_MS = 30000;

/** Random bytes for the key exchange; the session protects nothing (spec 3), so Math.random is enough. @param {number} n */
const randomBytes = (n) => Uint8Array.from({ length: n }, () => Math.floor(Math.random() * 256));

/** @param {unknown} err */
const isTimeout = (err) => /** @type {any} */ (err)?.code === 'TIMEOUT';

/**
 * Settings of one model: the switches and limits its commands are known for (spec 6), plus the
 * login fields.
 * @param {ModelInfo | null} m
 * @param {{ acChargeMax?: number }} [opts]
 */
export function buildEcoflowSchema(m, { acChargeMax } = {}) {
  /** @type {SettingField[]} */
  const fields = [
    field(SERIAL_FIELD, {
      label: msg('Serial number'),
      group: 'identity',
      type: 'text',
      maxLength: 16,
      description: msg('The 16 character serial number of the power station (EcoFlow app: device settings, About, or the label). Kept in this app for this device.'),
      remember: true,
      meta: { kind: 'local' },
    }),
    field(USER_ID_FIELD, {
      label: msg('EcoFlow user ID'),
      group: 'identity',
      type: 'text',
      maxLength: 32,
      secret: true,
      description: msg('The numeric user ID of the EcoFlow account the power station is bound to. The power station checks MD5(user ID + serial number); the ID itself is never sent. Kept in this app for this device.'),
      remember: true,
      meta: { kind: 'local' },
    }),
  ];
  if (m) {
    fields.push(field('switch.ac_output', { readOnly: m.family === 'deltapro3', meta: { kind: 'ac' } }));
    fields.push(field('switch.car_output', { meta: { kind: 'car' } }));
    if (m.family !== 'river2' && m.family !== 'river3') fields.push(field('switch.usb_output', { meta: { kind: 'usb' } }));
    fields.push(field('station.charge_limit', { min: 50, max: 100, step: 1, meta: { kind: 'chargeLimit' } }));
    fields.push(field('station.discharge_limit', { min: 0, max: 30, step: 1, meta: { kind: 'dischargeLimit' } }));
    const [lo, hi] = m.acChargePower;
    fields.push(field('station.ac_charge_power', { min: lo, max: Math.max(lo, acChargeMax ?? hi), step: 10, meta: { kind: 'acChargePower' } }));
  }
  return buildSchema(fields);
}

/**
 * Command packets of a setting (spec 6.1 for the protobuf families, 6.3 for the others).
 * @param {ModelInfo} m
 * @param {string} kind
 * @param {number | boolean} value
 * @returns {Uint8Array[]}
 */
export function commandPackets(m, kind, value) {
  const n = typeof value === 'boolean' ? (value ? 1 : 0) : Math.round(value);
  if (m.protobuf) {
    /** @type {number[]} */
    let body;
    if (kind === 'ac') body = varintField(76, !!n);
    else if (kind === 'car') body = varintField(18, !!n);
    else if (kind === 'usb') body = varintField(19, !!n);
    else if (kind === 'chargeLimit') body = varintField(33, n);
    else if (kind === 'dischargeLimit') body = varintField(34, n);
    // Delta 3 sends the charging mode (0 = custom power) along (spec 6.1).
    else if (kind === 'acChargePower') body = m.family === 'delta3' ? [...varintField(54, n), ...varintField(125, 0)] : varintField(54, n);
    else throw new Error(msg('Unknown setting'));
    return [encodePacket({ version: 0x13, src: 0x20, dst: 0x02, cmdSet: 0xfe, cmdId: 0x11, payload: body })];
  }
  const v2 = (/** @type {number} */ dst, /** @type {number} */ cmdId, /** @type {number[]} */ payload, src = 0x21) => encodePacket({ version: 2, src, dst, cmdSet: 0x20, cmdId, payload });
  const max = m.family === 'delta2max';
  if (kind === 'ac') return [v2(max ? 0x04 : 0x05, 0x42, [n, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff])];
  if (kind === 'car') return [v2(0x05, 0x51, [n])];
  if (kind === 'usb') return [v2(0x02, 0x22, [n])];
  if (kind === 'chargeLimit') return [v2(0x03, 0x31, [n])];
  if (kind === 'dischargeLimit') return [v2(0x03, 0x33, [n])];
  if (kind === 'acChargePower') return [max ? v2(0x04, 0x45, [0xff, 0xff, n & 0xff, n >> 8, 0xff], 0x20) : v2(0x05, 0x45, [n & 0xff, n >> 8, 0xff])];
  throw new Error(msg('Unknown setting'));
}

/**
 * The value of a setting in the merged status.
 * @param {string} kind
 * @param {import('./status.js').StationValues} v
 */
function statusValue(kind, v) {
  if (kind === 'ac') return v.acOn;
  if (kind === 'car') return v.carOn;
  if (kind === 'usb') return v.usbOn;
  if (kind === 'chargeLimit') return v.chargeLimit;
  if (kind === 'dischargeLimit') return v.dischargeLimit;
  if (kind === 'acChargePower') return v.acChargePower;
  return undefined;
}

export class EcoflowDriver extends BaseDriver {
  /**
   * @param {DriverDefinition} definition
   * @param {DriverContext} ctx
   */
  constructor(definition, ctx) {
    super(definition, ctx);
    /** Shared with the other driver instances of this connection target (reconnects). */
    this.options = ctx.options ?? {};
    /** @type {Uint8Array | null} */
    // From the options (demo, tests), else from the key file of the desktop app (docs/key-files.md).
    this.keyTable = this.options.ecoflowKeyTable ?? keyMaterial('ecoflow.keyTable');
    this.channel = new FrameChannel(ctx.link, {
      createAssembler: (h) => createAssembler(h),
      describe: (f) => describe(f),
      log: ctx.log,
    }).start();
    /** @type {EcoflowCipher | null} */
    this.cipher = null;
    this.sessionReady = false;
    this.authed = false;
    /** @type {string | null} last login refusal */
    this.authError = null;
    /** @type {Promise<void> | null} */
    this.authing = null;
    /** @type {Record<number, any>} merged protobuf fields */
    this.raw = {};
    /** @type {import('./status.js').HeartbeatParts} */
    this.parts = {};
    this.lastDataAt = 0;
    this.lastTimeSync = 0;
    /** @type {Set<(p: Packet) => void>} */
    this.packetWaiters = new Set();
    this.offFrame = this.channel.on('frame', (/** @type {Uint8Array} */ f) => this.#onFrame(f));
  }

  /** @returns {import('@ubms/bms-core/driver').DriverCapabilities} */
  get capabilities() {
    return { settings: true, writeSettings: true, streaming: true, pollIntervalMs: 1000, minPollIntervalMs: 500 };
  }

  get serial() {
    return normaliseSerial(this.options[SERIAL_FIELD]);
  }

  get userId() {
    return String(this.options[USER_ID_FIELD] ?? '').trim();
  }

  /** @returns {ModelInfo | null} */
  get modelInfo() {
    return this.serial ? modelFromSerial(this.serial) : null;
  }

  getSettingsSchema() {
    const m = this.authed ? this.modelInfo : null;
    return buildEcoflowSchema(m, { acChargeMax: this.raw[458] || undefined });
  }

  // -------------------------------------------------------------------------------------------
  // Frames
  // -------------------------------------------------------------------------------------------

  /** @param {Uint8Array} f */
  #onFrame(f) {
    /** @type {Uint8Array | null} */
    let bytes = f;
    if (isEnvelope(f)) {
      // Handshake replies are answered by requests; after the session key they repeat (spec 4.1).
      if (f[2] !== ENVELOPE.PROTOCOL) return;
      bytes = this.cipher?.open(envelopePayload(f)) ?? null;
      if (!bytes) return;
    } else return; // Plain packets (encrypt type 0) are not supported (spec 3.1).
    const m = this.modelInfo;
    const pk = parsePacket(bytes, { xor: m ? m.xor : bytes[1] === 0x13 });
    if (!pk) {
      this.log?.debug('EcoFlow: undecodable packet', { source: this.definition.id });
      return;
    }
    if (isEnvelope(f)) {
      const d = describePacket(pk);
      this.log?.event(`EcoFlow ${d.name}`, { source: this.definition.id });
    }
    for (const w of [...this.packetWaiters]) w(pk);
    this.#handle(pk);
  }

  /** @param {Packet} pk */
  #handle(pk) {
    if (pk.cmdSet === 0x35) return;
    if (pk.src === 0x35 && pk.cmdSet === 0x01 && pk.cmdId === 0x52) {
      void this.#answerTimeRequest();
      return;
    }
    const m = this.modelInfo;
    if (!m) return;
    let used = false;
    if (pk.cmdSet === 0xfe && pk.cmdId === 0x15) used = mergeDisplay(this.raw, pk.payload);
    else if (!m.protobuf) used = mergeHeartbeat(this.parts, pk, m.family);
    if (used) {
      this.lastDataAt = Date.now();
      // The first data packet also proves the login (spec 3.7).
      if (!this.authed && this.authing) this.authed = true;
    }
  }

  /**
   * Send one inner packet, encrypted when the session is.
   * @param {Uint8Array} packet
   * @param {string} [name]
   */
  async #send(packet, name) {
    const pk = parsePacket(packet, { xor: false });
    const d = pk ? describePacket(pk) : null;
    if (!this.cipher?.key) throw new Error(NO_ANSWER);
    const bytes = this.cipher.seal(packet);
    await this.link.write(bytes, { name: name ?? d?.name, decode: d?.decode });
  }

  /**
   * Wait for an inner packet.
   * @param {(p: Packet) => boolean} match
   * @param {number} timeout
   * @returns {Promise<Packet>}
   */
  #waitPacket(match, timeout) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.packetWaiters.delete(w);
        reject(Object.assign(new Error(NO_ANSWER), { code: 'TIMEOUT' }));
      }, timeout);
      /** @param {Packet} p */
      const w = (p) => {
        if (!match(p)) return;
        clearTimeout(timer);
        this.packetWaiters.delete(w);
        resolve(p);
      };
      this.packetWaiters.add(w);
    });
  }

  // -------------------------------------------------------------------------------------------
  // Session
  // -------------------------------------------------------------------------------------------

  /**
   * Key exchange, step A (spec 3.2): accepted when the device answers with its public key. Then
   * step B for the session key when the key table is present.
   * @param {{ timeout?: number }} [opts]
   */
  async probe({ timeout = HANDSHAKE_TIMEOUT_MS } = {}) {
    return this.channel.exclusive(async () => {
      const cipher = new EcoflowCipher({ random: randomBytes });
      let reply;
      try {
        reply = await this.channel.requestUnqueued(cipher.publicKeyFrame(), {
          match: (f) => isEnvelope(f) && f[2] === ENVELOPE.COMMAND && envelopePayload(f)[0] === 0x01 && envelopePayload(f).length >= 43,
          timeout: Math.max(1000, Math.min(timeout, HANDSHAKE_TIMEOUT_MS)),
          name: 'Key exchange: public key',
        });
      } catch (err) {
        if (!isTimeout(err)) this.log?.warn(`EcoFlow probe: ${err instanceof Error ? err.message : err}`, { source: this.definition.id });
        return null;
      }
      try {
        cipher.acceptPeerKey(envelopePayload(reply).subarray(3, 43));
      } catch (err) {
        this.log?.warn(`EcoFlow probe: ${err instanceof Error ? err.message : err}`, { source: this.definition.id });
        return null;
      }
      this.cipher = cipher;
      const m = this.modelInfo;
      const info = this.publishInfo({ vendor: ECOFLOW_VENDOR, protocol: 'EcoFlow BLE', ...(m ? { model: m.model } : {}), ...(this.serial ? { serialNumber: this.serial } : {}) });
      if (this.keyTable) await this.#sessionKey();
      else this.log?.warn('EcoFlow: no key table (key file ecoflow-key-table.bin), the session cannot be opened', { source: this.definition.id });
      return { variant: 'encrypted', confidence: 0.9, info };
    });
  }

  /** Step B (spec 3.2). Only call inside `this.channel.exclusive()`. */
  async #sessionKey() {
    const cipher = /** @type {EcoflowCipher} */ (this.cipher);
    try {
      const reply = await this.channel.requestUnqueued(encodeEnvelope(ENVELOPE.COMMAND, [0x02]), {
        match: (f) => isEnvelope(f) && f[2] === ENVELOPE.COMMAND && envelopePayload(f)[0] === 0x02 && envelopePayload(f).length >= 33,
        timeout: HANDSHAKE_TIMEOUT_MS,
        name: 'Key exchange: session key info',
      });
      cipher.acceptKeyInfo(envelopePayload(reply).subarray(1), /** @type {Uint8Array} */ (this.keyTable));
      this.sessionReady = true;
      this.log?.event('EcoFlow: session key established', { source: this.definition.id });
    } catch (err) {
      this.log?.warn(`EcoFlow: session key: ${err instanceof Error ? err.message : err}`, { source: this.definition.id });
    }
  }

  async start() {
    if (this.sessionReady && this.serial && this.userId) await this.#login().catch(() => {});
  }

  /** Login once at a time (spec 3.7); sets `authed` or `authError`. */
  #login() {
    if (!this.authing) {
      this.authing = this.channel.exclusive(() => this.#authenticate()).finally(() => {
        this.authing = null;
      });
    }
    return this.authing;
  }

  /** Only call inside `this.channel.exclusive()`. */
  async #authenticate() {
    const m = this.modelInfo;
    if (!m) {
      this.authError = isUnsupportedSerial(this.serial) ? UNSUPPORTED_MODEL : UNKNOWN_MODEL;
      throw new Error(this.authError);
    }
    if (!this.sessionReady) throw new Error(this.keyTable ? NO_SESSION : NO_KEYS);
    this.authError = null;
    const authDst = 0x35;
    const authStatus = this.#waitPacket((p) => p.src === authDst && p.cmdSet === 0x35, AUTH_TIMEOUT_MS);
    await this.#send(encodePacket({ version: m.version, dst: authDst, cmdSet: 0x35, cmdId: 0x89 }), 'Auth status');
    try {
      await authStatus;
    } catch (err) {
      // Some firmware answers only the login itself: go on.
      if (!isTimeout(err)) throw err;
    }
    const token = Array.from(authToken(this.userId, this.serial), (c) => c.charCodeAt(0));
    // The login reply, or the first status packet, which also proves it (spec 3.7).
    const reply = this.#waitPacket((p) => (p.src === authDst && p.cmdSet === 0x35 && p.cmdId === 0x86) || (p.cmdSet !== 0x35 && p.cmdSet !== 0x01), AUTH_TIMEOUT_MS);
    await this.#send(encodePacket({ version: m.version, dst: authDst, cmdSet: 0x35, cmdId: 0x86, payload: token }), 'Auth');
    let p;
    try {
      p = await reply;
    } catch (err) {
      this.authError = NO_ANSWER;
      throw err;
    }
    const code = p.cmdSet === 0x35 ? p.payload[0] ?? 0 : 0;
    if (code !== 0) {
      this.authError = AUTH_ERRORS[code] ?? msg('The power station refused the login.');
      this.log?.warn(`EcoFlow: login refused, code ${code}`, { source: this.definition.id });
      throw new Error(this.authError);
    }
    this.authed = true;
    this.publishInfo({ model: m.model, serialNumber: this.serial });
    this.log?.event(`EcoFlow: logged in (${m.model})`, { source: this.definition.id });
  }

  /** Answer the device's time request (spec 3.9), at most every 30 s. */
  async #answerTimeRequest() {
    const now = Date.now();
    if (now - this.lastTimeSync < TIME_SYNC_INTERVAL_MS) return;
    this.lastTimeSync = now;
    const seconds = Math.floor(now / 1000);
    const offset = -new Date().getTimezoneOffset() / 60;
    const hours = Math.trunc(offset);
    const fraction = Math.round((offset - hours) * 100);
    const rtc = [seconds & 0xff, (seconds >>> 8) & 0xff, (seconds >>> 16) & 0xff, (seconds >>> 24) & 0xff, hours & 0xff, fraction & 0xff];
    try {
      await this.channel.exclusive(async () => {
        await this.#send(encodePacket({ version: 0x13, dst: 0x0b, cmdSet: 0x01, cmdId: 0x55, payload: varintField(1, seconds) }), 'Time sync');
        await this.#send(encodePacket({ version: 0x03, dst: 0x35, cmdSet: 0x01, cmdId: 0x52, payload: rtc }), 'Time set');
        await this.#send(encodePacket({ version: 0x03, dst: 0x35, cmdSet: 0x01, cmdId: 0x53, payload: rtc }), 'Time check');
      });
    } catch (err) {
      this.log?.debug(`EcoFlow: time answer: ${err instanceof Error ? err.message : err}`, { source: this.definition.id });
    }
  }

  // -------------------------------------------------------------------------------------------
  // Data
  // -------------------------------------------------------------------------------------------

  /** Merged status values of the model. */
  #values() {
    const m = /** @type {ModelInfo} */ (this.modelInfo);
    return m.protobuf ? valuesFromDisplay(this.raw, m.family) : valuesFromHeartbeats(this.parts, m.family);
  }

  /** Why the driver cannot show data yet, or null. */
  #blocker() {
    if (!this.keyTable) return NO_KEYS;
    if (!this.serial || !this.userId) return LOGIN_NEEDED;
    if (!this.modelInfo) return isUnsupportedSerial(this.serial) ? UNSUPPORTED_MODEL : UNKNOWN_MODEL;
    if (!this.sessionReady) return NO_SESSION;
    return this.authError;
  }

  async poll() {
    if (!this.authed && this.sessionReady && this.serial && this.userId && this.modelInfo && !this.authError && !this.authing) {
      await this.#login().catch(() => {});
    }
    const blocker = this.authed ? null : this.#blocker();
    if (blocker || !this.authed) {
      this.publish({ alarms: [{ id: 'ecoflow.login', label: blocker ?? NOT_LOGGED_IN, severity: 'warning' }] });
      return;
    }
    if (!this.lastDataAt) return;
    if (Date.now() - this.lastDataAt > STALE_MS) throw new Error(NO_DATA);
    const m = /** @type {ModelInfo} */ (this.modelInfo);
    this.publish(stationSnapshot(this.#values(), { usbSwitch: m.family !== 'river2' && m.family !== 'river3' }));
  }

  async readInfo() {
    const m = this.modelInfo;
    return this.publishInfo({ vendor: ECOFLOW_VENDOR, protocol: 'EcoFlow BLE', ...(m ? { model: m.model } : {}), ...(this.serial ? { serialNumber: this.serial } : {}) });
  }

  async readSettings() {
    /** @type {Record<string, any>} */
    const out = { [SERIAL_FIELD]: this.serial };
    // The user ID is not returned: settings values end up in exports and log exports.
    const blocker = this.authed ? null : this.#blocker();
    if (blocker) {
      this.settingsNotice = blocker === LOGIN_NEEDED ? (this.serial ? USER_ID_NEEDED : SERIAL_NEEDED) : blocker;
      this.settingsPasswordField = blocker === NO_KEYS ? null : this.serial && this.modelInfo ? USER_ID_FIELD : SERIAL_FIELD;
      return out;
    }
    if (!this.authed) return out;
    // Right after the login the first status may still be on its way.
    for (let i = 0; i < 15 && !this.lastDataAt; i++) await sleep(200);
    const v = this.#values();
    const schema = this.getSettingsSchema();
    for (const f of fieldMap(schema).values()) {
      const kind = f.meta?.kind;
      if (!kind || kind === 'local') continue;
      const value = statusValue(kind, v);
      if (value !== undefined) out[f.id] = value;
    }
    return out;
  }

  /**
   * @param {string} id
   * @param {any} value
   */
  async writeSetting(id, value) {
    if (id === SERIAL_FIELD || id === USER_ID_FIELD) {
      const v = id === SERIAL_FIELD ? normaliseSerial(value) : String(value ?? '').trim();
      if (v) this.options[id] = v;
      else delete this.options[id];
      this.authError = null;
      this.authed = false;
      if (this.sessionReady && this.serial && this.userId) {
        if (!this.modelInfo) throw new Error(isUnsupportedSerial(this.serial) ? UNSUPPORTED_MODEL : UNKNOWN_MODEL);
        await this.#login();
      }
      return;
    }
    const m = this.modelInfo;
    if (!this.authed || !m) throw new Error(this.#blocker() ?? NOT_LOGGED_IN);
    const f = fieldMap(this.getSettingsSchema()).get(id);
    if (!f) throw new Error(msg('Unknown setting'));
    if (f.readOnly) throw new Error(msg('This value is read only'));
    const kind = /** @type {string} */ (f.meta.kind);
    const want = f.type === 'boolean' ? !!value : Math.round(Number(value));
    const packets = commandPackets(m, kind, want);
    await this.channel.exclusive(async () => {
      for (const p of packets) await this.#send(p);
    });
    const until = Date.now() + CONFIRM_MS;
    while (Date.now() < until) {
      await sleep(250);
      const now = statusValue(kind, this.#values());
      if (now === want) return;
    }
    this.log?.warn(`EcoFlow: ${id} = ${want} not confirmed by the status`, { source: this.definition.id });
    throw new Error(NOT_APPLIED);
  }

  async stop() {
    this.packetWaiters.clear();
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
 * GATT profiles (spec 2.1): the EcoFlow service 0001 (write 0002, notify 0003) and the Nordic UART
 * service some models use. One frame is one write (spec 2.2): the chunk size is large enough for
 * every frame the driver sends, and long writes are left to the Bluetooth stack.
 */
export const ECOFLOW_BLE_PROFILES = Object.freeze([
  Object.freeze({ id: 'ecoflow-0001', label: 'EcoFlow', service: '00000001-0000-1000-8000-00805f9b34fb', notify: '00000003-0000-1000-8000-00805f9b34fb', write: '00000002-0000-1000-8000-00805f9b34fb', writeMode: /** @type {const} */ ('auto'), chunkSize: 512 }),
  Object.freeze({ id: 'ecoflow-nus', label: 'EcoFlow (Nordic UART)', service: '6e400001-b5a3-f393-e0a9-e50e24dcca9e', notify: '6e400003-b5a3-f393-e0a9-e50e24dcca9e', write: '6e400002-b5a3-f393-e0a9-e50e24dcca9e', writeMode: /** @type {const} */ ('auto'), chunkSize: 512 }),
]);

/** @type {DriverDefinition} */
export const ecoflowDefinition = {
  id: 'ecoflow-ble',
  family: 'ecoflow',
  vendor: ECOFLOW_VENDOR,
  protocol: 'EcoFlow BLE',
  deviceType: 'powerstation',
  description: msg(
    'EcoFlow power stations of the RIVER 2, RIVER 3, DELTA 2, DELTA 3 and DELTA Pro 3 families over Bluetooth: input and output power, state of charge, battery, AC, 12 V and USB switches, charge limits and AC charging power. Needs the serial number and the user ID of the EcoFlow account the station is bound to.',
  ),
  experimental: true,
  links: {
    ble: {
      profiles: [...ECOFLOW_BLE_PROFILES],
      namePrefixes: [...NAME_PREFIXES],
      manufacturerIds: [0xb5b5],
    },
  },
  create: (ctx) => new EcoflowDriver(ecoflowDefinition, ctx),
  demo: {
    name: 'EcoFlow RIVER 3 Plus (demo)',
    chunkSize: 20,
    options: () => ({ [SERIAL_FIELD]: DEMO_SERIAL, [USER_ID_FIELD]: DEMO_USER_ID, ecoflowKeyTable: demoKeyTable() }),
    create: (link) => createEcoflowSimulator(link, { keyTable: demoKeyTable() }),
  },
};
