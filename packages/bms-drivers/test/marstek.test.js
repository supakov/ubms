import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ProtocolLog, canonicalUuid, createLinkPair, fromHex, hex, sleep } from '@ubms/transport';
import { BmsSession, DriverRegistry } from '@ubms/bms-core';
import {
  MARSTEK_VENDOR,
  buildMarstekSchema,
  commandFrame,
  createMarstekSimulator,
  marstekDefinition,
  marstekDrivers,
  marstekModel,
  marstekProtocol as P,
  marstekSnapshot,
} from '../src/marstek/index.js';
import { createJbdSimulator } from '../src/jbd/index.js';
import { drivers } from '../src/index.js';

/** @param {string} s */
const bytes = (s) => fromHex(s.replace(/\s+/g, ''));
/** Lower case hex with a space between bytes. @param {Uint8Array} b */
const hx = (b) => (hex(b).match(/../g) ?? []).join(' ').toLowerCase();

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
 * Runtime info answer of a Venus E v2 (Control firmware 153), from the vendor app capture
 * published with rweijnen/marstek-venus-monitor (docs/protocols/marstek.md, source P2).
 */
const RUNTIME_E12 = bytes(
  '73 6d 23 03 00 00 37 f8 02 01 01 00 02 61 00 13 99 00 55 00 00 00 df 26 01 00 00 00 00 00 cc 18 00 00 00 00 00 00 00 00 00 00 01 00 00 7c 1d 00 00 cc 18 00 00 00 00 01 00 00 00 00 00 00 00 00 00 48 00 00 00 00 00 00 00 00 00 00 00 00 d0 07 00 01 01 d5 00 32 30 32 34 30 39 30 39 30 31 35 39 00 00 02 ff ff 03 f2 64 00 30 75 47',
);

/** BMS data answer of a Venus E with 16 cells (source P4, tests/test_protocol.py). */
const BMS_FRAME = bytes(
  '73 55 23 14 71 00 40 02 e8 03 e8 03 2c 00 00 00 00 14 c7 14 56 00 1a 00 03 00 e5 00 00 00 00 00 00 00 00 00 00 00 00 00 67 01 52 01 08 01 f7 00 fa 00 02 01 fa 0c fd 0c fc 0c fc 0c fb 0c fe 0c fc 0c fb 0c fb 0c fe 0c fc 0c fc 0c fb 0c fc 0c fb 0c fb 0c 56',
);

/**
 * Fake Bluetooth device: every opened profile gets a fresh link pair with a device attached.
 * @param {ProtocolLog} log
 * @param {{ name?: string, services?: number[], attach: (device: any) => any }} o
 */
function fakeBleHandle(log, { name = 'MST_ACCP_7f3a', services = [0xff00, 0x1800], attach }) {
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
      const { host, device } = createLinkPair({ log, name, deviceChunkSize: profile.chunkSize ?? 20 });
      await host.open();
      await device.open();
      sims.push(attach(device));
      return host;
    },
  };
}

/**
 * Session on a direct link to a simulator.
 * @param {Parameters<typeof createMarstekSimulator>[1]} simOpts
 */
async function connected(simOpts = {}) {
  const log = new ProtocolLog();
  const session = new BmsSession({ registry: new DriverRegistry(marstekDrivers), log, pollIntervalMs: 200 });
  const { host, device } = createLinkPair({ log, name: 'MST_ACCP_7f3a', deviceChunkSize: 20 });
  await device.open();
  const sim = createMarstekSimulator(device, { stepMs: 0, answerDelayMs: 5, ...simOpts });
  /** @type {any[]} */
  const snapshots = [];
  session.on('snapshot', (s) => snapshots.push(s));
  await session.connect({ kind: 'link', link: host, selection: 'marstek-ble' });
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
// Frames (spec 3, 4, 8)
// ---------------------------------------------------------------------------------------------

test('protocol: requests and commands match the captured frames (spec 4, 8)', () => {
  assert.equal(hx(P.encodeRuntimeRequest()), '73 05 23 03 56');
  assert.equal(hx(P.encodeBmsRequest()), '73 05 23 14 41');
  assert.equal(hx(P.encodeInfoRequest()), '73 05 23 04 51');
  assert.equal(hx(P.encodeBackup(true)), '73 06 23 0f 01 58');
  assert.equal(hx(P.encodeBackup(false)), '73 06 23 0f 00 59');
  assert.equal(hx(P.encodeWorkMode(0)), '73 06 23 09 00 5f');
  assert.equal(hx(P.encodeChargeLimit(1500)), '73 07 23 16 dc 05 98');
  assert.equal(hx(P.encodeDischargeLimit(800)), '73 07 23 17 20 03 63');
  assert.equal(hx(P.encodeLed(true)), '73 06 23 59 01 0e');
  assert.equal(hx(commandFrame('workMode', 1)), '73 06 23 09 01 5e', 'the echo of the vendor app write');
  assert.equal(hx(commandFrame('dod', 80)), '73 06 23 54 50 52');
  assert.throws(() => commandFrame('factoryReset', 1), /Unknown setting/);
});

test('protocol: checksums, both header forms and the assembler', () => {
  // The vendor app work mode write carries a schedule after the mode (spec 8).
  const app = bytes('73 0f 23 09 01 00 0d 00 10 00 08 30 f8 00 8a');
  assert.ok(P.frameOk(app));
  assert.deepEqual(P.parseFrame(app), { cmd: 9, payload: app.subarray(4, 14) });
  const broken = Uint8Array.from(app);
  broken[6] ^= 1;
  assert.equal(P.frameOk(broken), false);
  assert.equal(P.parseFrame(broken), null);
  assert.equal(P.frameLength(app), 15);
  assert.equal(P.frameLength(app.subarray(0, 2)), 0);
  assert.equal(P.frameLength(bytes('72 05 23')), -1);
  // Transition frame with a two byte length (spec 3).
  const body = [0x73, 0x00, 0x08, 0x23, 0x03, 0xaa, 0xbb];
  const long = Uint8Array.from([...body, P.xor(body)]);
  assert.equal(P.frameLength(long), 8);
  assert.deepEqual(P.parseFrame(long), { cmd: 3, payload: long.subarray(5, 7) });

  /** @type {string[]} */
  const frames = [];
  /** @type {string[]} */
  const discarded = [];
  const a = P.createAssembler({ onFrame: (f) => frames.push(hx(f)), onDiscard: (b) => discarded.push(hx(b)) });
  const stream = Uint8Array.from([0x00, 0x11, ...RUNTIME_E12, ...BMS_FRAME, ...P.encodeBackup(true)]);
  for (let i = 0; i < stream.length; i += 20) a.push(stream.subarray(i, i + 20));
  assert.deepEqual(frames, [hx(RUNTIME_E12), hx(BMS_FRAME), '73 06 23 0f 01 58']);
  assert.ok(discarded.length >= 1, 'the leading noise is dropped');
  assert.match(P.describe(RUNTIME_E12).name, /Runtime info \(104 bytes\)/);
  assert.match(P.describe(bytes('73 05 23 53 06')).name, /Command 0x53/);
});

// ---------------------------------------------------------------------------------------------
// Payloads (spec 5, 6, 7)
// ---------------------------------------------------------------------------------------------

test('runtime: the captured Venus E answer (spec 5)', () => {
  const p = P.parseFrame(RUNTIME_E12);
  assert.ok(p);
  assert.equal(p.cmd, P.CMD.RUNTIME);
  const rt = P.decodeRuntime(p.payload);
  assert.equal(rt.layout, 'e12');
  assert.equal(rt.acPower, -1993, 'charging from the grid');
  assert.equal(rt.backupPower, 0);
  assert.equal(rt.inverterState, 2);
  assert.equal(rt.remainingWh, 970);
  assert.equal(rt.soc, 19);
  assert.equal(rt.workMode, 1);
  assert.equal(rt.chargedTodayWh, 850);
  assert.equal(rt.chargedTotalWh, 75480);
  assert.equal(rt.dischargedTotalWh, 63480);
  assert.equal(rt.dischargeLimit, 2000);
  assert.equal(rt.commFirmware, '202409090159');
  assert.equal(rt.depthOfDischarge, undefined, 'a 104 byte answer has no depth of discharge');
  assert.equal(P.runtimeLayout(79), 'unknown');
  assert.equal(P.runtimeLayout(111), 'e12');
  assert.equal(P.runtimeLayout(130), 'e3');
  assert.equal(P.runtimeLayout(160), 'ad');
  // Short payloads decode to undefined values, not to errors.
  assert.equal(P.decodeRuntime(new Uint8Array(10)).soc, undefined);
});

test('bms: the captured 16 cell answer (spec 7)', () => {
  const p = P.parseFrame(BMS_FRAME);
  assert.ok(p);
  const b = P.decodeBms(p.payload);
  assert.equal(b.soc, 44);
  assert.equal(b.soh, undefined, 'zero means no value');
  assert.equal(b.designWh, 5120);
  assert.equal(b.voltage, 53.19);
  assert.equal(b.current, 8.6);
  assert.equal(b.temperature, 26);
  assert.equal(b.mosTemperature, 33.8);
  assert.deepEqual(b.sensors, [26.4, 24.7, 25, 25.8]);
  assert.equal(b.cells.length, 16);
  assert.equal(b.cells[0], 3.322);
  assert.equal(b.cells[15], 3.323);
  assert.equal(Math.min(...b.cells), 3.322);
  assert.equal(Math.max(...b.cells), 3.326);
  assert.equal(b.chargeVoltageLimit, 57.6);
  assert.equal(b.errorCode, 0);
});

test('device info: key=value text (spec 6)', () => {
  const text = 'type=HMG-50,id=0123456789abcdef,mac=00a0b0c0d0e0,dev_ver=158,bms_ver=215,fc_ver=202409090159';
  const info = P.decodeDeviceInfo(Uint8Array.from([...text].map((c) => c.charCodeAt(0))));
  assert.deepEqual(info, { type: 'HMG-50', id: '0123456789abcdef', mac: '00a0b0c0d0e0', dev_ver: '158', bms_ver: '215', fc_ver: '202409090159' });
});

test('models: advertised names and device types (spec 1, 6)', () => {
  assert.equal(marstekModel({ name: 'MST_ACCP_7f3a' }), 'Venus E');
  assert.equal(marstekModel({ name: 'MST_VNSE3_1234' }), 'Venus E 3.0');
  assert.equal(marstekModel({ name: 'MST_VNSA_1234' }), 'Venus A');
  assert.equal(marstekModel({ name: 'MST_VNSD_1234' }), 'Venus D');
  assert.equal(marstekModel({ name: 'MST-TPM-1234' }), undefined, 'the CT meter is not a battery');
  assert.equal(marstekModel({ name: 'MST_ACCP_7f3a', type: 'VNSE3-0' }), 'Venus E 3.0', 'the device type wins');
  assert.equal(marstekModel({ type: 'HMG-50' }), 'Venus E');
});

test('schema: settings follow the runtime layout and the model (spec 5, 8)', () => {
  /** @param {ReturnType<typeof buildMarstekSchema>} s */
  const ids = (s) => s.groups.flatMap((g) => g.fields.map((f) => f.id));
  /** @param {ReturnType<typeof buildMarstekSchema>} s @param {string} id */
  const get = (s, id) => s.groups.flatMap((g) => g.fields).find((f) => f.id === id);
  const e12 = buildMarstekSchema('e12', { hasDepthOfDischarge: true });
  assert.deepEqual(ids(e12).sort(), ['marstek.charge_power_limit', 'marstek.depth_of_discharge', 'marstek.discharge_power_limit', 'marstek.work_mode', 'switch.ac_output']);
  assert.deepEqual(get(e12, 'marstek.work_mode')?.options?.map((o) => o.value), [0, 1, 5]);
  assert.equal(get(e12, 'marstek.depth_of_discharge')?.max, 90);
  const e3 = buildMarstekSchema('e3', { hasDepthOfDischarge: true });
  assert.equal(get(e3, 'marstek.charge_power_limit')?.readOnly, true, 'no documented command on the Venus E 3.0');
  assert.ok(get(e3, 'marstek.led'));
  assert.deepEqual(get(e3, 'marstek.work_mode')?.options?.map((o) => o.value), [0, 1]);
  const a = buildMarstekSchema('ad', { model: 'Venus A' });
  assert.equal(get(a, 'marstek.discharge_power_limit')?.max, 1500);
  assert.equal(get(a, 'marstek.depth_of_discharge'), undefined);
});

test('snapshot: ports, BMS values, current direction, capacities and extras', () => {
  const rt = P.decodeRuntime(/** @type {any} */ (P.parseFrame(RUNTIME_E12)).payload);
  const bms = P.decodeBms(/** @type {any} */ (P.parseFrame(BMS_FRAME)).payload);
  const s = marstekSnapshot(rt, bms);
  assert.deepEqual(
    s.ports?.map((p) => [p.id, p.power]),
    [
      ['ac_in', 1993],
      ['ac_out', 0],
      ['backup_out', 0],
    ],
  );
  assert.deepEqual(s.switches, { acOutput: false });
  assert.equal(s.soc, 44, 'the BMS state of charge comes first');
  assert.equal(s.voltage, 53.19);
  assert.equal(s.current, 8.6, 'charging: positive');
  assert.equal(s.cells?.length, 16);
  assert.equal(s.capacityNominal, 100);
  assert.equal(s.capacityRemaining, 18.9);
  assert.deepEqual(
    s.temperatures?.map((t) => [t.id, t.value]),
    [
      ['battery', 26],
      ['mos', 33.8],
      ['t1', 26.4],
      ['t2', 24.7],
      ['t3', 25],
      ['t4', 25.8],
    ],
  );
  assert.equal(s.extra?.remainingEnergy?.value, 0.97);
  assert.equal(s.extra?.designEnergy?.value, 5.12);
  assert.deepEqual(s.alarms, []);
  // Discharging into the house: the current turns negative.
  const out = marstekSnapshot({ ...rt, acPower: 800, backupPower: 50 }, bms);
  assert.equal(out.current, -8.6);
  // Runtime alone (no BMS answer) still gives powers and the state of charge.
  const alone = marstekSnapshot(rt, null);
  assert.equal(alone.soc, 19);
  assert.equal(alone.cells, undefined);
  // Error and warning codes raise alarms.
  const err = marstekSnapshot(rt, { ...bms, errorCode: 4, warningCode: 0x10 });
  assert.deepEqual(
    err.alarms?.map((a) => a.id),
    ['marstek.error', 'marstek.warning'],
  );
});

test('snapshot: a Venus A/D answer lists the active solar inputs and the battery power', () => {
  const p = new Uint8Array(160);
  const v = new DataView(p.buffer);
  v.setInt16(2, -300, true);
  p[11] = 55;
  v.setUint16(107, 4125, true);
  p[109] = 1;
  v.setUint16(110, 0, true);
  p[112] = 0;
  v.setUint16(113, 1800, true);
  p[115] = 1;
  v.setInt16(140, 680, true);
  v.setInt16(144, -120, true);
  p[149] = 85;
  p[152] = 1;
  const rt = P.decodeRuntime(p);
  assert.equal(rt.layout, 'ad');
  assert.equal(rt.depthOfDischarge, 85);
  assert.equal(rt.ledOn, true);
  const s = marstekSnapshot(rt, null);
  assert.deepEqual(
    s.ports?.map((x) => [x.id, x.power]),
    [
      ['ac_in', 300],
      ['ac_out', 0],
      ['solar1_in', 412.5],
      ['solar3_in', 180],
      ['backup_out', 0],
    ],
  );
  assert.equal(s.power, 680);
  assert.equal(s.extra?.gridPower?.value, -120);
});

// ---------------------------------------------------------------------------------------------
// Sessions
// ---------------------------------------------------------------------------------------------

test('session: a Venus E: probe, poll, info, settings and verified writes', { timeout: 20000 }, async () => {
  const c = await connected();
  try {
    const driver = /** @type {any} */ (c.session.driver);
    assert.equal(c.session.definition?.id, 'marstek-ble');
    assert.equal(driver.model, 'Venus E', 'from the advertised name');
    assert.deepEqual(driver.capabilities, { settings: true, writeSettings: true, streaming: false, pollIntervalMs: 2000, minPollIntervalMs: 1000 });
    await waitFor(() => c.snapshots.length >= 1);
    const s = c.snapshots.at(-1);
    assert.equal(s.soc, 62);
    assert.equal(s.cells.length, 16);
    assert.deepEqual(
      s.ports.map((/** @type {any} */ p) => p.id),
      ['ac_in', 'ac_out', 'backup_out'],
    );
    assert.equal(s.ports[1].power, c.sim.state.acPower);
    assert.equal(s.ports[2].power, c.sim.state.backupPower);
    assert.ok(s.current < 0, 'the battery covers the house and the backup load');
    assert.deepEqual(s.switches, { acOutput: true });
    assert.equal(s.extra.chargedTotal.value, 741.2);
    const info = await driver.readInfo();
    assert.equal(info.vendor, MARSTEK_VENDOR);
    assert.equal(info.model, 'Venus E');
    assert.equal(info.softwareVersion, '158');
    assert.equal(info.extra.deviceType.value, 'HMG-50');
    assert.equal(info.extra.commVersion.value, '202409090159');
    const settings = await c.session.loadSettings();
    assert.deepEqual(settings.values, {
      'switch.ac_output': true,
      'marstek.work_mode': 0,
      'marstek.charge_power_limit': 2500,
      'marstek.discharge_power_limit': 800,
      'marstek.depth_of_discharge': 88,
    });
    await driver.writeSetting('marstek.discharge_power_limit', 1200);
    assert.equal(c.sim.state.dischargeLimit, 1200);
    assert.ok(c.sim.received.some((f) => hx(f) === '73 07 23 17 b0 04 f4'));
    await driver.writeSetting('switch.ac_output', false);
    assert.equal(c.sim.state.backupOn, false);
    await driver.writeSetting('marstek.work_mode', 5);
    assert.equal(c.sim.state.workMode, 5);
    await assert.rejects(() => driver.writeSetting('marstek.work_mode', 3), /Invalid value/);
    await assert.rejects(() => driver.writeSetting('marstek.charge_power_limit', 2600), /Invalid value/);
    await assert.rejects(() => driver.writeSetting('marstek.led', true), /Unknown setting/);
    const sent = new Set(c.sim.received.map((f) => f[3]));
    for (const cmd of sent) assert.ok(Object.values(P.CMD).includes(cmd), `only whitelisted commands (0x${cmd.toString(16)})`);
  } finally {
    await c.close();
  }
});

test('session: a value the battery does not take fails after the read-back', { timeout: 15000 }, async () => {
  const c = await connected({ ignoreWrites: true });
  try {
    await assert.rejects(() => /** @type {any} */ (c.session.driver).writeSetting('marstek.depth_of_discharge', 70), /did not take the new value/);
    assert.equal(c.sim.state.depthOfDischarge, 88);
  } finally {
    await c.close();
  }
});

test('probe: a short 0x03 answer (the CT meter) is not taken, silence is not taken', async () => {
  const log = new ProtocolLog();
  const { host, device } = createLinkPair({ log });
  await host.open();
  await device.open();
  const a = P.createAssembler({
    onFrame: (f) => {
      if (P.parseFrame(f)?.cmd === P.CMD.RUNTIME) void device.write(P.encodeFrame(P.CMD.RUNTIME, new Uint8Array(30)));
    },
  });
  const off = device.on('data', (/** @type {Uint8Array} */ c) => a.push(c));
  const driver = /** @type {any} */ (marstekDefinition.create({ link: host, log, profileId: 'direct' }));
  try {
    assert.equal(await driver.probe({ timeout: 800 }), null);
    off();
    assert.equal(await driver.probe({ timeout: 800 }), null);
  } finally {
    driver.dispose();
  }
});

test('detection: a named Venus goes to Marstek first, a JBD still to JBD', { timeout: 20000 }, async () => {
  {
    const log = new ProtocolLog();
    const session = new BmsSession({ registry: new DriverRegistry(drivers), log, pollIntervalMs: 500 });
    /** @type {string[]} */
    const probed = [];
    session.on('detect', (/** @type {any} */ e) => probed.push(e.driverId));
    const handle = fakeBleHandle(log, { attach: (device) => createMarstekSimulator(device, { stepMs: 0, answerDelayMs: 5 }) });
    await session.connect({ kind: 'ble', handle, selection: 'auto' });
    try {
      assert.equal(session.definition?.id, 'marstek-ble');
      assert.deepEqual(probed, ['marstek-ble'], 'the MST_ name ranks Marstek first');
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
  const demo = marstekDefinition.demo;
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
  await session.connect({ kind: 'link', link: host, selection: 'marstek-ble' });
  try {
    await waitFor(() => snapshots.length >= 1);
    assert.equal(snapshots[0].cells.length, 16);
    assert.ok(snapshots[0].ports.length >= 3);
  } finally {
    await session.disconnect();
    sim.stop?.();
  }
});

test('definition: Marstek family, power station, FF00 profile the other way round, names, experimental', () => {
  const d = marstekDefinition;
  assert.deepEqual(marstekDrivers, [d]);
  assert.equal(d.id, 'marstek-ble');
  assert.equal(d.family, 'marstek');
  assert.equal(d.deviceType, 'powerstation');
  assert.equal(d.experimental, true);
  assert.deepEqual(
    d.links.ble?.profiles.map((p) => [p.service, p.notify, p.write]),
    [[0xff00, 0xff02, 0xff01]],
  );
  assert.deepEqual(d.links.ble?.namePrefixes, ['MST_']);
  assert.ok(drivers.includes(d));
  assert.ok(drivers.indexOf(d) > drivers.findIndex((x) => x.id === 'jbd'), 'after the FF00 BMS drivers');
});
