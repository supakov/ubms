import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ProtocolLog } from '@ubms/transport';
import { KEY_BRIDGE_ERRORS, loadKeys } from '../src/keys.js';

/** Stand-in for installKeyFiles that accepts `good.bin` only. */
const install = (/** @type {Array<{ file: string, bytes: Uint8Array }>} */ files) => {
  const report = { loaded: /** @type {any[]} */ ([]), rejected: /** @type {any[]} */ ([]), ignored: /** @type {string[]} */ ([]), seen: files };
  for (const f of files) {
    if (f.file === 'good.bin') report.loaded.push({ file: f.file, id: 'good', label: 'Good key' });
    else if (f.file === 'bad.bin') report.rejected.push({ file: f.file, message: 'The file has {size} bytes instead of {expected}.', params: { size: f.bytes.length, expected: 4 } });
    else report.ignored.push(f.file);
  }
  return report;
};

test('keys: the listing is decoded, checked and logged without the content', async () => {
  const log = new ProtocolLog();
  /** @type {any} */
  let installed;
  const report = await loadKeys({
    list: async () => ({
      dirs: ['/app/keys'],
      files: [
        { file: 'good.bin', hex: '0a0b0c0d' },
        { file: 'bad.bin', hex: '01' },
        { file: 'other.json', hex: '7b7d' },
        { file: 'odd.bin', hex: 'abc' },
        { file: 42, hex: '00' },
      ],
      errors: [{ file: 'same.bin', error: KEY_BRIDGE_ERRORS[0] }],
    }),
    log,
    install: (files) => {
      installed = files;
      return install(files);
    },
  });
  assert.deepEqual(
    installed.map((/** @type {any} */ f) => [f.file, Array.from(f.bytes)]),
    [
      ['good.bin', [10, 11, 12, 13]],
      ['bad.bin', [1]],
      ['other.json', [0x7b, 0x7d]],
    ],
  );
  assert.deepEqual(report.dirs, ['/app/keys']);
  assert.deepEqual(report.loaded, [{ file: 'good.bin', label: 'Good key' }]);
  assert.deepEqual(report.ignored, ['other.json']);
  assert.deepEqual(
    report.failures.map((f) => f.file),
    ['same.bin', 'odd.bin', 'bad.bin'],
  );
  const texts = log.entries().filter((e) => e.source === 'keys').map((e) => e.text ?? '');
  assert.ok(texts.some((t) => /good\.bin loaded \(Good key\)/.test(t)));
  assert.ok(texts.some((t) => /bad\.bin: The file has 1 bytes instead of 4\./.test(t)));
  assert.ok(texts.some((t) => /other\.json is not used by any driver/.test(t)));
  assert.ok(!texts.some((t) => /0a0b0c0d/i.test(t)), 'the content is never logged');
});

test('keys: a failing or silent bridge gives a report with one failure', async () => {
  const failing = await loadKeys({ list: async () => Promise.reject(new Error('no bridge')), install });
  assert.deepEqual(failing.failures, [{ file: '', message: 'The key files could not be read: {error}', params: { error: 'no bridge' } }]);
  assert.deepEqual(failing.loaded, []);
  const silent = await loadKeys({ list: () => new Promise(() => {}), install, timeoutMs: 50 });
  assert.equal(silent.failures.length, 1);
  assert.equal(silent.failures[0].params.error, 'No answer from the desktop app');
  const empty = await loadKeys({ list: async () => ({ dirs: ['/app/keys'], files: [], errors: [] }), install });
  assert.deepEqual(empty, { dirs: ['/app/keys'], loaded: [], failures: [], ignored: [] });
});
