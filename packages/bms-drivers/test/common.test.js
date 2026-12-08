// The shared layer of the driver families (src/common/): Modbus framing, simulator plumbing, the
// ChannelDriver base class and the small helpers. The families' own tests cover them in use.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ProtocolLog, createLinkPair, sleep } from '@ubms/transport';
import { buildSchema, field, fieldMap } from '@ubms/bms-core';
import { ChannelDriver } from '../src/common/channel-driver.js';
import { TEMP_LABELS } from '../src/common/labels.js';
import { gattProfile, serialProfile } from '../src/common/links.js';
import * as M from '../src/common/modbus.js';
import { extremes, replier, serve } from '../src/common/sim.js';
import {
  asNoAnswer,
  asciiField,
  clamp,
  compact,
  confirmWrite,
  errorText,
  h2,
  h4,
  isSerialLink,
  isTimeout,
  mostSevere,
  orNoAnswer,
  round1,
  waitUntil,
  within,
  z,
} from '../src/common/util.js';
import { PROT_ABOVE_REC, PROT_BELOW_REC, REC_ABOVE_PROT, REC_BELOW_PROT, allOf, packWarning, recoveryPair } from '../src/common/validators.js';
import { bytes, hx, waitFor } from './helpers.js';

/** A request timeout as FrameChannel reports it. */
const timeoutError = () => Object.assign(new Error('Timeout'), { code: 'TIMEOUT' });

// ---------------------------------------------------------------------------------------------
// Modbus
// ---------------------------------------------------------------------------------------------

test('modbus: encoders and CRC in both byte orders (public Modbus examples and captured frames)', () => {
  // The Modbus examples of simplymodbus.ca (CRC low byte first).
  assert.equal(hx(M.encodeReadRequest(0x11, 0x03, 0x006b, 3)), '11 03 00 6B 00 03 76 87');
  assert.equal(hx(M.encodeReadResponse(0x11, 0x03, [0xae41, 0x5652, 0x4340])), '11 03 06 AE 41 56 52 43 40 49 AD');
  assert.equal(hx(M.encodeWriteMultiple(0x11, 0x0001, [0x000a, 0x0102])), '11 10 00 01 00 02 04 00 0A 01 02 C6 F0');
  assert.equal(hx(M.encodeException(0x01, 0x03, 0x02)), '01 83 02 C0 F1');
  // BLUETTI AC200PL (docs/protocols/bluetti.md 6.2) and the Daly 0x10 without a byte count (daly.json).
  assert.equal(hx(M.encodeReadRequest(0x01, 0x03, 36, 8)), '01 03 00 24 00 08 04 07');
  assert.equal(hx(M.encodeWriteSingle(0x01, 3008, 1)), '01 06 0B C0 00 01 4A 12');
  assert.equal(hx(M.encodeWriteMultiple(0xd2, 0x00d4, [0x180b, 0x0709, 0x341c], { byteCount: false })), 'D2 10 00 D4 00 03 18 0B 07 09 34 1C F7 D8');
  // Fossibot (docs/protocols/fossibot.md 4, 7): CRC high byte first.
  assert.equal(hx(M.encodeReadRequest(0x11, 0x04, 0, 80, 'be')), '11 04 00 00 00 50 A6 F2');
  assert.equal(hx(M.encodeWriteSingle(0x11, 24, 1, 'be')), '11 06 00 18 00 01 9D CA');
  assert.equal(hx(M.withModbusCrc([0x11, 0x04, 0x00, 0x00, 0x00, 0x50])), '11 04 00 00 00 50 F2 A6');

  assert.ok(M.modbusCrcOk(bytes('11 03 00 6B 00 03 76 87')));
  assert.ok(!M.modbusCrcOk(bytes('11 03 00 6B 00 03 87 76')), 'swapped CRC bytes');
  assert.ok(M.modbusCrcOk(bytes('11 04 00 00 00 50 A6 F2'), 'be'));
  assert.ok(!M.modbusCrcOk(bytes('11 04 00 00 00 50 A6 F2')), 'the high byte first order is not the default');
  assert.ok(!M.modbusCrcOk(bytes('01 C0 F1')), 'shorter than 4 bytes');
  // Values wider than a byte are cut to 8 or 16 bits as the copies in the families did.
  assert.equal(hx(M.encodeWriteSingle(0x01, 1, 0x1ffff)), hx(M.encodeWriteSingle(0x01, 1, 0xffff)));
});

test('modbus: response and request lengths, register values', () => {
  const read = M.encodeReadResponse(0x01, 0x03, [1, 2, 3]);
  assert.equal(M.modbusResponseLength(read.subarray(0, 1)), 0, 'no function yet');
  assert.equal(M.modbusResponseLength(read.subarray(0, 2)), 0, 'no byte count yet');
  assert.equal(M.modbusResponseLength(read), 11);
  assert.equal(M.modbusResponseLength(read, 6), 11);
  assert.equal(M.modbusResponseLength(read, 4), -1, 'another byte count than expected');
  assert.equal(M.modbusResponseLength(bytes('01 03 00')), -1, 'zero byte count');
  assert.equal(M.modbusResponseLength(bytes('01 03 05')), 10, 'odd byte count');
  assert.equal(M.modbusResponseLength(bytes('01 03 05'), undefined, { rejectOdd: true }), -1);
  assert.equal(M.modbusResponseLength(bytes('01 06')), 8);
  assert.equal(M.modbusResponseLength(bytes('01 10')), 8);
  assert.equal(M.modbusResponseLength(bytes('01 83')), 5);
  assert.equal(M.modbusResponseLength(bytes('01 04')), -1, 'other functions');

  assert.equal(M.modbusRequestLength(bytes('01')), 0);
  assert.equal(M.modbusRequestLength(bytes('01 03')), 8);
  assert.equal(M.modbusRequestLength(bytes('01 06')), 8);
  assert.equal(M.modbusRequestLength(bytes('01 10 00 00 00')), 0, 'no count yet');
  assert.equal(M.modbusRequestLength(bytes('01 10 00 00 00 02')), 13);
  assert.equal(M.modbusRequestLength(bytes('01 10 00 00 00 02'), { byteCount: false }), 12);
  assert.equal(M.modbusRequestLength(bytes('01 10 00 00 00 00')), -1, 'count 0');
  assert.equal(M.modbusRequestLength(bytes('01 10 00 00 00 7C')), -1, 'count 124');
  assert.equal(M.modbusRequestLength(bytes('01 04')), -1);

  assert.deepEqual(M.modbusRegisters(read), [1, 2, 3]);
  // A byte count beyond the frame: only `clamp` stops at the CRC.
  const short = bytes('01 03 08 00 01 00 02 AA BB');
  assert.deepEqual(M.modbusRegisters(short, { clamp: true }), [1, 2]);
  assert.throws(() => M.modbusRegisters(short), RangeError, 'checked reads without clamp');
});

test('modbus: the assemblers split joined frames, skip foreign bytes and check the CRC', () => {
  /** @type {string[]} */
  const frames = [];
  /** @type {string[]} */
  const discarded = [];
  const host = M.createResponseAssembler({ onFrame: (f) => frames.push(hx(f)), onDiscard: (b) => discarded.push(hx(b)), addresses: [0xd2] });
  const a = M.encodeReadResponse(0xd2, 0x03, [0x1234]);
  const b = M.encodeWriteSingle(0xd2, 0x00a5, 1);
  const bad = Uint8Array.from(a);
  bad[4] ^= 0xff;
  host.push(Uint8Array.from([0x41, 0x54, ...bad, ...a, ...b]));
  assert.deepEqual(frames, [hx(a), hx(b)]);
  assert.ok(discarded.length > 0);

  /** @type {string[]} */
  const requests = [];
  const device = M.createRequestAssembler({ onFrame: (f) => requests.push(hx(f)), addresses: [0xd2], byteCount: false });
  const write = M.encodeWriteMultiple(0xd2, 0x000c, [1, 2], { byteCount: false });
  assert.equal(hx(write), 'D2 10 00 0C 00 02 00 01 00 02 7D 65', 'daly.json');
  const read = M.encodeReadRequest(0xd2, 0x03, 0, 62);
  for (const chunk of [write.subarray(0, 5), write.subarray(5), read]) device.push(chunk);
  assert.deepEqual(requests, [hx(write), hx(read)]);
});

// ---------------------------------------------------------------------------------------------
// Simulator plumbing
// ---------------------------------------------------------------------------------------------

test('sim: replier answers at once, after a delay, in chunks, and not on a closed link', async () => {
  const { host, device } = createLinkPair();
  await host.open();
  await device.open();
  /** @type {string[]} */
  const got = [];
  host.on('data', (/** @type {Uint8Array} */ c) => got.push(hx(c)));
  const frame = bytes('01 02 03 04 05 06 07 08 09 0A');

  replier(device, 0)(frame);
  await waitFor(() => got.length === 1);
  assert.deepEqual(got, [hx(frame)]);

  got.length = 0;
  const chunked = replier(device, 0, { chunk: 4 });
  chunked(frame);
  await waitFor(() => got.length === 3);
  assert.deepEqual(got, ['01 02 03 04', '05 06 07 08', '09 0A']);

  got.length = 0;
  const late = replier(device, 30);
  const t0 = Date.now();
  late(frame);
  await sleep(5);
  assert.equal(got.length, 0, 'not before the delay');
  await waitFor(() => got.length === 1);
  assert.ok(Date.now() - t0 >= 25);
  late(frame, 0);
  await waitFor(() => got.length === 2, 1000);

  got.length = 0;
  late(frame);
  await device.close();
  await sleep(60);
  assert.deepEqual(got, [], 'the link closed before the answer');
});

test('sim: serve feeds the assembler, steps the model and stops; extremes', async () => {
  const { host, device } = createLinkPair();
  await host.open();
  await device.open();
  /** @type {number[]} */
  const pushed = [];
  /** @type {number[]} */
  const steps = [];
  const stop = serve(device, { push: (c) => pushed.push(c.length) }, (dt) => steps.push(dt), 10);
  await host.write(bytes('01 02 03'));
  await waitFor(() => pushed.length === 1 && steps.length >= 2);
  assert.deepEqual(pushed, [3]);
  assert.ok(steps.every((dt) => dt === 0.01));
  stop();
  const n = steps.length;
  await host.write(bytes('04'));
  await sleep(40);
  assert.deepEqual(pushed, [3], 'unsubscribed');
  assert.equal(steps.length, n, 'timer stopped');

  const noTimer = serve(device, { push: () => {} }, () => steps.push(-1), 0);
  await sleep(20);
  assert.ok(!steps.includes(-1), 'stepMs 0: no timer');
  noTimer();

  assert.deepEqual(extremes([3.3, 3.1, 3.4, 3.1, 3.4]), { min: 3.1, max: 3.4, minIndex: 1, maxIndex: 2 });
  assert.deepEqual(extremes([2]), { min: 2, max: 2, minIndex: 0, maxIndex: 0 });
});

// ---------------------------------------------------------------------------------------------
// ChannelDriver
// ---------------------------------------------------------------------------------------------

test('ChannelDriver: schema, writable fields, log source and dispose', () => {
  const log = new ProtocolLog();
  const definition = /** @type {any} */ ({ id: 'x-test' });
  const bare = new ChannelDriver(definition, /** @type {any} */ ({ link: null, log }));
  assert.equal(bare.getSettingsSchema(), null, 'no schema');
  bare.dispose();

  const d = /** @type {any} */ (new ChannelDriver(definition, /** @type {any} */ ({ link: null, log })));
  d.schema = buildSchema([field('cell.ovp', { min: 3, max: 4 }), field('cell.ovpr', { min: 3, max: 4, readOnly: true }), field('x.count', { label: 'Count', meta: { register: 'none' } })]);
  d.fields = fieldMap(d.schema);
  assert.equal(d.getSettingsSchema(), d.schema);
  assert.equal(d.writableField('cell.ovp').id, 'cell.ovp');
  assert.throws(() => d.writableField('nope'), /^Error: Unknown setting$/);
  assert.throws(() => d.writableField('cell.ovpr'), /^Error: This value is read only$/);
  assert.throws(() => d.writableField('x.count', (/** @type {any} */ f) => typeof f.meta?.register !== 'number'), /read only/);
  const other = fieldMap(buildSchema([field('cell.uvp', { min: 2, max: 3 })]));
  assert.equal(d.writableField('cell.uvp', undefined, other).id, 'cell.uvp');

  d.logWarn('warned');
  d.logEvent('happened');
  const entries = log.entries().map((e) => ({ kind: e.kind, text: e.text, source: e.source }));
  assert.deepEqual(entries, [
    { kind: 'warn', text: 'warned', source: 'x-test' },
    { kind: 'event', text: 'happened', source: 'x-test' },
  ]);

  let stopped = 0;
  d.channel = { stop: () => stopped++ };
  let removed = 0;
  d.on('snapshot', () => {});
  const remove = d.removeAllListeners.bind(d);
  d.removeAllListeners = () => {
    removed++;
    remove();
  };
  d.dispose();
  assert.equal(stopped, 1);
  assert.equal(removed, 1, 'BaseDriver.dispose still runs');
});

// ---------------------------------------------------------------------------------------------
// Helpers of util.js
// ---------------------------------------------------------------------------------------------

test('util: confirmWrite reads back until the value shows', async () => {
  /** @type {number[]} */
  const values = [1, 1, 5];
  let reads = 0;
  const t0 = Date.now();
  let r = await confirmWrite({ tries: 3, settleMs: 20, pauseMs: 5, read: async () => values[reads++], expected: 5 });
  assert.deepEqual(r, { ok: true, now: 5 });
  assert.equal(reads, 3);
  assert.ok(Date.now() - t0 >= 28, 'settle once, then pause');

  reads = 0;
  r = await confirmWrite({ tries: 2, settleMs: 1, read: async () => values[reads++], expected: 5 });
  assert.deepEqual(r, { ok: false, now: 1 }, 'the last value read');

  // A timeout uses up a try and keeps the previous value; another error is thrown.
  const results = [() => 7, () => Promise.reject(timeoutError())];
  reads = 0;
  r = await confirmWrite({ tries: 2, settleMs: 1, read: async () => results[reads++](), expected: 5 });
  assert.deepEqual(r, { ok: false, now: 7 });
  await assert.rejects(confirmWrite({ tries: 3, settleMs: 1, read: async () => Promise.reject(new Error('broken')), expected: 5 }), /broken/);
  // A custom retry test.
  reads = 0;
  const failing = [() => Promise.reject(new Error('No answer')), () => 5];
  r = await confirmWrite({ tries: 2, settleMs: 1, read: async () => failing[reads++](), expected: 5, retry: (err) => isTimeout(err) || errorText(err) === 'No answer' });
  assert.deepEqual(r, { ok: true, now: 5 });
});

test('util: orNoAnswer and asNoAnswer turn only timeouts into the family text', async () => {
  assert.equal(await orNoAnswer(Promise.resolve(3), 'No answer'), 3);
  await assert.rejects(orNoAnswer(Promise.reject(timeoutError()), 'No answer'), (err) => err instanceof Error && err.message === 'No answer' && !('code' in err));
  const other = new Error('CRC error');
  await assert.rejects(orNoAnswer(Promise.reject(other), 'No answer'), (err) => err === other);
  assert.equal(asNoAnswer(other, 'No answer'), other);
  assert.equal(/** @type {Error} */ (asNoAnswer(timeoutError(), 'No answer')).message, 'No answer');
  assert.equal(isTimeout(timeoutError()), true);
  assert.equal(isTimeout(undefined), false);
  assert.equal(errorText(other), 'CRC error');
  assert.equal(errorText('text'), 'text');
});

test('util: numbers, texts, links and alarms', async () => {
  assert.equal(clamp(5, 1, 3), 3);
  assert.equal(clamp(-5, 1, 3), 1);
  assert.equal(within(2, 1, 3), 2);
  assert.equal(within(4, 1, 3), undefined);
  assert.equal(within(NaN, 1, 3), undefined);
  assert.equal(within(undefined, 1, 3), undefined);
  assert.equal(round1(3.14159), 3.1);
  assert.equal(round1(undefined), undefined);
  assert.ok(Object.is(z(-0), 0));
  assert.equal(z(-1), -1);
  assert.equal(h2(0x0a), '0x0A');
  assert.equal(h4(0xbeef), '0xBEEF');
  const o = { a: 1, b: undefined, c: 0 };
  assert.equal(compact(o), o);
  assert.deepEqual(Object.keys(o), ['a', 'c']);
  assert.equal(asciiField(bytes('20 4B 53 01 34 38 00 41')), 'KS48');
  assert.equal(asciiField(bytes('41 42 43 FF 44'), 1), 'BC');
  assert.equal(asciiField(bytes('41 42 43 44'), 1, 2), 'BC');
  assert.equal(isSerialLink(/** @type {any} */ ({ kind: 'serial' })), true);
  assert.equal(isSerialLink(/** @type {any} */ ({ kind: 'tauri-serial' })), true);
  assert.equal(isSerialLink(/** @type {any} */ ({ kind: 'ble' })), false);
  assert.equal(isSerialLink(undefined), false);
  const alarms = /** @type {any[]} */ ([
    { id: 'cell_overvoltage', severity: 'warning', source: 'pre-warning' },
    { id: 'short_circuit', severity: 'protection' },
    { id: 'cell_overvoltage', severity: 'protection', source: 'protection' },
    { id: 'cell_overvoltage', severity: 'info' },
  ]);
  assert.deepEqual(
    mostSevere(alarms).map((a) => [a.id, a.source]),
    [
      ['cell_overvoltage', 'protection'],
      ['short_circuit', undefined],
    ],
  );
  const t0 = Date.now();
  await waitUntil(t0 + 20);
  assert.ok(Date.now() - t0 >= 15);
  await waitUntil(0);
});

// ---------------------------------------------------------------------------------------------
// Validators, links and labels
// ---------------------------------------------------------------------------------------------

test('validators: allOf, recoveryPair and packWarning', () => {
  const high = recoveryPair('cell.ovp', 'cell.ovpr', 'high');
  assert.equal(high.limit({ 'cell.ovp': 3.6, 'cell.ovpr': 3.4 }), null);
  assert.equal(high.limit({ 'cell.ovp': 3.4, 'cell.ovpr': 3.6 }), PROT_ABOVE_REC);
  assert.equal(high.recovery({ 'cell.ovp': 3.4, 'cell.ovpr': 3.6 }), REC_BELOW_PROT);
  const low = recoveryPair('cell.uvp', 'cell.uvpr', 'low');
  assert.equal(low.limit({ 'cell.uvp': 3.0, 'cell.uvpr': 2.8 }), PROT_BELOW_REC);
  assert.equal(low.recovery({ 'cell.uvp': 3.0, 'cell.uvpr': 2.8 }), REC_ABOVE_PROT);
  assert.equal(low.recovery({ 'cell.uvp': 2.8, 'cell.uvpr': 3.0 }), null);

  const fails = (/** @type {string} */ text) => () => text;
  const passes = () => null;
  assert.equal(allOf(passes, fails('first'), fails('second'))({}), 'first');
  assert.equal(allOf(passes, passes)({}), null);
  assert.equal(allOf()({}), null);

  const pack = packWarning('pack.ovp', 'cell.ovp');
  assert.equal(pack({ 'pack.ovp': 58.4, 'cell.ovp': 3.65, 'system.cell_count': 16 }), null);
  assert.equal(pack({ 'pack.ovp': 54, 'cell.ovp': 3.65, 'system.cell_count': 16 }), 'The pack limit does not match the cell limit times the cell count');
  assert.equal(pack({ 'pack.ovp': 54, 'cell.ovp': 3.65 }), null, 'no cell count');
  assert.equal(pack({ 'pack.ovp': 54, 'cell.ovp': 3.65, 'system.cell_count': 0 }), null);
});

test('links and labels: profiles keep the key order of the definitions and are frozen', () => {
  const ble = gattProfile('ks-ff00', 'FF00 (FF01/FF02)', [0xff00, 0xff01, 0xff02], 'prefer-without-response');
  assert.deepEqual(Object.entries(ble), [
    ['id', 'ks-ff00'],
    ['label', 'FF00 (FF01/FF02)'],
    ['service', 0xff00],
    ['notify', 0xff01],
    ['write', 0xff02],
    ['writeMode', 'prefer-without-response'],
    ['chunkSize', 20],
  ]);
  assert.ok(Object.isFrozen(ble));
  assert.equal(gattProfile('a', 'b', [1, 2, 3], 'auto', 244).chunkSize, 244);
  const serial = serialProfile('daly-9600', 'RS485 9600 8N1', 9600);
  assert.deepEqual(Object.entries(serial), [
    ['id', 'daly-9600'],
    ['label', 'RS485 9600 8N1'],
    ['baudRate', 9600],
    ['dataBits', 8],
    ['stopBits', 1],
    ['parity', 'none'],
  ]);
  assert.ok(Object.isFrozen(serial));

  assert.equal(TEMP_LABELS.length, 16);
  TEMP_LABELS.forEach((label, i) => assert.equal(label, `Temperature ${i + 1}`));
  assert.ok(Object.isFrozen(TEMP_LABELS));
});
