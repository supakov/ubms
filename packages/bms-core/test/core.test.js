import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ProtocolLog, createLinkPair } from '@ubms/transport';
import {
  BmsSession,
  DriverRegistry,
  buildSchema,
  field,
  cellStats,
  deriveSnapshot,
  portTotals,
  IDLE_POWER,
  coerce,
  validateValue,
  validateAll,
  relation,
  alarm,
} from '../src/index.js';
import { serialProfiles, toyDefinition, toyDevice } from './toy.js';

test('cellStats and deriveSnapshot', () => {
  const s = cellStats([3.3, 3.31, 3.29, NaN]);
  assert.equal(s?.count, 3);
  assert.equal(s?.minIndex, 2);
  assert.equal(s?.maxIndex, 1);
  assert.ok(Math.abs((s?.delta ?? 0) - 0.02) < 1e-9);
  const d = deriveSnapshot({ timestamp: 1, voltage: 52, current: -10, capacityRemaining: 50, capacityNominal: 100 });
  assert.equal(d.power, -520);
  assert.equal(d.state, 'discharging');
  assert.equal(d.timeToEmpty, 5);
  const c = deriveSnapshot({ timestamp: 1, voltage: 52, current: 20, capacityRemaining: 50, capacityNominal: 100 });
  assert.equal(c.timeToFull, 2.5);
});

test('portTotals and the state of a power station', () => {
  assert.deepEqual(portTotals([]), { input: undefined, output: undefined });
  assert.deepEqual(
    portTotals([
      { id: 'ac_in', label: 'AC input', direction: 'in', power: 100 },
      { id: 'solar_in', label: 'Solar input', direction: 'in', power: -5 },
      { id: 'ac_out', label: 'AC output', direction: 'out', power: 30 },
      { id: 'usb_out', label: 'USB output', direction: 'out', power: NaN },
    ]),
    { input: 100, output: 30 },
  );
  const out = (power) => [{ id: 'ac_out', label: 'AC output', direction: 'out', power }];
  assert.equal(deriveSnapshot({ timestamp: 1, ports: out(200) }).state, 'discharging');
  assert.equal(deriveSnapshot({ timestamp: 1, ports: out(IDLE_POWER) }).state, 'idle');
  assert.equal(deriveSnapshot({ timestamp: 1, ports: [{ id: 'ac_out', label: 'AC output', direction: 'out', on: true }] }).state, undefined);
  // A state the driver reports wins over the ports.
  assert.equal(deriveSnapshot({ timestamp: 1, state: 'charging', ports: out(200) }).state, 'charging');
  // A current still decides when the device reports one.
  assert.equal(deriveSnapshot({ timestamp: 1, voltage: 50, current: 4, ports: out(200) }).state, 'charging');
});

test('settings schema helpers', () => {
  const ovp = field('cell.ovp', { min: 1.2, max: 4.35 });
  assert.equal(ovp.label, 'Cell overvoltage protection');
  assert.equal(ovp.unit, 'V');
  assert.equal(ovp.step, 0.001);
  const sw = field('switch.charge');
  assert.equal(sw.type, 'boolean');
  const custom = field('x.mode', { label: 'Mode', group: 'x', options: [{ value: 1, label: 'A' }] });
  assert.equal(custom.type, 'enum');
  const schema = buildSchema([custom, sw, ovp], { x: { label: 'Extra' } });
  assert.deepEqual(schema.groups.map((g) => g.id), ['cell_voltage', 'controls', 'x']);
  assert.equal(coerce(ovp, '3,65'), 3.65);
  // An emptied number input is not a value (Number('') would be 0).
  assert.equal(coerce(ovp, ''), undefined);
  assert.equal(coerce(ovp, '  '), undefined);
  assert.equal(coerce(ovp, '0'), 0);
  assert.equal(coerce(ovp, 0), 0);
  assert.equal(coerce(custom, '1'), 1);
  assert.equal(coerce(custom, '7'), undefined);
  assert.deepEqual(validateValue(ovp, 5), { message: 'Maximum is {max}', params: { max: 4.35, unit: 'V' } });
  assert.equal(validateValue(ovp, 3.6), null);
  const ovpr = field('cell.ovpr', { validate: relation('cell.ovpr', '<', 'cell.ovp', 'Recovery must be below protection') });
  const s2 = buildSchema([ovp, ovpr]);
  assert.deepEqual(validateAll(s2, { 'cell.ovp': 3.6, 'cell.ovpr': 3.7 }), { 'cell.ovpr': 'Recovery must be below protection' });
  assert.equal(alarm('short_circuit').severity, 'protection');
});

// ---- The toy protocol of toy.js exercises the session.
const toy = toyDefinition({ id: 'toy', links: serialProfiles });

test('BmsSession: direct link, polling, settings write with verification', async () => {
  const log = new ProtocolLog();
  const registry = new DriverRegistry([toy]);
  const session = new BmsSession({ registry, log, pollIntervalMs: 30 });
  const { host, device } = createLinkPair({ log, deviceChunkSize: 3 });
  await device.open();
  toyDevice(device);
  const states = [];
  session.on('state', (s) => states.push(s.state));
  const snapshots = [];
  session.on('snapshot', (s) => snapshots.push(s));
  await session.connect({ kind: 'link', link: host, selection: 'toy' });
  assert.equal(session.state, 'connected');
  assert.equal(session.variant, 'v7');
  await new Promise((r) => setTimeout(r, 120));
  assert.ok(snapshots.length >= 2, 'poll loop produces snapshots');
  assert.equal(snapshots[0].voltage, 52.34);
  assert.equal(snapshots[0].cellStats.count, 2);
  assert.ok(session.history.points.length >= 2);

  const settings = await session.loadSettings();
  assert.equal(settings.values['cell.ovp'], 3.65);
  const results = await session.writeSettings([
    { id: 'cell.ovp', value: 3.6 },
    { id: 'cell.ovp', value: 9 },
    { id: 'nope', value: 1 },
  ]);
  assert.deepEqual(
    results.map((r) => [r.ok, r.verified ?? null]),
    [
      [true, true],
      [false, null],
      [false, null],
    ],
  );
  assert.equal(session.settings.values['cell.ovp'], 3.6);
  await session.disconnect();
  assert.equal(session.state, 'idle');
  assert.deepEqual(states.slice(0, 3), ['connecting', 'detecting', 'connected']);
});

test('BmsSession: serial detection tries profiles and reports failure', async () => {
  const log = new ProtocolLog();
  const silent = toyDefinition({ id: 'silent', family: 'silent', links: serialProfiles });
  const registry = new DriverRegistry([silent, toy]);
  const session = new BmsSession({ registry, log, pollIntervalMs: 30, probeTimeoutMs: 100 });
  let opened = 0;
  const port = {
    async openLink() {
      opened++;
      const { host, device } = createLinkPair({ log });
      await host.open();
      await device.open();
      // only the second profile attempt gets a responsive device
      if (opened === 2) toyDevice(device);
      return host;
    },
  };
  const detections = [];
  session.on('detect', (d) => detections.push(d.driverId));
  await session.connect({ kind: 'serial', handle: port, selection: 'auto' });
  assert.equal(session.definition.id, 'toy');
  assert.deepEqual(detections, ['silent', 'toy']);
  await session.disconnect();

  opened = 10;
  await assert.rejects(session.connect({ kind: 'serial', handle: port, selection: 'auto' }), /No supported BMS protocol/);
  assert.equal(session.state, 'error');
});

test('DriverRegistry builds chooser filters and ranks candidates', () => {
  const a = {
    id: 'a-ble',
    family: 'a',
    vendor: 'A',
    protocol: 'A',
    deviceType: 'bms',
    links: { ble: { namePrefixes: ['AAA'], profiles: [{ id: 'p', service: 0xffe0, notify: 0xffe1, write: 0xffe1 }] } },
    create: () => null,
  };
  const b = {
    id: 'b-ble',
    family: 'b',
    vendor: 'B',
    protocol: 'B',
    deviceType: 'bms',
    links: { ble: { namePrefixes: ['BBB'], namePatterns: [/^B-\d+/], profiles: [{ id: 'q', service: 0xfff0, notify: 0xfff1, write: 0xfff2 }] } },
    create: () => null,
  };
  const reg = new DriverRegistry([a, b]);
  const all = reg.bleRequest();
  assert.equal(all.filterable, true);
  assert.equal(all.request.filters.length, 2);
  assert.equal(all.request.optionalServices.length, 2);
  const onlyB = reg.bleRequest({ selection: 'b' });
  assert.deepEqual(onlyB.request.filters, [{ namePrefix: 'BBB' }]);
  const showAll = reg.bleRequest({ showAll: true });
  assert.equal(showAll.request.acceptAllDevices, true);
  const ranked = reg.bleCandidates({ name: 'B-123', services: ['0000ffe0-0000-1000-8000-00805f9b34fb', '0000fff0-0000-1000-8000-00805f9b34fb'] });
  assert.deepEqual(ranked.map((c) => c.definition.id), ['b-ble', 'a-ble']);
  const filtered = reg.bleCandidates({ name: 'x', services: ['0000ffe0-0000-1000-8000-00805f9b34fb'] });
  assert.deepEqual(filtered.map((c) => c.definition.id), ['a-ble']);
});

test('DriverRegistry: family prefix wins over a driver with the same id', () => {
  const mk = (id, family) => ({ id, family, vendor: family, protocol: id, deviceType: 'bms', links: { serial: { profiles: [{ id: `${id}-p`, baudRate: 9600 }] } }, create: () => null });
  const reg = new DriverRegistry([mk('daly-modbus', 'daly'), mk('daly', 'daly'), mk('jk-ble', 'jk')]);
  assert.deepEqual(reg.select('daly').map((d) => d.id), ['daly']);
  assert.deepEqual(reg.select('family:daly').map((d) => d.id), ['daly-modbus', 'daly']);
  assert.deepEqual(reg.select('jk').map((d) => d.id), ['jk-ble']);
  assert.deepEqual(reg.serialCandidates({ selection: 'family:daly' }).map((c) => c.definition.id), ['daly-modbus', 'daly']);
});

test('DriverRegistry: a serial definition with autoDetect false is tried only when selected', () => {
  const mk = (id, family, autoDetect) => ({ id, family, vendor: family, protocol: id, deviceType: 'bms', links: { serial: { autoDetect, profiles: [{ id: `${id}-p`, baudRate: 9600 }] } }, create: () => null });
  const reg = new DriverRegistry([mk('x-rs485', 'x', undefined), mk('x-can', 'x', false), mk('y', 'y', undefined)]);
  const ids = (selection) => reg.serialCandidates({ selection }).map((c) => c.definition.id);
  assert.deepEqual(ids('auto'), ['x-rs485', 'y']);
  assert.deepEqual(ids('family:x'), ['x-rs485']);
  assert.deepEqual(ids('x-can'), ['x-can']);
});

test('DriverRegistry: probeBefore puts a definition in front of a single chosen driver', () => {
  const ble = { profiles: [{ id: 'p', service: 0xfff0, notify: 0xfff1, write: 0xfff2 }], namePrefixes: ['DL-'], namePatterns: [/^DL-/] };
  const serial = { profiles: [{ id: 's', baudRate: 9600 }] };
  /** @param {string} id @param {Record<string, any>} [extra] */
  const mk = (id, extra = {}) => ({ id, family: 'x', vendor: 'X', protocol: id, deviceType: 'bms', links: { ble, serial }, create: () => null, ...extra });
  const reg = new DriverRegistry([
    mk('x-balancer', { deviceType: 'balancer', probeBefore: ['x-bms', 'x-late'] }),
    mk('x-bms'),
    mk('x-classic'),
    mk('x-late'),
    mk('x-plugin', { probeBefore: ['x-bms'] }),
  ]);
  const ble1 = (/** @type {string} */ selection) => reg.bleCandidates({ name: 'DL-1', selection }).map((c) => c.definition.id);
  const ser = (/** @type {string} */ selection) => reg.serialCandidates({ selection }).map((c) => c.definition.id);
  // A type choice or a recent device naming the BMS driver still probes the balancer first.
  assert.deepEqual(ble1('x-bms'), ['x-balancer', 'x-bms']);
  assert.deepEqual(ser('x-bms'), ['x-balancer', 'x-bms']);
  assert.deepEqual(ble1('x-late'), ['x-balancer', 'x-late']);
  assert.deepEqual(ble1('x-classic'), ['x-classic'], 'not named');
  assert.deepEqual(ble1('x-balancer'), ['x-balancer']);
  // Only earlier registered definitions count: a later one (a plugin) never delays a built-in choice.
  assert.ok(!ble1('x-bms').includes('x-plugin'));
  // Automatic and family selections keep the registration order, without duplicates.
  assert.deepEqual(ble1('auto'), ['x-balancer', 'x-bms', 'x-classic', 'x-late', 'x-plugin']);
  assert.deepEqual(ser('family:x'), ['x-balancer', 'x-bms', 'x-classic', 'x-late', 'x-plugin']);
  // The type selector itself still lists one definition for a single choice.
  assert.deepEqual(reg.select('x-bms').map((d) => d.id), ['x-bms']);
  // A balancer kept out of serial detection is not put in front of a serial choice either.
  const reg2 = new DriverRegistry([mk('y-balancer', { probeBefore: ['y-bms'], links: { serial: { ...serial, autoDetect: false } } }), mk('y-bms')]);
  assert.deepEqual(reg2.serialCandidates({ selection: 'y-bms' }).map((c) => c.definition.id), ['y-bms']);
});

test('noDeviceValues: a schema whose device fields all came back empty', async () => {
  const { noDeviceValues } = await import('../src/session.js');
  const { buildSchema, field } = await import('../src/settings.js');
  const schema = buildSchema([
    field('cell.ovp'),
    field('x.password', { type: 'text', meta: { kind: 'local' } }),
    field('x.restart', { type: 'action' }),
  ]);
  assert.equal(noDeviceValues(schema, {}), true);
  assert.equal(noDeviceValues(schema, { 'cell.ovp': null, 'x.password': 'secret' }), true, 'app kept values do not count');
  assert.equal(noDeviceValues(schema, { 'cell.ovp': 3.65 }), false);
  assert.equal(noDeviceValues(schema, { 'cell.ovp': 0 }), false, 'zero is a value');
  assert.equal(noDeviceValues(buildSchema([field('x.password', { type: 'text', meta: { kind: 'local' } })]), {}), false, 'nothing read from the device');
  assert.equal(noDeviceValues(null, {}), false);
});

