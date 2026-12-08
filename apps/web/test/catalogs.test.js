import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { catalogFiles, catalogModule, keysModule, sharedKeys } from '../build/catalogs.js';

const dirs = [fileURLToPath(new URL('../src/locales/', import.meta.url)), fileURLToPath(new URL('../../../packages/ui/locales/', import.meta.url))];

/** Evaluate the shared key module and return its catalog() function. @param {string[]} keys */
async function catalogFunction(keys) {
  const source = keysModule(keys);
  const mod = await import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`);
  return mod.catalog;
}

/** The values a catalog module passes to catalog(). @param {string} source */
function values(source) {
  const m = source.match(/^import \{ catalog \} from 'virtual:ubms-catalog-keys';\nexport default catalog\((.*)\);$/s);
  assert.ok(m, source);
  return JSON.parse(m[1]);
}

test('catalogs: every catalog of the app and the UI kit is rebuilt exactly from the shared keys', async () => {
  const files = catalogFiles(dirs);
  assert.ok(files.some((f) => f.endsWith('uk.json')) && files.some((f) => f.endsWith('en.json')));
  assert.equal(files.length, new Set(files).size);
  const catalogs = files.map((f) => JSON.parse(readFileSync(f, 'utf8')));
  const keys = sharedKeys(catalogs);
  const catalog = await catalogFunction(keys);
  for (const [i, file] of files.entries()) {
    assert.deepEqual(catalog(values(catalogModule(catalogs[i], keys))), catalogs[i], file);
  }
  // Every key text is stored once.
  assert.equal(keys.length, new Set(keys).size);
  assert.deepEqual(new Set(keys), new Set(catalogs.flatMap((c) => Object.keys(c))));
});

test('catalogs: keys a catalog lacks stay missing, empty strings and plural forms stay as they are', async () => {
  const a = { One: 'Eins', Two: '', '{count} cells': { one: '{count} Zelle', other: '{count} Zellen' }, Four: 'Vier' };
  const b = { Three: 'Drei', One: 'Uno' };
  // The smaller catalog comes first.
  const keys = sharedKeys([a, b]);
  assert.deepEqual(keys, ['Three', 'One', 'Two', '{count} cells', 'Four']);
  const catalog = await catalogFunction(keys);
  // Missing keys at the end are left out.
  assert.deepEqual(values(catalogModule(b, keys)), ['Drei', 'Uno']);
  assert.deepEqual(values(catalogModule(a, keys)), [0, 'Eins', '', { one: '{count} Zelle', other: '{count} Zellen' }, 'Vier']);
  assert.deepEqual(catalog(values(catalogModule(a, keys))), a);
  assert.deepEqual(catalog(values(catalogModule(b, keys))), b);
  assert.ok(!Object.hasOwn(catalog(values(catalogModule(b, keys))), 'Two'));
});
