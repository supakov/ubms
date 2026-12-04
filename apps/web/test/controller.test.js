import { test } from 'node:test';
import assert from 'node:assert/strict';

// Build constants of vite.config.js.
for (const k of ['__APP_VERSION__', '__APP_REVISION__', '__APP_COMMIT__']) /** @type {any} */ (globalThis)[k] = 'test';

/** localStorage in memory, shared by every controller of this file (like one browser profile). */
const mem = new Map();
/** @type {any} */ (globalThis).localStorage = {
  getItem: (/** @type {string} */ k) => (mem.has(k) ? mem.get(k) : null),
  setItem: (/** @type {string} */ k, /** @type {string} */ v) => void mem.set(k, String(v)),
  removeItem: (/** @type {string} */ k) => void mem.delete(k),
};

const { AppController } = await import('../src/controller.js');

/** @type {Array<{ message: string, tone?: string }>} */
const toasts = [];
// Installed after the controller module (and Lit) is loaded: toast() then finds this toaster.
/** @type {any} */ (globalThis).document = {
  visibilityState: 'hidden',
  documentElement: {
    dataset: {},
    style: {
      fontSize: '',
      setProperty(/** @type {string} */ k, /** @type {string} */ v) {
        if (k === 'font-size') this.fontSize = v;
      },
      removeProperty(/** @type {string} */ k) {
        if (k === 'font-size') this.fontSize = '';
      },
    },
  },
  addEventListener() {},
  querySelector: (/** @type {string} */ sel) =>
    sel === 'ui-toaster' ? { show: (/** @type {string} */ message, /** @type {any} */ o) => toasts.push({ message, tone: o?.tone }) } : null,
};

/** A controller connected to a demo device, with its settings read. @param {string} driverId */
async function connected(driverId) {
  const c = new AppController();
  await c.connectDemo(driverId);
  assert.equal(c.state.state, 'connected');
  await c.loadSettings();
  assert.ok(c.state.settings.values, 'settings read');
  toasts.length = 0;
  return c;
}

test('a write whose read-back fails is not reported as written', async () => {
  const c = await connected('jk-ble');
  const before = c.state.settings.values?.['cell.ovp'];
  const driver = /** @type {any} */ (c.session.driver);
  driver.readSettings = async () => {
    throw new Error('Timed out');
  };
  const results = await c.writeSettings([{ id: 'cell.ovp', value: Math.round((before - 0.05) * 1000) / 1000 }]);
  assert.equal(results[0].ok, true);
  assert.equal(results[0].readBackError, 'Timed out');
  assert.equal(toasts.length, 1);
  assert.equal(toasts[0].tone, 'warn');
  assert.match(toasts[0].message, /could not be read back: Timed out/);
  await c.disconnect();
});

test('a write without a connection resolves with failed results and a message', async () => {
  const c = new AppController();
  toasts.length = 0;
  const results = await c.writeSettings([{ id: 'cell.ovp', value: 3.6 }]);
  assert.deepEqual(
    results.map((r) => [r.id, r.ok]),
    [['cell.ovp', false]],
  );
  assert.ok(results[0].error);
  assert.equal(toasts.length, 1);
  assert.equal(toasts[0].tone, 'danger');
});

test('a rejected write shows the limit, not a placeholder', async () => {
  const c = await connected('ant');
  await c.writeSettings([{ id: 'ant.password', value: 'x'.repeat(40) }], { quiet: true });
  assert.equal(toasts.length, 1);
  assert.equal(toasts[0].tone, 'danger');
  assert.doesNotMatch(toasts[0].message, /\{max\}/);
  await c.disconnect();
});

test('a settings import skips values that do not fit the field', async () => {
  const c = await connected('jk-ble');
  const values = c.state.settings.values ?? {};
  assert.equal(values['switch.charge'], true);
  const file = (/** @type {Record<string, any>} */ v) => JSON.stringify({ format: 'ubms-settings', version: 1, driver: 'jk-ble', values: v });
  for (const raw of ['on', 'yes', null, {}]) {
    const { changes, skipped } = c.parseSettingsImport(file({ 'switch.charge': raw }));
    assert.deepEqual(changes, [], `switch.charge = ${JSON.stringify(raw)}`);
    assert.deepEqual(skipped, ['switch.charge']);
  }
  const off = c.parseSettingsImport(file({ 'switch.charge': false }));
  assert.deepEqual(off.changes, [{ id: 'switch.charge', value: false, from: true }]);
  const textField = /** @type {any} */ (c.state.settings.schema)?.groups.flatMap((/** @type {any} */ g) => g.fields).find((/** @type {any} */ f) => f.type === 'text' && !f.readOnly);
  if (textField) assert.deepEqual(c.parseSettingsImport(file({ [textField.id]: null })).skipped, [textField.id]);
  await c.disconnect();
});

test('a file that is not a settings export gives one translatable message', () => {
  const c = new AppController();
  for (const text of ['<!DOCTYPE html>', '{"format":"ubms-log"}']) {
    assert.throws(() => c.parseSettingsImport(text), { message: 'Not a ubms settings file' });
  }
});

test('reset preferences keeps the language after a restart', () => {
  const c = new AppController();
  c.setPref('lang', 'de');
  c.setPref('pollMs', 5000);
  c.resetPrefs();
  assert.equal(c.state.prefs.lang, 'de');
  assert.equal(c.state.prefs.pollMs, 1000);
  const next = new AppController();
  assert.equal(next.state.prefs.lang, 'de');
  assert.equal(next.state.prefs.pollMs, 1000);
});

test('the text size applies at once, survives a restart and returns to the default on reset', () => {
  const root = /** @type {any} */ (globalThis).document.documentElement;
  const c = new AppController();
  assert.equal(c.state.prefs.textScale, 1);
  c.setPref('textScale', 1.3);
  assert.equal(root.style.fontSize, '130%');
  assert.equal(root.dataset.textScale, '1.3');
  const next = new AppController();
  assert.equal(next.state.prefs.textScale, 1.3);
  next.resetPrefs();
  assert.equal(next.state.prefs.textScale, 1);
  assert.equal(root.style.fontSize, '');
  assert.equal(root.dataset.textScale, undefined);
  // A stored size the preferences do not offer falls back to the default.
  next.setPref('textScale', 7);
  const third = new AppController();
  assert.equal(third.state.prefs.textScale, 1);
  assert.equal(root.style.fontSize, '');
  third.resetPrefs();
});

test('Recent devices keep no Web Serial port whose id is valid for this page only', () => {
  const c = new AppController();
  const session = /** @type {any} */ (c.session);
  const emitConnected = (/** @type {any} */ handle) => {
    session.target = { kind: 'serial', handle };
    session.definition = { id: 'daly', vendor: 'Daly', protocol: 'Daly', deviceType: 'bms' };
    session.emit('state', { state: 'connected' });
  };
  emitConnected({ id: 'serial-abc-1', name: 'Serial port', unique: false });
  assert.deepEqual(c.state.recent, []);
  emitConnected({ id: 'usb-1a86-7523', name: 'CH340', unique: true });
  // The desktop app's ports have no `unique`: their id is the port path.
  emitConnected({ id: 'COM7', name: 'COM7' });
  assert.deepEqual(
    c.state.recent.map((r) => r.id),
    ['COM7', 'usb-1a86-7523'],
  );
  // Ends the history recording the 'connected' event started.
  session.emit('state', { state: 'idle' });
  session.target = null;
  session.definition = null;
});

test('settings and log exports leave passwords out', async () => {
  const { withoutSecrets } = await import('../src/controller.js');
  const schema = {
    groups: [
      {
        id: 'identity',
        label: 'Identity',
        fields: [
          { id: 'x.pin', label: 'PIN', type: 'text', secret: true },
          { id: 'x.bms_password', label: 'Password', type: 'text' },
          { id: 'cell.ovp', label: 'OVP', type: 'number' },
        ],
      },
    ],
  };
  assert.deepEqual(withoutSecrets(/** @type {any} */ (schema), { 'x.pin': '1234', 'x.bms_password': 'abc', 'cell.ovp': 3.65 }), { 'cell.ovp': 3.65 });
  assert.equal(withoutSecrets(/** @type {any} */ (schema), null), null);
});

test('a cancelled reconnect shows no toast', async () => {
  const c = new AppController();
  toasts.length = 0;
  /** @type {any} */ (c.session).reconnect = async () => {
    throw Object.assign(new Error('Cancelled'), { code: 'cancelled' });
  };
  await c.reconnect();
  assert.equal(toasts.length, 0);
  /** @type {any} */ (c.session).reconnect = async () => {
    throw new Error('Timed out');
  };
  await c.reconnect();
  assert.equal(toasts.length, 1);
});

test('availability is checked again when the Bluetooth provider reports a change', async () => {
  const c = new AppController();
  /** @type {Array<() => void>} */
  const handlers = [];
  let state = 'off';
  const ble = /** @type {any} */ (c.providers.ble);
  ble.availability = async () => ({ available: state === 'on' });
  ble.onAvailabilityChange = async (/** @type {() => void} */ h) => {
    handlers.push(h);
    return () => {};
  };
  await c.init();
  assert.equal(handlers.length, 1);
  assert.equal(/** @type {any} */ (c.state.availability).ble.available, false);
  state = 'on';
  handlers[0]();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(/** @type {any} */ (c.state.availability).ble.available, true);
});

test('values of remember fields are kept per device and passed to the next connection', async () => {
  const { buildSchema } = await import('@ubms/bms-core');
  const c = new AppController();
  const session = /** @type {any} */ (c.session);
  const handle = { id: 'ble-dev-1', name: 'EF-R3P' };
  session.target = { kind: 'ble', handle };
  session.settings = {
    schema: buildSchema([
      { id: 'x.serial', label: 'Serial number', group: 'identity', type: 'text', remember: true },
      { id: 'x.user', label: 'User', group: 'identity', type: 'text', secret: true, remember: true },
      { id: 'x.pin', label: 'PIN', group: 'identity', type: 'text', secret: true },
    ]),
    values: {},
  };
  const realWrite = session.writeSettings;
  session.writeSettings = async (/** @type {any[]} */ changes) => changes.map((ch) => ({ id: ch.id, ok: ch.value !== 'bad' }));
  await c.writeSettings(
    [
      { id: 'x.serial', value: 'R631ZEB4' },
      { id: 'x.user', value: 'bad' },
      { id: 'x.pin', value: '1234' },
    ],
    { quiet: true },
  );
  assert.deepEqual(c.storage.get('deviceOptions', {}), { 'ble:ble-dev-1': { 'x.serial': 'R631ZEB4' } }, 'only accepted remember fields');
  await c.writeSettings([{ id: 'x.user', value: '42' }], { quiet: true });
  assert.deepEqual(c.storage.get('deviceOptions', {})['ble:ble-dev-1'], { 'x.serial': 'R631ZEB4', 'x.user': '42' });
  // The next connection to this device gets them as driver options.
  /** @type {any} */
  let target = null;
  const realConnect = session.connect;
  session.connect = async (/** @type {any} */ t) => {
    target = t;
  };
  session.target = null;
  const next = new AppController();
  /** @type {any} */ (next.session).connect = session.connect;
  /** @type {any} */ (next).providers = { ...next.providers, ble: { get: () => handle } };
  await next.connectScannedDevice(/** @type {any} */ ({ id: handle.id, name: handle.name }), 'auto');
  assert.deepEqual(target?.options, { 'x.serial': 'R631ZEB4', 'x.user': '42' });
  // Forgetting the device forgets them.
  next.forgetRecent(/** @type {any} */ ({ id: handle.id, kind: 'ble', name: handle.name }));
  assert.deepEqual(next.storage.get('deviceOptions', {}), {});
  session.connect = realConnect;
  session.writeSettings = realWrite;
});

test('the EcoFlow demo logs in with the login data its definition gives', async () => {
  const c = await connected('ecoflow-ble');
  assert.equal(c.state.settings.values?.['ecoflow.serial'], 'R631ZEB4ZE7Q0001');
  assert.equal(c.state.settings.notice, null);
  assert.ok(c.state.settings.values?.['station.charge_limit'] >= 50);
  // A demo link has no device id: nothing is kept for it.
  await c.writeSettings([{ id: 'ecoflow.serial', value: 'R631ZEB4ZE7Q0001' }], { quiet: true });
  assert.deepEqual(c.storage.get('deviceOptions', {}), {});
  await c.disconnect();
});
