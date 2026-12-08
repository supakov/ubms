import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { ProtocolLog, canonicalUuid, createLinkPair, fromHex, hex, sleep } from '@ubms/transport';
import { BmsSession, DriverRegistry } from '@ubms/bms-core';

/**
 * Helpers shared by the driver tests (not a test file itself: node --test runs `*.test.js`).
 * @typedef {import('@ubms/transport').MemoryLink} MemoryLink
 * @typedef {import('@ubms/bms-core/driver').DriverDefinition} DriverDefinition
 */

/** Bytes of a hex text; whitespace is ignored. @param {string} text */
export const bytes = (text) => fromHex(text.replace(/\s+/g, ''));

/** Hex with a space between bytes. @param {Uint8Array} b */
export const hx = (b) => (hex(b).match(/../g) ?? []).join(' ');

/**
 * Poll `cond` until it returns a truthy value, which is returned; fails the test after `timeout`.
 * @template T
 * @param {() => T} cond
 * @param {number} [timeout] ms
 * @param {number} [stepMs] pause between two checks
 * @returns {Promise<T>}
 */
export async function waitFor(cond, timeout = 6000, stepMs = 20) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const v = cond();
    if (v) return v;
    await sleep(stepMs);
  }
  assert.fail('condition not met in time');
}

/** Device side write that ignores a closed link. @param {import('@ubms/transport').Link} device @param {Uint8Array} data */
export const tx = (device, data) => {
  device.write(data).catch(() => {});
};

/** Vectors of `test/vectors/<name>.json`. @param {string} name @returns {any[]} */
export const loadVectors = (name) => JSON.parse(readFileSync(new URL(`./vectors/${name}.json`, import.meta.url), 'utf8'));

/**
 * Lookup by id that fails the test for a missing vector.
 * @template {{ id: string }} V
 * @param {V[]} vectors
 * @returns {(id: string) => V}
 */
export const vectorLookup = (vectors) => (id) => {
  const v = vectors.find((x) => x.id === id);
  assert.ok(v, `vector ${id}`);
  return v;
};

/**
 * Deep comparison of the keys of `expected` (other keys of `actual` are not compared), numbers
 * within 1e-9.
 * @param {any} actual
 * @param {any} expected
 * @param {string} path
 */
export function near(actual, expected, path) {
  if (typeof expected === 'number') {
    assert.equal(typeof actual, 'number', `${path}: expected a number, got ${JSON.stringify(actual)}`);
    assert.ok(Math.abs(actual - expected) < 1e-9, `${path}: ${actual} != ${expected}`);
    return;
  }
  if (expected === null || typeof expected !== 'object') {
    assert.equal(actual, expected, path);
    return;
  }
  if (Array.isArray(expected)) {
    assert.ok(Array.isArray(actual), `${path}: expected an array, got ${JSON.stringify(actual)}`);
    assert.equal(actual.length, expected.length, `${path}: length`);
    expected.forEach((e, i) => near(actual[i], e, `${path}[${i}]`));
    return;
  }
  assert.ok(actual && typeof actual === 'object', `${path}: expected an object, got ${JSON.stringify(actual)}`);
  for (const k of Object.keys(expected)) near(actual[k], expected[k], `${path}.${k}`);
}

/** Decimals written in a number literal. @param {number} n */
export function decimalsOf(n) {
  const s = String(n);
  if (s.includes('e')) return 12;
  const i = s.indexOf('.');
  return i < 0 ? 0 : s.length - i - 1;
}

/**
 * Default tolerance of `assertClose`: a whole number must match exactly (1e-9 for double
 * arithmetic); other numbers within half a unit in the last written decimal of the expected
 * number, at least 1e-6 and at most 5e-4, so a value with one or two written decimals cannot hide
 * an offset or a scale error.
 * @param {number} expected
 */
const closeTolerance = (expected) =>
  Number.isInteger(expected) ? 1e-9 : Math.min(5e-4, Math.max(1e-6, 0.5 * 10 ** -decimalsOf(expected))) + 1e-12;

/**
 * Deep comparison of the keys of `expected` with a tolerance for numbers.
 * @param {any} actual
 * @param {any} expected
 * @param {string} path
 * @param {(expected: number) => number} [tolerance]
 */
export function assertClose(actual, expected, path, tolerance = closeTolerance) {
  if (typeof expected === 'number') {
    assert.equal(typeof actual, 'number', `${path}: expected ${expected}, got ${JSON.stringify(actual)}`);
    assert.ok(Math.abs(actual - expected) <= tolerance(expected), `${path}: got ${actual}, expected ${expected}`);
  } else if (Array.isArray(expected)) {
    assert.ok(Array.isArray(actual), `${path}: expected an array, got ${JSON.stringify(actual)}`);
    assert.equal(actual.length, expected.length, `${path}: length`);
    expected.forEach((e, i) => assertClose(actual[i], e, `${path}[${i}]`, tolerance));
  } else if (expected !== null && typeof expected === 'object') {
    for (const [k, e] of Object.entries(expected)) assertClose(actual?.[k], e, `${path}.${k}`, tolerance);
  } else {
    assert.equal(actual, expected, path);
  }
}

/**
 * Fake Bluetooth device handle: every opened profile gets a fresh link pair with a device
 * simulator attached.
 * @param {ProtocolLog | undefined} log
 * @param {Object} o
 * @param {string} o.name advertised name
 * @param {(device: MemoryLink) => any} o.attach creates the simulator on the device side
 * @param {number[]} [o.services] advertised services (16 bit)
 * @param {string} [o.linkName] name of the link pair (default the one of createLinkPair)
 * @param {string} [o.kind] kind of the link pair (default 'memory')
 * @param {(profile: { chunkSize?: number }) => number} [o.chunk] notification size of a profile
 */
export function fakeBleHandle(log, { name, attach, services = [0xff00, 0x1800], linkName, kind, chunk = (p) => p.chunkSize ?? 20 }) {
  /** @type {any[]} */
  const sims = [];
  /** Ids of the opened profiles. @type {string[]} */
  const profiles = [];
  return {
    name,
    connected: false,
    sims,
    profiles,
    async connect() {
      this.connected = true;
    },
    async disconnect() {
      this.connected = false;
    },
    async discover() {
      return services.map((s) => ({ uuid: canonicalUuid(s), characteristics: [] }));
    },
    /** @param {{ id: string, chunkSize?: number }} profile */
    async openChannel(profile) {
      profiles.push(profile.id);
      const { host, device } = createLinkPair({ log, name: linkName, kind, deviceChunkSize: chunk(profile) });
      await host.open();
      await device.open();
      sims.push(attach(device));
      return host;
    },
  };
}

/**
 * Fake serial port: every opened link is a fresh link pair; the simulator is attached for every
 * baud rate, or only for `baudRate`.
 * @param {ProtocolLog | undefined} log
 * @param {(device: MemoryLink) => any} attach
 * @param {{ baudRate?: number, kind?: string, chunk?: number }} [opts] kind of the link pair
 *   (default 'serial'), chunk: notification size (default 0, whole writes)
 */
export function fakeSerialPort(log, attach, { baudRate, kind = 'serial', chunk } = {}) {
  /** @type {any[]} */
  const sims = [];
  /** Baud rates of the opened links. @type {number[]} */
  const baudRates = [];
  return {
    sims,
    baudRates,
    /** @param {{ baudRate: number }} opts */
    async openLink(opts) {
      baudRates.push(opts.baudRate);
      const { host, device } = createLinkPair({ log, kind, deviceChunkSize: chunk });
      await host.open();
      await device.open();
      if (baudRate === undefined || opts.baudRate === baudRate) sims.push(attach(device));
      return host;
    },
  };
}

/**
 * Session on a direct link pair to a simulator, connected to `selection` when one is given. The
 * snapshots it publishes are collected in `snapshots`.
 * @param {Object} o
 * @param {DriverDefinition[]} [o.drivers] registry contents (or pass `registry`)
 * @param {DriverRegistry} [o.registry]
 * @param {(device: MemoryLink) => any} o.attach creates the simulator on the device side
 * @param {string} [o.selection] driver id or 'auto'; without it the session is not connected
 * @param {Record<string, any>} [o.options] driver options of the target
 * @param {number} [o.pollIntervalMs]
 * @param {number} [o.probeTimeoutMs]
 * @param {string} [o.linkName]
 * @param {string} [o.kind] kind of the link pair (default 'memory')
 * @param {number} [o.latencyMs] delivery delay of the link pair
 * @param {number} [o.chunk] notification size of the device side
 */
export async function linkSession({ drivers, registry = new DriverRegistry(drivers), attach, selection, options, pollIntervalMs = 200, probeTimeoutMs, linkName, kind, latencyMs, chunk = 20 }) {
  const log = new ProtocolLog();
  const session = new BmsSession({ registry, log, pollIntervalMs, probeTimeoutMs });
  const { host, device } = createLinkPair({ log, name: linkName, kind, latencyMs, deviceChunkSize: chunk });
  await device.open();
  const sim = attach(device);
  /** @type {any[]} */
  const snapshots = [];
  session.on('snapshot', (s) => snapshots.push(s));
  if (selection) await session.connect({ kind: 'link', link: host, selection, options });
  return {
    log,
    session,
    host,
    device,
    sim,
    snapshots,
    async close() {
      await session.disconnect();
      sim.stop?.();
      await device.close();
    },
  };
}
