import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCipheriv, createHash } from 'node:crypto';
import { ProtocolLog, canonicalUuid, createLinkPair, fromHex, hex, sleep } from '@ubms/transport';
import { BmsSession, DriverRegistry, fieldMap } from '@ubms/bms-core';
import {
  DEMO_SERIAL,
  DEMO_USER_ID,
  ECOFLOW_BLE_PROFILES,
  SERIAL_FIELD,
  USER_ID_FIELD,
  buildEcoflowSchema,
  commandPackets,
  createEcoflowSimulator,
  demoKeyTable,
  ecoflowDefinition,
  ecoflowDrivers,
  ecoflowProtocol as P,
} from '../src/ecoflow/index.js';
import { EcoflowCipher, authToken, decryptLoose, seedPosition, sessionKey } from '../src/ecoflow/crypto.js';
import { SECP160R1, bytesToBigInt, publicKey, sharedSecret } from '../src/common/ecc.js';
import { md5 } from '../src/common/crypto.js';
import { decodeMessage, floatField, uint, varintField } from '../src/ecoflow/protobuf.js';
import { isUnsupportedSerial, modelFromSerial } from '../src/ecoflow/models.js';
import { mergeDisplay, mergeHeartbeat, stationSnapshot, valuesFromDisplay, valuesFromHeartbeats } from '../src/ecoflow/status.js';
import { drivers, installKeyFiles, setKeyMaterial } from '../src/index.js';
import { ecoflowKeyTable } from '../src/ecoflow/key-table.js';

/** Lower case hex, like the vectors. @param {ArrayLike<number>} b */
const hx = (b) => hex(Uint8Array.from(b)).toLowerCase();
/** @param {string} s */
const bytes = (s) => fromHex(s.replace(/\s+/g, ''));

/** @param {() => any} cond @param {number} [timeout] */
async function waitFor(cond, timeout = 6000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    if (cond()) return;
    await sleep(20);
  }
  assert.fail('condition not met in time');
}

/**
 * Handshake vectors of docs/protocols/ecoflow.md section 8.2: synthetic keys, computed with
 * OpenSSL and cross-checked with an independent implementation. The session key is given as a
 * value, so no key table is needed here.
 */
const V = {
  appPrivate: '0123456789abcdef0123456789abcdef01234567',
  appPublic: '68ee4248ea1955a7028f1b596ea4dddeac2f47dbf18f9dff29815544e631cbc0de471eb8c8a2370d',
  devicePrivate: '1111111111111111111111111111111111111111',
  devicePublic: 'e09dc3b684c721f214ee5d599f5c55bc888952a16ee13d0785b9c386c93d2b179b2ab1a926af9e3f',
  shared: '424b1851a2f400855f90962b9e57922ee099db92',
  iv: '19119d0730b43201bf6b33aaa1d1e08d',
  frameA: '5a5a00012c00010068ee4248ea1955a7028f1b596ea4dddeac2f47dbf18f9dff29815544e631cbc0de471eb8c8a2370dbe2f',
  frameB: '5a5a000103000286c2',
  keyInfoPlain: '000102030405060708090a0b0c0d0e0f0501',
  keyInfoFrame: '5a5a0001230002d876836fd9165a60fe13c684b49e574cf57d3d089978c18d40c9a9776510cb8147de',
  sessionKey: 'f18802e66add2c83f2de17ae87688120',
  inner89: 'aa030000de0d00000000000021350101358930e4',
  frame89: '5a5a10012200999a72a575e43c9dd9eca5b3823cf9c3d62d1c9600a262670f785f78ad3fa9059f6b',
  userId: '1234567890123456789',
  serial: 'R651ZZZZZZZZ0000',
  token: 'BF7CEA51F6F095622B5FAC4138443F9A',
  inner86: 'aa032000700d00000000000021350101358642463743454135314636463039353632324235464143343133383434334639411e61',
  frame86:
    '5a5a100142003058764b8b7e95017316452ff24ef7604b3abd2804cb6127ccbba5c33e1563ce1a093535d6f7ac4362682c6dcb2dfe2ba01c8fd050b8aa5867b42e38a3a118721c94',
  innerAcOn: 'aa130300430d00000000000020020101fe11e004013242',
  frameAcOn: '5a5a100122001a4f5c9e0082c60836905e9a7089160d1141184755e12d5f8ebd918ae9e51f83d0d7',
  innerV2AcOn: 'aa020700de0d0000000000002105204201ffffffffffff6b11',
};

/** River 3 UPS status, five DisplayPropertyUpload packets (ha-ef-ble tests/eflib/test_river3.py, Apache-2.0). */
const RIVER3_PACKETS = [
  `aa132c01292c7537e009014502210101fe157d75687575213750757521374d74353e3875757575207575757528757575
   751075757575fd74d57ee5747fed7475c57475cd747abd7475d87775757575d87675757575c0760c324c37a571759871
   75757575ed7c74d57c75807c757575b5ed7974ed7847d57875af7875ed7b9374e07a7575e337e87a7575bd37b57af511
   857aaa688d7a8668e56555ed6554d5656cdd656cc0657575e337c8657575bd379565aa689d65866885652f8d657fed64
   74bd6475a564759d6475856475ed6375dd6375c56375cd6347b86375757575f0620c324cb7b86f757575758f69257f73
   7d776580847e7f777d767f717d7165557f777d707f717d7365707f777d727f757f757f757f757f757f757f757f757f75
   7f757f757f757f757f757f757f757f757f757f757f757f757f757f757f753e0a`,
  `aa135f00b32c7e37e009014502210101fe158e7f7ee67b7ede7b7ed67b7ece7b7ec67b7ebc7b7eb67b7eae7b7ea47b7e
   9e767e94765d747d76a07a747d76a07a747d76a07a747d76a67d747d76ef7d747e747e747e747e747ed6737ec6737ebe
   707efc657eee657ede657ece657ec6657e22b0`,
  `aa136500c82c8a37e009014502210101fe15e28afa8af28a0a8b8a02888a62888a7a888a72888862898a7a898a7a8e8a
   728e8a4a83944283945a868b0287b87a8426882a9c8c4a9c8a5a9c8a529c8b6a9c8a629c8a7a9c8a729c8832908a4a90
   8a5a908a52908a6a908a72908a00918a12918a5a963b881f06`,
  `aa132c01292c9237e009014502210101fe159a928f9292f2d0b79292f2d0aa93d2d9df92929292c792929292cf929292
   92f7929292921a9332990293980a93922293922a939d5a93923f90929292923f919292929227913897bdd04296927f96
   929292920a9b93329b92679b929292520a9e930a9fa0329f92489f920a9c7493079d929204d00f9d92925ad0529d12f6
   629d4d8f6a9d618f0282b20a82b332828b3a828b2782929204d02f8292925ad072824d8f7a82618f6282c86a82980a83
   935a83924283927a83926283920a84923a84922284922a84a05f849292929217853897bd505f8892929292688ec29894
   9a908267639998909a9198969a9682b298909a9798969a94829798909a95989298929892989298929892989298929892
   9892989298929892989298929892989298929892989298929892989298928c2e`,
  `aa135f00b32c9b37e009014502210101fe156b9a9b039e9b3b9e9b339e9b2b9e9b239e9b599e9b539e9b4b9e9b419e9b
   7b939b7193b8919893459f919893459f919893459f91989343989198930a98919b919b919b919b919b33969b23969b5b
   959b19809b0b809b3b809b2b809b23809bbdb3`,
];
/** Delta 2 heartbeats: EMS (XOR key B8), BMS slot 0 (XOR key A0), inverter (ha-ef-ble tests/eflib/test_delta2.py, Apache-2.0). */
const DELTA2_PACKETS = [
  `aa023700272cb8e13d00024e03212002b9b9b9656fb8b81ef9b8b8b8dcbadbb8b88bafb8b88bafb8b8b9ba937efabbbb
   b8b9b99c74b8b84c6bb8b8b8b8dcbfb8b9b8b8b8b8bbb912d4`,
  `aa02be002c2fa04a5000024e03212032a0a1a2a0a0a0a085a0a0a2c28670a0a0315f5f5f80a190d5a0a0ccd3a0a090d5
   a0a0a1a0a0a0c4a6ada3adbfbe8282a0a090d5a0a0c86c64e2a0a0a0a0a0a0a0a0a0a0a0a0a3a0a0a3a0b0a5ada4ada3
   ada5ada5ada4ada4ada4ada4ada3ada5ada5ada5ada3ada6ada5ada4bfa0bea0bea0bea0f6908e918e91a3a15f5f9090
   9090909090909090909090909090eea2a0a064e2a0a0a0a0167964e2a4a0a0a2a2a0a0a0a0a0a0a0a0a00c1da0a045f7
   a0a0a0a0a0a0a0a0a0a0a057e7e76885`,
  `aa024600902c00000000010104212002000000001900010301b5013e0100676d030017070000323b710300ed01000032
   2c0000000000000000000000000101708203000100000000000000d0020000000000000000005a08`,
];

test('primitives: CRC-8/SMBUS, CRC-16/ARC and MD5 check values', () => {
  const check = new TextEncoder().encode('123456789');
  assert.equal(P.crc8(check, 0, check.length), 0xf4);
  assert.equal(P.crc16Arc(check, 0, check.length), 0xbb3d);
  for (const s of ['', 'abc', 'The quick brown fox jumps over the lazy dog', 'x'.repeat(55), 'y'.repeat(56), 'z'.repeat(64), 'w'.repeat(200)]) {
    assert.equal(hx(md5(new TextEncoder().encode(s))), createHash('md5').update(s).digest('hex'), `md5 of ${s.length} chars`);
  }
});

test('ecc: secp160r1 public key and shared secret (spec 8.2)', () => {
  const d = bytesToBigInt(bytes(V.appPrivate));
  assert.equal(hx(publicKey(SECP160R1, d)), V.appPublic);
  assert.equal(hx(publicKey(SECP160R1, bytesToBigInt(bytes(V.devicePrivate)))), V.devicePublic);
  assert.equal(hx(sharedSecret(SECP160R1, d, bytes(V.devicePublic))), V.shared);
  assert.equal(hx(sharedSecret(SECP160R1, bytesToBigInt(bytes(V.devicePrivate)), bytes(V.appPublic))), V.shared);
  const bad = bytes(V.devicePublic);
  bad[39] ^= 1;
  assert.throws(() => sharedSecret(SECP160R1, d, bad), /curve/i);
});

/** A cipher with the app key of the vectors. */
function appCipher() {
  const c = new EcoflowCipher({ random: (n) => new Uint8Array(n).fill(7) });
  c.priv = bytesToBigInt(bytes(V.appPrivate));
  c.pub = publicKey(SECP160R1, c.priv);
  return c;
}

test('handshake: key exchange frames, step B decryption and session key (spec 3.2, 8.2)', () => {
  const c = appCipher();
  assert.equal(hx(c.publicKeyFrame()), V.frameA);
  c.acceptPeerKey(bytes(V.devicePublic));
  assert.equal(hx(/** @type {Uint8Array} */ (c.iv)), V.iv);
  assert.equal(hx(/** @type {Uint8Array} */ (c.key0)), V.shared.slice(0, 32));
  assert.equal(hx(P.encodeEnvelope(P.ENVELOPE.COMMAND, [0x02])), V.frameB);
  const reply = bytes(V.keyInfoFrame);
  assert.ok(P.frameCrcOk(reply));
  const plain = decryptLoose(/** @type {Uint8Array} */ (c.key0), /** @type {Uint8Array} */ (c.iv), P.envelopePayload(reply).subarray(1));
  assert.equal(hx(/** @type {Uint8Array} */ (plain)), V.keyInfoPlain);
  // The device side builds the same frame (the ciphertext does not depend on the table).
  const dev = new EcoflowCipher({ random: (n) => new Uint8Array(n).fill(1) });
  dev.iv = c.iv;
  dev.key0 = c.key0;
  const table = demoKeyTable();
  assert.equal(hx(dev.keyInfo(table, bytes(V.keyInfoPlain).subarray(0, 16), bytes('0501'))), V.keyInfoFrame);
  // Session key = MD5(table[pos .. pos+15] || srand), with pos = 5 * 0x10 + 0 * 0x100.
  assert.equal(seedPosition([5, 1]), 80);
  assert.equal(seedPosition([0x0f, 0xff]), 65264);
  assert.equal(seedPosition([0x10, 0xff]), -1);
  const { srand } = c.acceptKeyInfo(P.envelopePayload(reply).subarray(1), table);
  const want = createHash('md5').update(table.subarray(80, 96)).update(srand).digest('hex');
  assert.equal(hx(/** @type {Uint8Array} */ (c.key)), want);
  assert.equal(hx(sessionKey(table, srand, [5, 1])), want);
  assert.equal(hx(/** @type {Uint8Array} */ (dev.key)), want);
});

test('handshake: sealed login and command frames with the vector session key (spec 3.7, 8.2)', () => {
  const c = appCipher();
  c.acceptPeerKey(bytes(V.devicePublic));
  c.key = bytes(V.sessionKey);
  assert.equal(hx(P.encodePacket({ version: 3, dst: 0x35, cmdSet: 0x35, cmdId: 0x89 })), V.inner89);
  assert.equal(hx(c.seal(bytes(V.inner89))), V.frame89);
  assert.equal(authToken(V.userId, V.serial), V.token);
  const token = Array.from(V.token, (ch) => ch.charCodeAt(0));
  assert.equal(hx(P.encodePacket({ version: 3, dst: 0x35, cmdSet: 0x35, cmdId: 0x86, payload: token })), V.inner86);
  assert.equal(hx(c.seal(bytes(V.inner86))), V.frame86);
  assert.equal(hx(c.seal(bytes(V.innerAcOn))), V.frameAcOn);
  // Same as AES-128-CBC with PKCS#7 in node.
  const ref = createCipheriv('aes-128-cbc', bytes(V.sessionKey), bytes(V.iv));
  const enc = Buffer.concat([ref.update(bytes(V.inner86)), ref.final()]);
  assert.equal(hx(P.envelopePayload(bytes(V.frame86))), enc.toString('hex'));
  // And back.
  const opened = c.open(P.envelopePayload(bytes(V.frame86)));
  assert.equal(hx(/** @type {Uint8Array} */ (opened)), V.inner86);
});

test('commands: ConfigWrite of the protobuf families and V2 commands (spec 6.1, 6.3)', () => {
  const river3 = /** @type {any} */ (modelFromSerial('R651ZZZZZZZZ0000'));
  const delta2 = /** @type {any} */ (modelFromSerial('R331ZZZZZZZZ0000'));
  const delta3 = /** @type {any} */ (modelFromSerial('P231ZZZZZZZZ0000'));
  assert.equal(hx(commandPackets(river3, 'ac', true)[0]), V.innerAcOn);
  assert.equal(hx(commandPackets(delta2, 'ac', true)[0]), V.innerV2AcOn);
  const limit = P.parsePacket(commandPackets(river3, 'chargeLimit', 80)[0], { xor: false });
  assert.equal(hx(/** @type {any} */ (limit).payload), '880250', 'max_chg_soc = 80');
  const d3 = P.parsePacket(commandPackets(delta3, 'acChargePower', 600)[0], { xor: false });
  const f = /** @type {any} */ (decodeMessage(/** @type {any} */ (d3).payload));
  assert.equal(uint(f, 54), 600);
  assert.equal(uint(f, 125), 0, 'Delta 3 sends the custom charging mode along');
  const usb = P.parsePacket(commandPackets(delta2, 'usb', false)[0], { xor: false });
  assert.deepEqual([usb?.dst, usb?.cmdSet, usb?.cmdId, hx(/** @type {any} */ (usb).payload)], [0x02, 0x20, 0x22, '00']);
  assert.throws(() => commandPackets(river3, 'nope', 1), /Unknown setting/);
});

test('protocol: envelope and packet parsing, XOR and the BB BB sentinel (spec 4)', () => {
  const pk = P.parsePacket(bytes(RIVER3_PACKETS[2]), { xor: true });
  assert.ok(pk);
  assert.deepEqual([pk.version, pk.src, pk.dst, pk.cmdSet, pk.cmdId], [0x13, 0x02, 0x21, 0xfe, 0x15]);
  const f = /** @type {any} */ (decodeMessage(pk.payload));
  assert.equal(uint(f, 367), 2, 'AC on');
  assert.equal(uint(f, 458), 305);
  // Assembler: a frame split into 20 byte notifications, with noise before it.
  /** @type {Uint8Array[]} */
  const frames = [];
  const a = P.createAssembler({ onFrame: (/** @type {Uint8Array} */ x) => frames.push(x) });
  const frame = bytes(V.frame86);
  a.push(Uint8Array.from([0x00, 0x13]));
  for (let i = 0; i < frame.length; i += 20) a.push(frame.subarray(i, i + 20));
  assert.equal(frames.length, 1);
  assert.equal(hx(frames[0]), V.frame86);
  // A corrupted packet is rejected.
  const bad = bytes(V.inner86);
  bad[20] ^= 0xff;
  assert.equal(P.parsePacket(bad, { xor: false }), null);
});

test('status: the River 3 capture gives the values of the source test (spec 8.1)', () => {
  /** @type {Record<number, any>} */
  const raw = {};
  for (const h of RIVER3_PACKETS) {
    const pk = /** @type {any} */ (P.parsePacket(bytes(h), { xor: true }));
    assert.ok(pk, 'packet parses');
    assert.ok(mergeDisplay(raw, pk.payload));
  }
  const v = valuesFromDisplay(raw, 'river3');
  assert.equal(v.soc, 75);
  assert.equal(v.inputTotal, 56);
  assert.equal(v.outputTotal, 56);
  assert.equal(Math.round(/** @type {number} */ (v.acIn) * 100) / 100, 43.76);
  assert.equal(Math.round(/** @type {number} */ (v.acOut) * 100) / 100, 43.76);
  assert.equal(v.batteryPower, -2);
  assert.equal(v.cellTempMax, 33);
  assert.deepEqual([v.acPlugged, v.acOn, v.carOn], [true, true, false]);
  assert.deepEqual([v.chargeMinutes, v.dischargeMinutes, v.chargeLimit, v.dischargeLimit], [3827, 3807, 90, 10]);
  assert.deepEqual([v.acChargePower, v.acChargePowerMax], [50, 305]);
  const s = stationSnapshot(v);
  assert.equal(s.soc, 75);
  assert.equal(s.power, -2);
  assert.deepEqual(s.switches, { acOutput: true, carOutput: false });
  assert.equal(s.ports?.find((p) => p.id === 'ac_in')?.power, 43.8);
  assert.equal(s.extra?.acPlugged.value, true);
  assert.equal(s.timeToEmpty, undefined, 'idle battery: no estimate');
  // The schema takes the reported maximum of the AC charging power.
  const schema = buildEcoflowSchema(modelFromSerial('R651ZZZZZZZZ0000'), { acChargeMax: v.acChargePowerMax });
  const acp = fieldMap(schema).get('station.ac_charge_power');
  assert.deepEqual([acp?.min, acp?.max], [50, 305]);
  assert.equal(fieldMap(schema).get('switch.usb_output'), undefined, 'River 3 has no USB switch');
});

test('status: the Delta 2 heartbeats (spec 5.5, 8.1)', () => {
  /** @type {import('../src/ecoflow/status.js').HeartbeatParts} */
  const parts = {};
  for (const h of DELTA2_PACKETS) {
    const pk = /** @type {any} */ (P.parsePacket(bytes(h), { xor: true }));
    assert.ok(pk, 'packet parses');
    assert.ok(mergeHeartbeat(parts, pk, 'delta2'));
  }
  assert.equal(parts.ems?.maxChargeSoc, 100);
  assert.equal(parts.ems?.chgRemainTime, 5939);
  assert.equal(Math.round(/** @type {number} */ (parts.ems?.lcdSoc) * 1000) / 1000, 99.084);
  const v = valuesFromHeartbeats(parts, 'delta2');
  const s = stationSnapshot(v, { usbSwitch: true });
  assert.equal(s.soc, 99.1);
  assert.equal(s.voltage, 53.29);
  assert.equal(s.cycles, 1);
  assert.equal(s.capacityFull, 30);
  assert.deepEqual([v.acIn, v.acOut, v.acOn, v.acFrequency], [437, 318, true, 50]);
  assert.deepEqual([v.cellMax, v.cellMin], [3.334, 3.331]);
  assert.deepEqual([v.chargeLimit, v.dischargeLimit], [100, 0]);
});

test('models: serial prefixes, families and unsupported devices (spec 2.4)', () => {
  assert.deepEqual(
    ['R651AB', 'R631AB', 'R601AB', 'R331AB', 'R351AB', 'D361AB', 'P231AB', 'MR51AB'].map((s) => modelFromSerial(s)?.family),
    ['river3', 'river3', 'river2', 'delta2', 'delta2max', 'delta2', 'delta3', 'deltapro3'],
  );
  assert.equal(modelFromSerial(' r631 zeb4 ')?.model, 'RIVER 3 Plus');
  assert.equal(modelFromSerial('R601AB')?.xor, false);
  assert.equal(modelFromSerial('R331AB')?.xor, true);
  assert.equal(modelFromSerial('DCABCDEF'), null);
  assert.equal(isUnsupportedSerial('DCABCDEF'), true);
  assert.equal(isUnsupportedSerial('HW51ABCDEF'), true);
  assert.equal(isUnsupportedSerial('Q999'), false);
});

/**
 * Session on a direct link to a simulator.
 * @param {{ options?: Record<string, any>, sim?: Parameters<typeof createEcoflowSimulator>[1] }} [opts]
 */
async function connected({ options, sim: simOpts = {} } = {}) {
  const log = new ProtocolLog();
  const session = new BmsSession({ registry: new DriverRegistry(ecoflowDrivers), log, pollIntervalMs: 200 });
  const { host, device } = createLinkPair({ log, deviceChunkSize: 20 });
  await device.open();
  const sim = createEcoflowSimulator(device, { stepMs: 0, answerDelayMs: 5, ...simOpts });
  /** @type {any[]} */
  const snapshots = [];
  session.on('snapshot', (s) => snapshots.push(s));
  const opts = options ?? { [SERIAL_FIELD]: DEMO_SERIAL, [USER_ID_FIELD]: DEMO_USER_ID, ecoflowKeyTable: demoKeyTable() };
  await session.connect({ kind: 'link', link: host, selection: 'ecoflow-ble', options: opts });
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

test('session: key exchange, login, status, settings and confirmed commands', async () => {
  const c = await connected();
  try {
    const driver = /** @type {any} */ (c.session.driver);
    assert.equal(c.session.definition?.id, 'ecoflow-ble');
    assert.equal(driver.authed, true);
    assert.equal(c.sim.state.authed, true);
    assert.equal(driver.lastInfo.model, 'RIVER 3 Plus');
    assert.equal(driver.lastInfo.serialNumber, DEMO_SERIAL);
    await waitFor(() => c.snapshots.some((s) => s.soc !== undefined));
    const s = c.snapshots.findLast((x) => x.soc !== undefined);
    assert.ok(Math.abs(s.soc - c.sim.state.soc) < 1);
    assert.deepEqual(s.switches, { acOutput: true, carOutput: false });
    assert.equal(s.ports.find((/** @type {any} */ p) => p.id === 'solar_in').power, Math.round(c.sim.state.out.solar * 10) / 10);
    const settings = await c.session.loadSettings();
    assert.equal(settings.notice, null);
    assert.equal(settings.values?.[SERIAL_FIELD], DEMO_SERIAL);
    assert.equal(settings.values?.[USER_ID_FIELD], undefined, 'the user ID is never read back');
    assert.equal(settings.values?.['station.charge_limit'], 100);
    assert.equal(settings.values?.['switch.ac_output'], true);
    await driver.writeSetting('switch.car_output', true);
    assert.equal(c.sim.state.carOn, true);
    await driver.writeSetting('station.charge_limit', 90);
    assert.equal(c.sim.state.chargeLimit, 90);
    await driver.writeSetting('station.ac_charge_power', 250);
    assert.equal(c.sim.state.acChargePower, 250);
    await driver.writeSetting('switch.ac_output', false);
    assert.equal(c.sim.state.acOn, false);
    // The driver answered the time request after the login (spec 3.9).
    await waitFor(() => c.sim.received.length > 0 && driver.lastTimeSync > 0);
  } finally {
    await c.close();
  }
});

test('session: a command the station ignores is reported', async () => {
  const c = await connected({ sim: { ignoreWrites: true } });
  try {
    const driver = /** @type {any} */ (c.session.driver);
    await assert.rejects(() => driver.writeSetting('switch.car_output', true), /did not take the new value/);
  } finally {
    await c.close();
  }
});

test('session: without login data the driver asks for it and logs in when it is entered', async () => {
  const c = await connected({ options: { ecoflowKeyTable: demoKeyTable() } });
  try {
    const driver = /** @type {any} */ (c.session.driver);
    assert.equal(driver.authed, false);
    await waitFor(() => c.snapshots.length > 0);
    assert.match(c.snapshots.at(-1).alarms[0].label, /serial number and the user ID/);
    let settings = await c.session.loadSettings();
    assert.match(String(settings.notice), /serial number of the power station/);
    assert.equal(settings.passwordField, SERIAL_FIELD);
    await c.session.writeSettings([{ id: SERIAL_FIELD, value: DEMO_SERIAL.toLowerCase() }]);
    settings = c.session.settings;
    assert.match(String(settings.notice), /user ID/);
    assert.equal(settings.passwordField, USER_ID_FIELD);
    const results = await c.session.writeSettings([{ id: USER_ID_FIELD, value: DEMO_USER_ID }]);
    assert.equal(results[0].ok, true);
    assert.equal(driver.authed, true);
    assert.equal(c.session.settings.notice, null);
    assert.ok(fieldMap(/** @type {any} */ (c.session.settings.schema)).has('station.charge_limit'), 'the model settings appear after the login');
    // The options carry the values for reconnects.
    assert.equal(driver.options[SERIAL_FIELD], DEMO_SERIAL);
  } finally {
    await c.close();
  }
});

test('session: a wrong user ID is refused with code 6', async () => {
  const c = await connected({ options: { [SERIAL_FIELD]: DEMO_SERIAL, [USER_ID_FIELD]: '42', ecoflowKeyTable: demoKeyTable() } });
  try {
    const driver = /** @type {any} */ (c.session.driver);
    assert.equal(driver.authed, false);
    await waitFor(() => c.snapshots.length > 0);
    assert.match(c.snapshots.at(-1).alarms[0].label, /code 6/);
    assert.equal(c.sim.state.logins, 1, 'no retry with the same data');
    const settings = await c.session.loadSettings();
    assert.equal(settings.passwordField, USER_ID_FIELD);
  } finally {
    await c.close();
  }
});

test('session: without a table in the options the built-in one opens the session (spec 3.3)', async () => {
  const c = await connected({ options: { [SERIAL_FIELD]: DEMO_SERIAL, [USER_ID_FIELD]: DEMO_USER_ID }, sim: { keyTable: ecoflowKeyTable() } });
  try {
    const driver = /** @type {any} */ (c.session.driver);
    assert.equal(c.session.definition?.id, 'ecoflow-ble');
    assert.equal(driver.keyTable, ecoflowKeyTable());
    assert.equal(driver.sessionReady, true);
    assert.equal(driver.authed, true);
    await waitFor(() => c.snapshots.length > 0);
    assert.equal(c.snapshots.at(-1).alarms.length, 0);
  } finally {
    await c.close();
  }
});

test('session: a table from a key file replaces the built-in one', async () => {
  // The simulator uses the synthetic table, so only the replaced table opens the session.
  const report = installKeyFiles([{ file: 'ecoflow-key-table.bin', bytes: demoKeyTable() }]);
  assert.deepEqual(report.loaded.map((l) => l.id), ['ecoflow.keyTable']);
  const c = await connected({ options: { [SERIAL_FIELD]: DEMO_SERIAL, [USER_ID_FIELD]: DEMO_USER_ID } });
  try {
    const driver = /** @type {any} */ (c.session.driver);
    assert.equal(driver.sessionReady, true);
    assert.equal(driver.authed, true);
    await waitFor(() => c.snapshots.length > 0);
    assert.equal(c.snapshots.at(-1).alarms.length, 0);
  } finally {
    await c.close();
    setKeyMaterial('ecoflow.keyTable', null);
  }
});

test('session: an unsupported model is named as such', async () => {
  const c = await connected({ options: { [SERIAL_FIELD]: 'DCABZZZZZZZZ0000', [USER_ID_FIELD]: DEMO_USER_ID, ecoflowKeyTable: demoKeyTable() } });
  try {
    await waitFor(() => c.snapshots.length > 0);
    assert.match(c.snapshots.at(-1).alarms[0].label, /does not support this EcoFlow model/);
  } finally {
    await c.close();
  }
});

test('detection: service 0001 leads to the EcoFlow driver', async () => {
  const log = new ProtocolLog();
  const session = new BmsSession({ registry: new DriverRegistry(drivers), log, pollIntervalMs: 500 });
  /** @type {any[]} */
  const sims = [];
  const handle = {
    name: 'EF-R3P',
    connected: false,
    async connect() {
      this.connected = true;
    },
    async disconnect() {
      this.connected = false;
    },
    async discover() {
      return [ECOFLOW_BLE_PROFILES[0].service, 0x1800].map((s) => ({ uuid: canonicalUuid(s), characteristics: [] }));
    },
    /** @param {{ chunkSize?: number }} profile */
    async openChannel(profile) {
      const { host, device } = createLinkPair({ log, deviceChunkSize: Math.min(profile.chunkSize ?? 20, 244) });
      await host.open();
      await device.open();
      sims.push(createEcoflowSimulator(device, { stepMs: 0, answerDelayMs: 5 }));
      return host;
    },
  };
  await session.connect({ kind: 'ble', handle, selection: 'auto' });
  try {
    assert.equal(session.definition?.id, 'ecoflow-ble');
  } finally {
    await session.disconnect();
    sims.forEach((s) => s.stop());
  }
});

test('definition: EcoFlow family, power station, experimental, demo with login data', () => {
  const d = ecoflowDefinition;
  assert.deepEqual(ecoflowDrivers, [d]);
  assert.equal(d.deviceType, 'powerstation');
  assert.equal(d.experimental, true);
  assert.deepEqual(d.links.ble?.manufacturerIds, [0xb5b5]);
  assert.ok(d.links.ble?.namePrefixes?.includes('EF-'));
  const demo = /** @type {any} */ (d).demo;
  assert.ok(demo && /\(demo\)$/.test(demo.name));
  const o = demo.options();
  assert.equal(o[SERIAL_FIELD], DEMO_SERIAL);
  assert.equal(o.ecoflowKeyTable.length, 65280);
  // The simulator streams protobuf values the snapshot understands.
  assert.deepEqual(Array.from(floatField(3, 1.5)), [0x1d, 0x00, 0x00, 0xc0, 0x3f]);
  assert.deepEqual(varintField(367, 2), [0xf8, 0x16, 0x02]);
});
