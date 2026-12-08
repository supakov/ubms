import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const script = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../i18n-check.mjs');
const LANGS = ['uk', 'ru', 'de', 'fr'];

/** Trees made by the tests, removed when this file is done. @type {string[]} */
const trees = [];
after(() => {
  for (const dir of trees) rmSync(dir, { recursive: true, force: true });
});

/**
 * A tree with one app source file and the given catalogs (the same for every language).
 * @param {Record<string, unknown>} catalog
 * @param {Record<string, unknown>} [en]
 */
function tree(catalog, en = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'ubms-i18n-'));
  trees.push(dir);
  mkdirSync(path.join(dir, 'apps/web/src/locales'), { recursive: true });
  writeFileSync(path.join(dir, 'apps/web/src/app.js'), "t('Hello {name}');\nt('{count} cell(s)', { count });\n");
  writeFileSync(path.join(dir, 'apps/web/src/locales/en.json'), JSON.stringify(en));
  for (const lang of LANGS) writeFileSync(path.join(dir, `apps/web/src/locales/${lang}.json`), JSON.stringify(catalog));
  return dir;
}

/** @param {string} dir @param {string[]} [extra] */
const run = (dir, extra = []) =>
  spawnSync(process.execPath, [script, '--root', dir, ...extra], { encoding: 'utf8', windowsHide: true });

const PLURAL = { one: '{count} cell', other: '{count} cells' };

test('a clean tree passes', () => {
  const r = run(tree({ 'Hello {name}': 'Pryvit {name}', '{count} cell(s)': PLURAL }, { '{count} cell(s)': PLURAL }), ['--strict']);
  assert.equal(r.status, 0, r.stdout + r.stderr);
});

test('a placeholder error fails the check without --strict', () => {
  const r = run(tree({ 'Hello {name}': 'Pryvit {nmae}', '{count} cell(s)': PLURAL }, { '{count} cell(s)': PLURAL }));
  assert.equal(r.status, 1, r.stdout);
  assert.match(r.stdout, /placeholder: Hello \{name\}/);
});

test('a plural key translated as a plain string fails the check', () => {
  assert.equal(run(tree({ 'Hello {name}': 'Pryvit {name}', '{count} cell(s)': '{count} x' }, { '{count} cell(s)': PLURAL })).status, 1);
});

test('plural forms in a translation without English forms fail the check', () => {
  const r = run(tree({ 'Hello {name}': 'Pryvit {name}', '{count} cell(s)': PLURAL }));
  assert.equal(r.status, 1, r.stdout);
  assert.match(r.stdout, /no plural forms in en\.json/);
});

test('en.json is checked for placeholders, and for orphaned keys with --strict', () => {
  const broken = tree({ 'Hello {name}': 'Pryvit {name}', '{count} cell(s)': PLURAL }, { '{count} cell(s)': { one: 'a {list}', other: '{count} cells' } });
  const orphan = tree({ 'Hello {name}': 'Pryvit {name}', '{count} cell(s)': PLURAL }, { '{count} cell(s)': PLURAL, '{count} row(s)': PLURAL });
  assert.equal(run(broken).status, 1);
  assert.equal(run(orphan).status, 0, 'an unused key alone is only reported');
  assert.equal(run(orphan, ['--strict']).status, 1);
});

test('missing translations fail only with --strict', () => {
  const dir = tree({ 'Hello {name}': 'Pryvit {name}' }, { '{count} cell(s)': PLURAL });
  assert.equal(run(dir).status, 0);
  assert.equal(run(dir, ['--strict']).status, 1);
});
