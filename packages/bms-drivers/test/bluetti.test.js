import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ProtocolLog, canonicalUuid, createLinkPair, fromHex, hex, sleep } from '@ubms/transport';
import { BmsSession, DriverRegistry, portTotals } from '@ubms/bms-core';
import {
  BLUETTI_VENDOR,
  VARIANT,
  bluettiDefinition,
  bluettiDrivers,
  bluettiProtocol as P,
  bluettiSnapshot,
  createBluettiSimulator,
  layoutOf,
  modelFromName,
  modelFromType,
  pollPlan,
  switchesOf,
  timeEstimate,
} from '../src/bluetti/index.js';
import { createJbdSimulator } from '../src/jbd/index.js';
import { P256, publicKey } from '../src/common/ecc.js';
import { drivers, installKeyFiles, setKeyMaterial } from '../src/index.js';

/** @param {string} s */
const bytes = (s) => fromHex(s.replace(/\s+/g, ''));
/** Hex with a space between bytes. @param {Uint8Array} b */
const hx = (b) => (hex(b).match(/../g) ?? []).join(' ');

/** @param {() => any} cond @param {number} [timeout] */
async function waitFor(cond, timeout = 8000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    if (cond()) return;
    await sleep(20);
  }
  assert.fail('condition not met in time');
}

/**
 * Fake Bluetooth device: every opened profile gets a fresh link pair with a device attached.
 * @param {ProtocolLog} log
 * @param {{ name?: string, services?: number[], attach: (device: any) => any }} o
 */
function fakeBleHandle(log, { name = 'AC200PL2425000061395', services = [0xff00, 0x1800], attach }) {
  /** @type {any[]} */
  const sims = [];
  return {
    name,
    connected: false,
    sims,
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
      const { host, device } = createLinkPair({ log, deviceChunkSize: profile.chunkSize ?? 20 });
      await host.open();
      await device.open();
      sims.push(attach(device));
      return host;
    },
  };
}

/**
 * Session on a direct link to a simulator. An encrypted simulator signs with a test key of its own,
 * which the driver gets as `bluettiDeviceKey` unless `options` say otherwise.
 * @param {Parameters<typeof createBluettiSimulator>[1]} simOpts
 * @param {Record<string, any>} [options] driver options
 */
async function connected(simOpts = {}, options) {
  const log = new ProtocolLog();
  const session = new BmsSession({ registry: new DriverRegistry(bluettiDrivers), log, pollIntervalMs: 200 });
  const { host, device } = createLinkPair({ log, deviceChunkSize: 20 });
  await device.open();
  const sim = createBluettiSimulator(device, { stepMs: 0, answerDelayMs: 5, ...simOpts });
  /** @type {any[]} */
  const snapshots = [];
  session.on('snapshot', (s) => snapshots.push(s));
  const driverOptions = options ?? (sim.devicePublicKey ? { bluettiDeviceKey: sim.devicePublicKey } : {});
  await session.connect({ kind: 'link', link: host, selection: 'bluetti-ble', options: driverOptions });
  return {
    session,
    sim,
    snapshots,
    log,
    async close() {
      await session.disconnect();
      sim.stop();
    },
  };
}

// ---------------------------------------------------------------------------------------------
// Frames (spec 6)
// ---------------------------------------------------------------------------------------------

test('protocol: requests checked against a real AC200PL (spec 6.2, 6.7)', () => {
  assert.equal(hx(P.encodeRead(36, 8)), '01 03 00 24 00 08 04 07');
  assert.equal(hx(P.encodeRead(3007, 2)), '01 03 0B BF 00 02 F7 CB');
  assert.equal(hx(P.encodeWrite(3008, 1)), '01 06 0B C0 00 01 4A 12');
  assert.equal(hx(P.encodeWrite(3000, 1).subarray(0, 6)), '01 06 0B B8 00 01');
  assert.equal(hx(P.encodeWrite(2011, 1).subarray(0, 6)), '01 06 07 DB 00 01');
  assert.equal(hx(P.encodeWrite(2012, 0).subarray(0, 6)), '01 06 07 DC 00 00');
  // CRC check values (spec 6.1).
  assert.equal(hx(P.withCrc([...'123456789'].map((c) => c.charCodeAt(0))).subarray(9)), '37 4B');
  assert.equal(hx(P.withCrc([1, 2, 3]).subarray(3)), '61 61');
});

test('protocol: the read response of spec 6.3 gives the AC200PL powers and SOC', () => {
  const f = P.withCrc([...bytes('01 03 10 00 F0 04 4C 01 F5 00 06 00 00 00 00 00 00 00 57')]);
  assert.equal(f.length, 21);
  assert.ok(P.crcOk(f));
  const broken = Uint8Array.from(f);
  broken[5] ^= 1;
  assert.equal(P.crcOk(broken), false, 'a flipped byte fails the CRC');
  /** @type {import('../src/bluetti/driver.js').BluettiValues} */
  const v = {};
  pollPlan(1, switchesOf('AC200PL', 1))[0].apply(P.registersOf(f), v);
  assert.deepEqual(v, { dcIn: 240, acIn: 1100, acOut: 501, dcOut: 6, soc: 87 });
});

test('protocol: the assembler joins notifications, skips AT text and keeps exceptions and challenges', () => {
  /** @type {string[]} */
  const frames = [];
  const a = P.createAssembler({ onFrame: (f) => frames.push(hx(f)) });
  const response = P.encodeReadResponse([0x00f0, 0x044c, 0x01f5, 0x0006, 0, 0, 0, 0x57]);
  const exception = P.encodeException(P.FN.READ, 2);
  const challenge = bytes('2A 2A 01 04 84 69 0F 5A 01 5B');
  const at = Uint8Array.from([...'AT+NAME?\r'].map((c) => c.charCodeAt(0)));
  const stream = Uint8Array.from([...at, ...response, ...exception, ...challenge]);
  for (let i = 0; i < stream.length; i += 7) a.push(stream.subarray(i, i + 7));
  assert.deepEqual(frames, [hx(response), hx(exception), hx(challenge)]);
  assert.equal(exception.length, 5);
  assert.ok(P.isException(exception));
  assert.ok(P.isChallenge(challenge));
  // The checksum of the real AC180 challenge: sum of type, length and data, big endian (spec 6.8).
  assert.equal(P.kexSum([0x01, 0x04, 0x84, 0x69, 0x0f, 0x5a]), 0x015b);
  assert.equal(hx(P.encodeKex(1, [0x84, 0x69, 0x0f, 0x5a])), hx(challenge));
});

test('protocol: texts, versions and serial numbers (spec 6.5)', () => {
  /** @param {string} s */
  const regsOf = (s) => {
    const b = bytes(s);
    return Array.from({ length: b.length / 2 }, (_, i) => (b[2 * i] << 8) | b[2 * i + 1]);
  };
  const ascii = (/** @type {string} */ s) => hx(Uint8Array.from([...s].map((c) => c.charCodeAt(0))));
  assert.equal(P.decodeText(regsOf(ascii('CA02P0')), { swapped: true }), 'AC200P');
  assert.equal(P.decodeText(regsOf('50 45 30 36 00 30'), { swapped: true }), 'EP600');
  assert.equal(P.decodeText(regsOf('50 45 30 32 30 30'), { swapped: true }), 'EP2000');
  assert.equal(P.decodeText(regsOf(`${ascii('AC200PL')} 00 00 00 00 00`)), 'AC200PL');
  assert.equal(P.decodeText([0x0cd8, 0x0cda]), null, 'cell voltages are no text');
  assert.equal(P.decodeVersion(regsOf('91 96 00 01')), '1028.06');
  assert.equal(P.decodeSerial(regsOf('00 01 00 00 00 00 00 00')), '1');
  assert.equal(P.decodeSerial(P.encodeSerial('2425000061395')), '2425000061395');
  assert.deepEqual(P.encodeText('AC180P', 6, { swapped: true }).slice(0, 3), [0x4341, 0x3831, 0x5030]);
});

test('protocol: the log names reads, writes and answers', () => {
  assert.equal(P.describe(P.encodeRead(36, 8), 'tx')?.name, 'Read 36 x 8');
  assert.equal(P.describe(P.encodeWrite(3007, 0), 'tx')?.name, 'Write 3007 = 0');
  assert.equal(P.describe(P.encodeException(3, 2), 'rx')?.name, 'Exception 2 to 0x03');
  assert.equal(P.describe(bytes('2A 2A 01 04 84 69 0F 5A 01 5B'), 'rx')?.name, 'Encryption challenge');
});

// ---------------------------------------------------------------------------------------------
// Models
// ---------------------------------------------------------------------------------------------

test('models: names, layouts, device types and switches (spec 1.4, 3, 5.9)', () => {
  assert.equal(modelFromName('AC200PL2425000061395'), 'AC200PL');
  assert.equal(modelFromName('AC200L2439001209551'), 'AC200L');
  assert.equal(modelFromName('Handsfree 12345'), 'Handsfree 1');
  assert.equal(modelFromName('AC200PL'), null, 'the digits are required');
  assert.equal(modelFromName('JBD-SP04S034'), null);
  assert.equal(layoutOf('AC200PL'), 1);
  assert.equal(layoutOf('AC180'), 2);
  assert.equal(layoutOf('XYZ'), null);
  assert.equal(modelFromType('AC200PL', 1), 'AC200PL');
  assert.equal(modelFromType('AC200PL', 2), null, 'a V1 model at the V2 register is not V2');
  assert.equal(modelFromType('AC180P', 2), 'AC180P');
  assert.equal(modelFromType('AC200MAX', 1), 'AC200MAX', 'an unknown BLUETTI type is accepted for the layout read');
  assert.equal(modelFromType('hello', 1), null);
  assert.equal(modelFromType(null, 1), null);
  assert.deepEqual(switchesOf('AC200PL', 1), { ac: { register: 3007, writable: true }, dc: { register: 3008, writable: true } });
  assert.equal(switchesOf('AC180', 2).ac?.register, 2011);
  assert.equal(switchesOf('EP760', 2).ac?.writable, false);
  assert.equal(switchesOf('AC2P', 2).ac?.isOn?.(3), false);
  assert.equal(switchesOf('AC2P', 2).ac?.isOn?.(1), true);
});

// ---------------------------------------------------------------------------------------------
// Snapshot
// ---------------------------------------------------------------------------------------------

test('snapshot: ports, switches, mode, frequency and the time estimate', () => {
  const s = bluettiSnapshot(
    { soc: 50, acIn: 0, dcIn: 400, acOut: 900, dcOut: 52, acSet: true, dcSet: false, acOn: true, dcOn: false, outputMode: 1, acOutVoltage: 230, acOutFrequency: 50, dcInVoltage: 40, dcInCurrent: 10 },
    { model: 'AC200PL' },
  );
  assert.deepEqual(
    s.ports?.map((p) => [p.id, p.direction, p.power, p.on, p.voltage, p.current]),
    [
      ['ac_in', 'in', 0, undefined, undefined, undefined],
      ['solar_in', 'in', 400, undefined, 40, 10],
      ['ac_out', 'out', 900, true, 230, undefined],
      ['dc_out', 'out', 52, false, undefined, undefined],
    ],
  );
  assert.deepEqual(portTotals(s.ports), { input: 400, output: 952 });
  assert.deepEqual(s.switches, { acOutput: true, dcOutput: false });
  assert.equal(s.soc, 50);
  assert.equal(s.extra?.outputMode.value, 'Inverter');
  assert.equal(s.extra?.acFrequency.value, 50);
  // 50 % of 2304 Wh at a net 552 W out.
  assert.ok(Math.abs((s.timeToEmpty ?? 0) - 1152 / 552) < 1e-9);
  assert.equal(s.timeToFull, undefined);
});

test('snapshot: voltages that disagree with the power or the mains range are left out', () => {
  // 86 read as volts instead of 0.1 V would give 4 V at 400 W (spec 7 item 1).
  const s = bluettiSnapshot({ dcIn: 400, dcInVoltage: 4, dcInCurrent: 10, acOut: 10, acOutVoltage: 23, acOutFrequency: 500 });
  const solar = s.ports?.find((p) => p.id === 'solar_in');
  assert.equal(solar?.voltage, undefined);
  assert.equal(solar?.current, undefined);
  assert.equal(s.ports?.find((p) => p.id === 'ac_out')?.voltage, undefined);
  assert.equal(s.extra?.acFrequency, undefined);
  // Low power: not checkable, so not shown.
  assert.equal(bluettiSnapshot({ dcIn: 5, dcInVoltage: 40, dcInCurrent: 0.1 }).ports?.[1].voltage, undefined);
});

test('snapshot: time estimates need a known capacity', () => {
  assert.deepEqual(timeEstimate('AC200PL', 50, 1000, 0), { timeToFull: 1152 / 1000 });
  assert.deepEqual(timeEstimate('AC200PL', 50, 100, 98), {});
  assert.deepEqual(timeEstimate('AC300', 50, 0, 500), {});
  assert.deepEqual(timeEstimate('AC200PL', undefined, 0, 500), {});
});

// ---------------------------------------------------------------------------------------------
// Session
// ---------------------------------------------------------------------------------------------

test('session: an AC200PL (V1): probe, poll, info, settings and a verified switch write', async () => {
  const c = await connected();
  try {
    const driver = /** @type {any} */ (c.session.driver);
    assert.equal(c.session.definition?.id, 'bluetti-ble');
    assert.equal(driver.variant, VARIANT.V1);
    assert.equal(driver.model, 'AC200PL');
    assert.deepEqual(driver.capabilities, { settings: true, writeSettings: true, streaming: false, pollIntervalMs: 3000, minPollIntervalMs: 2000 });
    await waitFor(() => c.snapshots.length >= 1);
    const s = c.snapshots.at(-1);
    assert.equal(s.soc, 72);
    assert.deepEqual(
      s.ports.map((/** @type {any} */ p) => p.id),
      ['ac_in', 'solar_in', 'ac_out', 'dc_out'],
    );
    assert.equal(s.ports[1].power, c.sim.state.dcIn);
    assert.ok(s.ports[1].voltage > 40, 'the DC input voltage agrees with its power');
    assert.equal(s.ports[2].voltage, 230);
    assert.deepEqual(s.switches, { acOutput: true, dcOutput: true });
    assert.ok(s.state === 'charging' || s.state === 'discharging' || s.state === 'idle');
    assert.ok(s.timeToEmpty !== undefined || s.timeToFull !== undefined);
    const info = await driver.readInfo();
    assert.equal(info.vendor, BLUETTI_VENDOR);
    assert.equal(info.model, 'AC200PL');
    assert.equal(info.serialNumber, '2425000061395');
    assert.equal(info.softwareVersion, '1028.06');
    assert.equal(info.extra.dspVersion.value, '1027.07');
    const settings = await c.session.loadSettings();
    assert.equal(settings.values['switch.ac_output'], true);
    assert.equal(settings.values['switch.dc_output'], true);
    await driver.writeSetting('switch.dc_output', false);
    assert.equal(c.sim.state.dcSwitch, 0);
    const write = c.sim.received.find((f) => f[1] === 6);
    assert.equal(hx(write ?? new Uint8Array()), '01 06 0B C0 00 00 8B D2');
    await assert.rejects(() => driver.writeSetting('switch.dc_output', 1), /Invalid value/);
    await assert.rejects(() => driver.writeSetting('cell.ovp', 3.6), /Unknown setting/);
  } finally {
    await c.close();
  }
});

test('session: a write the station does not apply fails after the read-back', { timeout: 15000 }, async () => {
  const c = await connected({ ignoreWrites: [3007] });
  try {
    await assert.rejects(() => /** @type {any} */ (c.session.driver).writeSetting('switch.ac_output', false), /did not take the new value/);
    assert.equal(c.sim.state.acSwitch, 1);
  } finally {
    await c.close();
  }
});

test('session: optional registers a model refuses are dropped, the rest keeps working', async () => {
  const c = await connected();
  try {
    for (const r of [48, 49, 86, 87, 88]) c.sim.registers.delete(r);
    const realStep = c.sim.step;
    // Keep the image without those registers on later steps.
    c.sim.step = (dt) => {
      realStep(dt);
      for (const r of [48, 49, 86, 87, 88]) c.sim.registers.delete(r);
    };
    const before = c.snapshots.length;
    await waitFor(() => c.snapshots.length >= before + 2);
    const driver = /** @type {any} */ (c.session.driver);
    assert.ok(driver.dropped.has(48) && driver.dropped.has(86));
    const s = c.snapshots.at(-1);
    assert.equal(s.ports[2].on, true, 'the AC state falls back to the switch set point');
    assert.equal(s.ports[1].voltage, undefined);
    assert.equal(s.soc, 72);
  } finally {
    await c.close();
  }
});

test('session: an AC180P (V2) is read through the V2 registers', async () => {
  const c = await connected({ layout: 2 });
  try {
    const driver = /** @type {any} */ (c.session.driver);
    assert.equal(driver.variant, VARIANT.V2);
    assert.equal(driver.model, 'AC180P');
    await waitFor(() => c.snapshots.length >= 1);
    const s = c.snapshots.at(-1);
    assert.equal(s.soc, 72);
    assert.equal(s.ports[1].power, c.sim.state.dcIn);
    assert.equal(s.ports[2].power, c.sim.state.acOut);
    assert.deepEqual(s.switches, { acOutput: true, dcOutput: true });
    const info = await driver.readInfo();
    assert.equal(info.serialNumber, '2345000012345');
    await driver.writeSetting('switch.ac_output', false);
    assert.equal(c.sim.state.acSwitch, 0);
    assert.equal(hx(c.sim.received.find((f) => f[1] === 6)?.subarray(0, 6) ?? new Uint8Array()), '01 06 07 DB 00 00');
  } finally {
    await c.close();
  }
});

test('session: an encrypted AC180 (V2): handshake, poll, info and a switch write in envelopes', async () => {
  const c = await connected({ encrypted: true, layout: 2, model: 'AC180' });
  try {
    const driver = /** @type {any} */ (c.session.driver);
    assert.equal(driver.variant, VARIANT.V2_ENCRYPTED);
    assert.equal(driver.model, 'AC180');
    assert.equal(c.sim.phase, 'data');
    assert.equal(driver.capabilities.settings, true);
    await waitFor(() => c.snapshots.length >= 1);
    const s = c.snapshots.at(-1);
    assert.equal(s.soc, 72);
    assert.equal(s.ports[1].power, c.sim.state.dcIn);
    assert.deepEqual(s.switches, { acOutput: true, dcOutput: true });
    assert.equal((await driver.readInfo()).serialNumber, '2345000012345');
    await driver.writeSetting('switch.ac_output', false);
    assert.equal(c.sim.state.acSwitch, 0);
    // The simulator records the opened requests; on the wire they were envelopes.
    assert.equal(hx(c.sim.received.find((f) => f[1] === 6)?.subarray(0, 6) ?? new Uint8Array()), '01 06 07 DB 00 00');
    const tx = c.log.entries().filter((e) => e.kind === 'tx');
    assert.deepEqual(
      tx.slice(0, 2).map((e) => e.name),
      ['Read 110 x 6', 'Challenge response'],
      'one plain read, then the answer to the challenge',
    );
    const sealed = tx.filter((e) => String(e.name).endsWith(' (encrypted)'));
    assert.ok(sealed.length > 5);
    assert.ok(sealed.every((e) => e.bytes?.[0] === 0 && (e.bytes.length === 22 || e.bytes.length === 38)), 'data phase envelopes');
    assert.ok(tx.some((e) => e.name === 'Host public key' && e.bytes?.length === 146));
  } finally {
    await c.close();
  }
});

test('session: an encrypted AC200PL (V1) is read through the V1 registers', async () => {
  const c = await connected({ encrypted: true });
  try {
    const driver = /** @type {any} */ (c.session.driver);
    assert.equal(driver.variant, VARIANT.V1_ENCRYPTED);
    await waitFor(() => c.snapshots.length >= 1);
    assert.equal(c.snapshots.at(-1).soc, 72);
    assert.equal(c.snapshots.at(-1).ports[2].voltage, 230);
  } finally {
    await c.close();
  }
});

test('session: a unit whose signature does not match the device key is reported, not read', async () => {
  // Built-in K2: the simulator signs with its own test key, so the check fails (spec 4.5 step 4).
  const c = await connected({ encrypted: true }, {});
  try {
    const driver = /** @type {any} */ (c.session.driver);
    assert.equal(driver.variant, VARIANT.ENCRYPTED);
    assert.equal(driver.capabilities.settings, false);
    await waitFor(() => c.snapshots.length >= 1);
    assert.equal(c.snapshots.at(-1).alarms[0].id, 'bluetti.no_session');
    assert.equal(c.sim.phase, 'temporary', 'our key was never sent');
    assert.ok(c.sim.received.every((f) => f[0] === 0x2a), 'no Modbus request reached the unit');
    assert.ok(c.log.entries().some((e) => e.kind === 'warn' && /does not match the device key/.test(String(e.text))));
  } finally {
    await c.close();
  }
});

test('session: a unit that refuses our signed key ends the handshake', { timeout: 20000 }, async () => {
  // The unit checks our signature with another key than the public key of L1.
  const c = await connected({ encrypted: true, hostPublicKey: publicKey(P256, 12345n) });
  try {
    const driver = /** @type {any} */ (c.session.driver);
    assert.equal(driver.variant, VARIANT.ENCRYPTED);
    assert.equal(c.sim.rejectedKeys, 1);
    assert.equal(driver.cipher.phase, 'plain');
  } finally {
    await c.close();
  }
});

test('session: a key file of the desktop app replaces the built-in device key', async () => {
  const device = createBluettiSimulator(createLinkPair().device, { encrypted: true, stepMs: 0 });
  device.stop();
  const report = installKeyFiles([{ file: 'bluetti-device-key-k2.bin', bytes: /** @type {Uint8Array} */ (device.devicePublicKey) }]);
  assert.deepEqual(report.loaded.map((l) => l.id), ['bluetti.deviceKey']);
  // The same test key as `device`: every simulator signs with it. No driver option is given.
  const c = await connected({ encrypted: true, layout: 2 }, {});
  try {
    assert.equal(/** @type {any} */ (c.session.driver).variant, VARIANT.V2_ENCRYPTED);
  } finally {
    setKeyMaterial('bluetti.deviceKey', null);
    await c.close();
  }
});

test('session: a new challenge in the data phase opens the session again', { timeout: 20000 }, async () => {
  const c = await connected({ encrypted: true, layout: 2 });
  try {
    await waitFor(() => c.snapshots.length >= 1);
    c.sim.restartHandshake([0x01, 0x02, 0x03, 0x04]);
    await waitFor(() => c.sim.phase === 'data');
    const before = c.snapshots.length;
    await waitFor(() => c.snapshots.length >= before + 2);
    assert.equal(c.snapshots.at(-1).soc, 72);
    assert.ok(c.log.entries().filter((e) => e.text === 'BLUETTI: encrypted session open (spec 4.5)').length >= 2);
  } finally {
    await c.close();
  }
});

test('detection: the full registry gives a named station to BLUETTI first and a JBD to JBD', async () => {
  {
    const log = new ProtocolLog();
    const session = new BmsSession({ registry: new DriverRegistry(drivers), log, pollIntervalMs: 500 });
    /** @type {string[]} */
    const probed = [];
    session.on('detect', (/** @type {any} */ e) => probed.push(e.driverId));
    const handle = fakeBleHandle(log, { attach: (device) => createBluettiSimulator(device, { stepMs: 0, answerDelayMs: 5 }) });
    await session.connect({ kind: 'ble', handle, selection: 'auto' });
    try {
      assert.equal(session.definition?.id, 'bluetti-ble');
      assert.deepEqual(probed, ['bluetti-ble'], 'the name ranks BLUETTI first');
    } finally {
      await session.disconnect();
      handle.sims.forEach((s) => s.stop());
    }
  }
  {
    const log = new ProtocolLog();
    const session = new BmsSession({ registry: new DriverRegistry(drivers), log, pollIntervalMs: 500 });
    const handle = fakeBleHandle(log, { name: 'JBD-SP04S034', attach: (device) => createJbdSimulator(device) });
    await session.connect({ kind: 'ble', handle, selection: 'auto' });
    try {
      assert.equal(session.definition?.id, 'jbd');
    } finally {
      await session.disconnect();
      handle.sims.forEach((s) => s.stop?.());
    }
  }
});

test('demo: the simulator connects like the app demo', async () => {
  const demo = bluettiDefinition.demo;
  assert.ok(demo);
  assert.match(demo.name, /\(demo\)$/);
  const log = new ProtocolLog();
  const { host, device } = createLinkPair({ log, deviceChunkSize: demo.chunkSize ?? 0 });
  await device.open();
  const sim = demo.create(device);
  const session = new BmsSession({ registry: new DriverRegistry(drivers), log, pollIntervalMs: 1000 });
  /** @type {any[]} */
  const snapshots = [];
  session.on('snapshot', (s) => snapshots.push(s));
  await session.connect({ kind: 'link', link: host, selection: 'bluetti-ble' });
  try {
    await waitFor(() => snapshots.length >= 1);
    assert.equal(snapshots[0].ports.length, 4);
    assert.equal(snapshots[0].cells, undefined);
  } finally {
    await session.disconnect();
    sim.stop?.();
  }
});

test('definition: BLUETTI family, power station, FF00 profile, names, experimental', () => {
  const d = bluettiDefinition;
  assert.deepEqual(bluettiDrivers, [d]);
  assert.equal(d.id, 'bluetti-ble');
  assert.equal(d.family, 'bluetti');
  assert.equal(d.deviceType, 'powerstation');
  assert.equal(d.experimental, true);
  assert.deepEqual(
    d.links.ble?.profiles.map((p) => [p.service, p.notify, p.write]),
    [[0xff00, 0xff01, 0xff02]],
  );
  assert.ok(d.links.ble?.namePatterns?.[0].test('AC200PL2425000061395'));
  assert.ok(d.links.ble?.namePrefixes?.includes('AC2'));
  assert.ok(drivers.indexOf(d) > drivers.findIndex((x) => x.id === 'jbd'), 'after the FF00 BMS drivers');
});
