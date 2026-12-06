import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (/** @type {string} */ rel) => readFileSync(path.join(root, rel), 'utf8');

/** Language codes of the catalog files in a folder, without the English plural forms. @param {string} dir */
const catalogs = (dir) =>
  readdirSync(path.join(root, dir))
    .map((f) => f.match(/^([a-z]{2,3})\.json$/)?.[1])
    .filter((l) => l && l !== 'en')
    .sort();

const app = catalogs('apps/web/src/locales');

test('the UI kit has a catalog for every language of the app', () => {
  assert.deepEqual(catalogs('packages/ui/locales'), app);
});

test('every catalog is offered in Preferences and registered', () => {
  const block = read('apps/web/src/controller.js').match(/export const LANGUAGES = \[([^]*?)\];/)?.[1] ?? '';
  const offered = [...block.matchAll(/code: '([a-z]+)'/g)].map((m) => m[1]);
  assert.equal(offered[0], 'en', 'English comes first');
  assert.deepEqual(offered.slice(1).sort(), app);
  const index = read('apps/web/src/locales/index.js');
  for (const l of app) {
    assert.match(index, new RegExp(`from '\\./${l}\\.json'`), `${l}: app catalog imported`);
    assert.match(index, new RegExp(`from '@ubms/ui/locales/${l}\\.json'`), `${l}: kit catalog imported`);
    assert.match(index, new RegExp(`i18n\\.register\\('${l}'`), `${l}: registered`);
  }
});

test('docs/i18n.md lists the languages', () => {
  const line = read('docs/i18n.md').match(/^Languages: (.*)$/m)?.[1] ?? '';
  assert.deepEqual([...line.matchAll(/`([a-z]+)`/g)].map((m) => m[1]).sort(), app);
});
