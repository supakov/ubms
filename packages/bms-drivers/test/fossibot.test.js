import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ProtocolLog, canonicalUuid, createLinkPair, fromHex, hex, sleep } from '@ubms/transport';
import { BmsSession, DriverRegistry, fieldMap, portTotals } from '@ubms/bms-core';
import {
  FOSSIBOT_VENDOR,
  buildFossibotSchema,
  createFossibotSimulator,
  fieldValue,
  fossibotDefinition,
  fossibotDrivers,
  fossibotProtocol as P,
  fossibotSnapshot,
  statusProblem,
  writeRaw,
} from '../src/fossibot/index.js';
import { drivers } from '../src/index.js';

/** @param {string} s */
const bytes = (s) => fromHex(s.replace(/\s+/g, ''));
/** Hex with a space between bytes. @param {Uint8Array} b */
const hx = (b) => (hex(b).match(/../g) ?? []).join(' ');

/** @param {() => any} cond @param {number} [timeout] */
async function waitFor(cond, timeout = 6000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    if (cond()) return;
    await sleep(20);
  }
  assert.fail('condition not met in time');
}

/** Captures of a US unit (spec 9; Ylianst/ESP-FBot internals/README.md), CRC high byte first. */
const CAPTURE_INPUT = `11 04 00 00 00 50 00 00 00 00 00 02 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00
00 00 00 00 00 00 00 00 00 00 00 00 02 58 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00
00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00
00 00 00 00 30 00 40 00 00 00 00 00 00 00 00 00 00 00 03 14 00 00 03 A5 00 00 00 00 AB F1 00 00
00 00 00 FF FF FF 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00
00 00 00 00 00 00 98 33`;
const CAPTURE_HOLDING = `11 03 00 00 00 50 00 00 00 00 00 FF FF FF 00 00 00 01 00 00 00 00 00 00 00 00 00 00 06 00 00 09
00 02 05 DC 00 00 07 D0 00 14 00 73 06 40 00 14 03 00 00 E9 00 00 00 00 00 00 00 00 00 00 00 00
00 00 01 19 01 0A 02 03 00 00 00 00 00 00 00 00 00 03 00 00 00 00 02 50 0F 04 00 00 00 00 00 00
00 00 00 00 00 26 00 18 00 1B 00 24 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 03 01 E0
01 E0 01 2C 00 00 00 00 00 00 00 00 03 E8 00 05 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00
00 00 00 00 00 00 CD 09`;

test('protocol: requests and commands of the sources (spec 4, 7)', () => {
  assert.equal(hx(P.encodeRead(P.FN.READ_INPUT)), '11 04 00 00 00 50 A6 F2');
  assert.equal(hx(P.encodeRead(P.FN.READ_HOLDING)), '11 03 00 00 00 50 66 47');
  assert.equal(hx(P.encodeRead(P.FN.READ_INPUT, 58, 3)), '11 04 00 3A 00 03 96 92');
  assert.equal(hx(P.encodeWrite(24, 1)), '11 06 00 18 00 01 9D CA', 'USB on');
  assert.equal(hx(P.encodeWrite(24, 0)), '11 06 00 18 00 00 5D 0B', 'USB off');
  assert.equal(hx(P.encodeWrite(27, 3)), '11 06 00 1B 00 03 5C BB', 'light SOS');
  assert.equal(hx(P.encodeWrite(57, 1)), '11 06 00 39 00 01 97 9A', 'silent charging on');
  assert.equal(hx(P.encodeWrite(13, 5)), '11 06 00 0D 00 05 9A DA', 'AC charge level 5');
  assert.equal(hx(P.encodeWrite(64, 1)), '11 06 00 40 00 01 4E 4B', 'power off (never sent by the driver)');
  assert.equal(hx(P.encodeWrite(68, 5)), '11 06 00 44 00 05 4C 0B');
});

test('protocol: the captured status and settings frames (spec 9)', () => {
  const input = bytes(CAPTURE_INPUT);
  const holding = bytes(CAPTURE_HOLDING);
  assert.equal(input.length, 168);
  assert.ok(P.crcOk(input) && P.crcOk(holding), 'CRC high byte first');
  /** @type {string[]} */
  const frames = [];
  const a = P.createAssembler({ onFrame: (f) => frames.push(hx(f)) });
  const stream = Uint8Array.from([0x00, 0x41, ...input, ...holding]);
  for (let i = 0; i < stream.length; i += 20) a.push(stream.subarray(i, i + 20));
  assert.deepEqual(frames, [hx(input), hx(holding)]);
  const r = P.registersOf(input);
  assert.equal(r.length, 80);
  assert.deepEqual(
    [r[2], r[19], r[47], r[48], r[54], r[56], r[59], r[62], r[63]],
    [2, 600, 0x3000, 0x4000, 788, 933, 44017, 255, 65535],
  );
  assert.equal(statusProblem(r), null);
  const h = P.registersOf(holding);
  assert.deepEqual([h[11], h[13], h[14], h[32], h[60], h[62], h[67], h[68]], [0x0600, 2, 1500, 515, 480, 300, 1000, 5]);
  assert.equal(P.describe(P.encodeRead(P.FN.READ_INPUT), 'tx')?.name, 'Read status 0 x 80');
  assert.equal(P.describe(input, 'rx')?.name, 'Status (80 registers)');
});

test('snapshot: the captured idle unit', () => {
  const s = fossibotSnapshot(P.registersOf(bytes(CAPTURE_INPUT)));
  assert.equal(s.soc, 93.3);
  assert.equal(s.capacityFull, 78.8);
  assert.deepEqual(s.switches, { acOutput: false, carOutput: false, usbOutput: false });
  assert.deepEqual(portTotals(s.ports), { input: 0, output: 0 });
  assert.equal(s.timeToEmpty, undefined, 'the idle value 44017 is not a time');
  assert.equal(s.extra?.acFrequency, undefined, 'the output frequency is only shown while AC is on');
  assert.equal(s.alarms?.length, 0);
});

test('snapshot: outputs, power split, extension batteries and the error code', () => {
  const r = new Array(80).fill(0);
  Object.assign(r, { 3: 0, 4: 350, 6: 350, 8: 78, 18: 2300, 19: 500, 30: 50, 34: 150, 39: 520, 41: 0x0200 | 0x0800, 53: 760, 56: 455, 59: 300 });
  let s = fossibotSnapshot(r);
  const port = (/** @type {string} */ id) => s.ports?.find((p) => p.id === id);
  assert.equal(port('usb_out')?.power, 20);
  assert.equal(port('ac_out')?.power, 500, 'total minus USB');
  assert.equal(port('ac_out')?.voltage, 230);
  assert.equal(port('dc_out')?.power, undefined);
  assert.equal(s.extra?.acFrequency.value, 50);
  assert.equal(s.extra?.ext1.value, 75);
  assert.equal(s.extra?.errorCode.value, 78);
  assert.equal(s.alarms?.[0].id, 'fossibot.error');
  assert.equal(s.timeToEmpty, 5);
  assert.equal(s.state, undefined, 'state is derived when published');
  // Both AC and 12 V on: their power cannot be split.
  r[41] = 0x0800 | 0x0400;
  s = fossibotSnapshot(r);
  assert.equal(port('ac_out')?.label, 'AC and 12 V outputs');
  assert.equal(port('ac_out')?.power, 500);
  assert.equal(port('dc_out')?.power, undefined);
  assert.equal(port('dc_out')?.on, true);
  r[41] = 0x0400;
  s = fossibotSnapshot(r);
  assert.equal(port('dc_out')?.power, 500);
  assert.equal(port('ac_out')?.on, false);
});

test('settings: decoding of the captured holding registers and the write whitelist', () => {
  const schema = buildFossibotSchema();
  const fields = fieldMap(schema);
  const h = P.registersOf(bytes(CAPTURE_HOLDING));
  /** @param {string} id */
  const value = (id) => fieldValue(/** @type {any} */ (fields.get(id)), h);
  assert.equal(value('fossibot.ac_charge_level'), 2);
  assert.equal(value('switch.ac_output'), false);
  assert.equal(value('station.charge_limit'), 100);
  assert.equal(value('station.discharge_limit'), 0);
  assert.equal(value('fossibot.max_charge_power'), 1500);
  assert.equal(value('fossibot.auto_shutdown'), 5);
  /** @param {string} id @param {any} v */
  const raw = (id, v) => writeRaw(/** @type {any} */ (fields.get(id)), v);
  assert.equal(raw('station.charge_limit', 90), 900);
  assert.equal(raw('station.charge_limit', 101), undefined);
  assert.equal(raw('fossibot.ac_charge_level', 6), undefined);
  assert.equal(raw('fossibot.light', 3), 3);
  assert.equal(raw('switch.usb_output', 1), undefined, 'booleans only');
  assert.equal(raw('fossibot.auto_shutdown', 0), undefined, 'register 68 is never written');
  const registers = [...fields.values()].filter((f) => !f.readOnly).map((f) => f.meta.register);
  assert.deepEqual(registers.sort((a, b) => a - b), [13, 24, 25, 26, 27, 56, 57, 66, 67]);
});

/**
 * Session on a direct link to a simulator.
 * @param {Parameters<typeof createFossibotSimulator>[1]} simOpts
 */
async function connected(simOpts = {}) {
  const log = new ProtocolLog();
  const session = new BmsSession({ registry: new DriverRegistry(fossibotDrivers), log, pollIntervalMs: 200 });
  const { host, device } = createLinkPair({ log, deviceChunkSize: 20 });
  await device.open();
  const sim = createFossibotSimulator(device, { stepMs: 0, answerDelayMs: 5, ...simOpts });
  /** @type {any[]} */
  const snapshots = [];
  session.on('snapshot', (s) => snapshots.push(s));
  await session.connect({ kind: 'link', link: host, selection: 'fossibot-ble' });
  return {
    session,
    sim,
    snapshots,
    async close() {
      await session.disconnect();
      sim.stop();
    },
  };
}

test('session: probe, poll, info, settings and verified writes', async () => {
  const c = await connected();
  try {
    const driver = /** @type {any} */ (c.session.driver);
    assert.equal(c.session.definition?.id, 'fossibot-ble');
    assert.equal(driver.lastInfo.model, 'Fossibot');
    await waitFor(() => c.snapshots.length >= 1);
    const s = c.snapshots.at(-1);
    assert.equal(s.soc, 64);
    assert.deepEqual(s.switches, { acOutput: true, carOutput: false, usbOutput: true });
    assert.equal(s.ports.find((/** @type {any} */ p) => p.id === 'solar_in').power, c.sim.input[4]);
    const info = await driver.readInfo();
    assert.equal(info.vendor, FOSSIBOT_VENDOR);
    assert.equal(info.softwareVersion, '515');
    const settings = await c.session.loadSettings();
    assert.equal(settings.values['fossibot.ac_charge_level'], 2);
    assert.equal(settings.values['switch.usb_output'], true);
    await driver.writeSetting('switch.car_output', true);
    assert.equal(c.sim.holding[25], 1);
    await driver.writeSetting('station.charge_limit', 90);
    assert.equal(c.sim.holding[67], 900);
    await assert.rejects(() => driver.writeSetting('fossibot.auto_shutdown', 0), /read only/);
    await assert.rejects(() => driver.writeSetting('fossibot.ac_charge_level', 9), /Invalid value/);
    const written = c.sim.received.filter((f) => f[1] === 6).map((f) => (f[2] << 8) | f[3]);
    assert.deepEqual(written, [25, 67]);
  } finally {
    await c.close();
  }
});

test('session: a write the station echoes but ignores fails after the read-back', async () => {
  const c = await connected({ ignoreWrites: [26] });
  try {
    await assert.rejects(() => /** @type {any} */ (c.session.driver).writeSetting('switch.ac_output', false), /did not take the new value/);
  } finally {
    await c.close();
  }
});

test('session: an AFERIY unit is named by its model constant', async () => {
  const c = await connected({ aferiy: true });
  try {
    assert.equal(/** @type {any} */ (c.session.driver).lastInfo.model, 'AFERIY');
  } finally {
    await c.close();
  }
});

test('detection: the A002 service leads to the Fossibot driver', async () => {
  const log = new ProtocolLog();
  const session = new BmsSession({ registry: new DriverRegistry(drivers), log, pollIntervalMs: 500 });
  /** @type {any[]} */
  const sims = [];
  const handle = {
    name: 'POWER-1A2B',
    connected: false,
    async connect() {
      this.connected = true;
    },
    async disconnect() {
      this.connected = false;
    },
    async discover() {
      return [0xa002, 0x1800].map((s) => ({ uuid: canonicalUuid(s), characteristics: [] }));
    },
    /** @param {{ chunkSize?: number }} profile */
    async openChannel(profile) {
      const { host, device } = createLinkPair({ log, deviceChunkSize: profile.chunkSize ?? 20 });
      await host.open();
      await device.open();
      sims.push(createFossibotSimulator(device, { stepMs: 0, answerDelayMs: 5 }));
      return host;
    },
  };
  await session.connect({ kind: 'ble', handle, selection: 'auto' });
  try {
    assert.equal(session.definition?.id, 'fossibot-ble');
  } finally {
    await session.disconnect();
    sims.forEach((s) => s.stop());
  }
});

test('definition: Fossibot family, power station, A002 profile, experimental', () => {
  const d = fossibotDefinition;
  assert.deepEqual(fossibotDrivers, [d]);
  assert.equal(d.deviceType, 'powerstation');
  assert.equal(d.experimental, true);
  assert.deepEqual(
    d.links.ble?.profiles.map((p) => [p.service, p.notify, p.write]),
    [[0xa002, 0xc305, 0xc304]],
  );
  assert.ok(d.demo && /\(demo\)$/.test(d.demo.name));
});
