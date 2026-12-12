import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DriverRegistry } from '@ubms/bms-core';
import { drivers } from '../src/index.js';

/**
 * Drivers that have worked with real devices (README, "Tested with real devices"). Change this list
 * together with `verified: true` in the definition and the README table.
 */
const VERIFIED = ['jk-balancer-ble', 'jk-ble', 'jk-pb-rs485', 'jk-uart', 'jk-balancer-rs485', 'ant', 'ant-legacy', 'jbd', 'daly-balancer', 'daly-modbus', 'daly', 'atorch'];

test('order: verified drivers first, in the type selector and in detection', () => {
  assert.deepEqual(
    drivers.filter((d) => d.verified).map((d) => d.id),
    VERIFIED,
  );
  const firstUnverified = drivers.findIndex((d) => !d.verified);
  assert.ok(firstUnverified > 0);
  assert.ok(drivers.slice(firstUnverified).every((d) => !d.verified), 'no verified driver after the first unverified one');
  for (const d of drivers) assert.ok(d.verified === undefined || d.verified === true, `${d.id}: verified is true or absent`);

  // The type selector lists the families in this order: every family with a verified driver first.
  const families = new DriverRegistry(drivers).families();
  const verifiedFamilies = families.filter((f) => f.drivers.some((d) => d.verified)).map((f) => f.id);
  assert.deepEqual(verifiedFamilies, ['jk', 'ant', 'jbd', 'daly', 'atorch']);
  assert.deepEqual(families.slice(0, verifiedFamilies.length).map((f) => f.id), verifiedFamilies);
  // Inside the JBD family the UP rack BMS (not verified) comes after the DD A5 driver.
  assert.deepEqual(families.find((f) => f.id === 'jbd')?.drivers.map((d) => `${d.id}${d.verified ? '' : '?'}`), ['jbd', 'jbd-up-rs485?']);

  // The app's default demo is the first definition with a simulator.
  assert.equal(drivers.find((d) => d.demo)?.id, 'jk-ble');
});

test('order: on a shared Bluetooth service the verified drivers are probed first', () => {
  const registry = new DriverRegistry(drivers);
  const ff00 = registry.bleCandidates({ name: 'Unnamed', services: ['0000ff00-0000-1000-8000-00805f9b34fb'] });
  const ffe0 = registry.bleCandidates({ name: 'Unnamed', services: ['0000ffe0-0000-1000-8000-00805f9b34fb'] });
  for (const list of [ff00, ffe0]) {
    const flags = list.map((c) => !!c.definition.verified);
    assert.ok(flags.includes(false) && flags.indexOf(false) > 0 && !flags.slice(flags.indexOf(false)).includes(true), list.map((c) => c.definition.id).join(', '));
  }
  // A name still ranks its driver first, verified or not.
  assert.equal(registry.bleCandidates({ name: 'GW-24S4EB', services: ['0000ffe0-0000-1000-8000-00805f9b34fb'] })[0].definition.id, 'neey-ble');
  // Serial: every verified driver before the first one that is not verified.
  const serial = registry.serialCandidates().map((c) => !!c.definition.verified);
  assert.ok(serial.indexOf(false) > 0 && !serial.slice(serial.indexOf(false)).includes(true));
});
