import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { KEY_FILES, installKeyFiles, keyMaterial, setKeyMaterial } from '../src/index.js';

/** @param {Uint8Array} bytes */
const md5hex = (bytes) => createHash('md5').update(bytes).digest('hex');

const SPEC_BYTES = Uint8Array.from({ length: 32 }, (_, i) => (i * 7) & 0xff);
const SPECS = Object.freeze([{ id: 'test.key', file: 'test-key.bin', label: 'Test key', size: 32, md5: md5hex(SPEC_BYTES) }]);

test('key files: a matching file is installed, a copy is kept', () => {
  try {
    const bytes = Uint8Array.from(SPEC_BYTES);
    const report = installKeyFiles([{ file: 'TEST-KEY.BIN', bytes }], SPECS);
    assert.deepEqual(report, { loaded: [{ file: 'TEST-KEY.BIN', id: 'test.key', label: 'Test key' }], rejected: [], ignored: [] });
    bytes[0] ^= 0xff;
    assert.deepEqual(keyMaterial('test.key'), SPEC_BYTES, 'the store keeps its own copy');
  } finally {
    setKeyMaterial('test.key', null);
  }
  assert.equal(keyMaterial('test.key'), null);
});

test('key files: wrong size, wrong content and unknown names are reported, nothing is installed', () => {
  const other = Uint8Array.from(SPEC_BYTES);
  other[5] ^= 1;
  const report = installKeyFiles(
    [
      { file: 'test-key.bin', bytes: SPEC_BYTES.subarray(0, 31) },
      { file: 'test-key.bin', bytes: other },
      { file: 'notes.json', bytes: new Uint8Array(3) },
    ],
    SPECS,
  );
  assert.deepEqual(report.loaded, []);
  assert.deepEqual(report.ignored, ['notes.json']);
  assert.deepEqual(
    report.rejected.map((r) => [r.file, r.message, r.params]),
    [
      ['test-key.bin', 'The file has {size} bytes instead of {expected}.', { size: 31, expected: 32 }],
      ['test-key.bin', 'The content of the file is not the expected one.', {}],
    ],
  );
  assert.equal(keyMaterial('test.key'), null);
});

test('key files: the BLUETTI keys can be replaced, checked by size only (docs/key-files.md)', () => {
  const expected = [
    ['bluetti.localKey', 'bluetti-local-aes-key.bin', 16],
    ['bluetti.signingKey', 'bluetti-signing-key-l1.bin', 32],
    ['bluetti.deviceKey', 'bluetti-device-key-k2.bin', 64],
  ];
  for (const [id, file, size] of expected) {
    const spec = KEY_FILES.find((s) => s.id === id);
    assert.ok(spec, id);
    assert.equal(spec.file, file);
    assert.equal(spec.size, size);
    assert.equal(spec.md5, undefined);
  }
  const report = installKeyFiles([
    { file: 'bluetti-device-key-k2.bin', bytes: new Uint8Array(91) },
    { file: 'bluetti-local-aes-key.bin', bytes: new Uint8Array(16).fill(7) },
  ]);
  try {
    assert.deepEqual(report.rejected.map((r) => r.params), [{ size: 91, expected: 64 }], 'a DER key is not accepted');
    assert.deepEqual(report.loaded.map((l) => l.id), ['bluetti.localKey']);
    assert.deepEqual(keyMaterial('bluetti.localKey'), new Uint8Array(16).fill(7));
  } finally {
    setKeyMaterial('bluetti.localKey', null);
  }
});

test('key files: a file that replaces the EcoFlow table is checked by size only (docs/key-files.md)', () => {
  const spec = KEY_FILES.find((s) => s.id === 'ecoflow.keyTable');
  assert.ok(spec);
  assert.equal(spec.file, 'ecoflow-key-table.bin');
  assert.equal(spec.size, 65280);
  assert.equal(spec.md5, undefined, 'a newer EcoFlow app may change the table');
  const short = installKeyFiles([{ file: 'ecoflow-key-table.bin', bytes: new Uint8Array(65279) }]);
  assert.equal(short.rejected.length, 1);
  assert.equal(keyMaterial('ecoflow.keyTable'), null);
  try {
    const other = Uint8Array.from({ length: 65280 }, (_, i) => i & 0xff);
    const report = installKeyFiles([{ file: 'ECOFLOW-KEY-TABLE.BIN', bytes: other }]);
    assert.deepEqual(report.loaded.map((l) => l.id), ['ecoflow.keyTable']);
    assert.deepEqual(keyMaterial('ecoflow.keyTable'), other);
  } finally {
    setKeyMaterial('ecoflow.keyTable', null);
  }
});
