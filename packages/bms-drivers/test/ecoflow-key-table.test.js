import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { ecoflowKeyTable } from '../src/ecoflow/key-table.js';
import { KEY_TABLE_SIZE, sessionKey } from '../src/ecoflow/crypto.js';
import { fromBase64 } from '../src/common/util.js';

const SPEC = readFileSync(new URL('../../../docs/protocols/ecoflow.md', import.meta.url), 'utf8');

/** @param {string} algorithm @param {Uint8Array} bytes */
const digest = (algorithm, bytes) => createHash(algorithm).update(bytes).digest('hex');

test('key table: the built-in table matches the size and digests of spec 3.3', () => {
  const table = ecoflowKeyTable();
  assert.equal(table.length, KEY_TABLE_SIZE);
  assert.equal(table.length, 65280);
  const sha = digest('sha256', table);
  const md5 = digest('md5', table);
  assert.equal(sha, '3d1ba59b40c46bc86ba35fa231a3db196b448bbdfb1635c88ddd42f24abd4b2a');
  assert.equal(md5, '7b670dee9677ca6dff5285656484dfa9');
  assert.ok(SPEC.includes(sha) && SPEC.includes(md5), 'the spec records the same digests');
});

test('key table: gives the session key of the handshake vector (spec 8.2)', () => {
  const srand = Uint8Array.from({ length: 16 }, (_, i) => i);
  const key = sessionKey(ecoflowKeyTable(), srand, [5, 1]);
  assert.equal(Buffer.from(key).toString('hex'), 'f18802e66add2c83f2de17ae87688120');
});

test('key table: decoded once and shared', () => {
  assert.equal(ecoflowKeyTable(), ecoflowKeyTable());
});

test('base64: decodes like Node, with and without padding', () => {
  for (const length of [0, 1, 2, 3, 4, 5, 16, 255, 256]) {
    const bytes = Uint8Array.from({ length }, (_, i) => (i * 37 + 11) & 0xff);
    const text = Buffer.from(bytes).toString('base64');
    assert.deepEqual(fromBase64(text), bytes, text);
    assert.deepEqual(fromBase64(text.replace(/=+$/, '')), bytes, `${text} without padding`);
  }
  assert.throws(() => fromBase64('AB$C'), /Invalid base64 character/);
});
