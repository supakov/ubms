import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { missingFiles, notesDir, notesFile, notesProblems, releaseBody, root } from '../release.mjs';
import { releaseFileUrl, releaseFiles, releaseGroups, releasePageUrl } from '../../apps/web/src/release.js';

const read = (/** @type {string} */ rel) => readFileSync(path.join(root, rel), 'utf8');
const version = JSON.parse(read('package.json')).version;
const script = path.join(root, 'scripts/release.mjs');
/** @param {string[]} args */
const run = (args) => spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', windowsHide: true });

test('the current version has release notes that can be published', () => {
  const text = readFileSync(notesFile(version), 'utf8');
  assert.deepEqual(notesProblems(version, text), []);
});

test('every file in docs/releases is the notes of one version and can be published', () => {
  for (const name of readdirSync(notesDir)) {
    if (name === 'README.md') continue;
    const m = name.match(/^(\d+\.\d+\.\d+)\.md$/);
    assert.ok(m, `${name}: release notes are named <version>.md`);
    assert.deepEqual(notesProblems(m[1], readFileSync(path.join(notesDir, name), 'utf8')), [], name);
  }
});

test('the release text drops the title line and keeps the rest', () => {
  assert.equal(releaseBody('# ubms 9.9.9\r\n\r\n## New\r\n\r\n- One\r\n\r\n'), '## New\n\n- One\n');
  // Wrapped lines are joined (GitHub shows every line break), lists and nested lists are kept.
  assert.equal(
    releaseBody('# ubms 9.9.9\n\nFirst line\nwraps here.\n\n- Item\n  continues.\n  - Nested\n    too.\n- Next\n\n```\ncode\nlines\n```\n'),
    'First line wraps here.\n\n- Item continues.\n  - Nested too.\n- Next\n\n```\ncode\nlines\n```\n',
  );
  assert.deepEqual(notesProblems('9.9.9', '# ubms 9.9.9\n\nSee [docs](../plugins.md).\n'), [
    'relative link "../plugins.md": use a full https://github.com/... URL',
  ]);
  assert.equal(notesProblems('9.9.9', '# ubms 9.9.8\n\nText\n').length, 1);
  assert.equal(notesProblems('9.9.9', '# ubms 9.9.9\n\n').length, 1);
});

test('notes prints the release text and fails without a notes file', () => {
  const ok = run(['notes', version]);
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(ok.stdout, releaseBody(readFileSync(notesFile(version), 'utf8')));
  const missing = run(['notes', '99.0.0']);
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /docs\/releases\/99\.0\.0\.md/);
});

test('the release file names match the files the workflows build (as published for v0.1.4)', () => {
  assert.deepEqual(
    releaseFiles('0.1.4').map((f) => f.file).sort(),
    [
      'ubms-0.1.4-1.x86_64.rpm',
      'ubms.html',
      'ubms_0.1.4_amd64.AppImage',
      'ubms_0.1.4_amd64.deb',
      'ubms_0.1.4_android.apk',
      'ubms_0.1.4_universal.dmg',
      'ubms_0.1.4_x64-setup.exe',
      'ubms_0.1.4_x64_en-US.msi',
      'ubms_0.1.4_x64_portable.exe',
    ],
  );
  // The names that our scripts set (the others come from the Tauri bundler and productName).
  assert.match(read('scripts/collect-desktop.mjs'), /`ubms_\$\{version\}_x64_portable\.exe`/);
  assert.match(read('.github/workflows/android.yml'), /ubms_\$\{version\}_android\.apk/);
  assert.equal(JSON.parse(read('apps/desktop/src-tauri/tauri.conf.json')).productName, 'ubms');
});

test('download links point to the release of the version', () => {
  const repo = 'https://github.com/supakov/ubms';
  assert.equal(releasePageUrl(repo, '0.1.4'), `${repo}/releases/tag/v0.1.4`);
  assert.equal(releaseFileUrl(repo, '0.1.4', 'ubms.html'), `${repo}/releases/download/v0.1.4/ubms.html`);
  const groups = releaseGroups('0.1.4');
  assert.deepEqual(
    groups.map((g) => g.platform),
    ['Windows', 'macOS', 'Linux', 'Android', 'HTML'],
  );
  assert.equal(groups.flatMap((g) => g.files).length, releaseFiles('0.1.4').length);
});

test('files fails when a linked release file was not built', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'ubms-release-'));
  try {
    for (const f of releaseFiles('1.2.3')) writeFileSync(path.join(dir, f.file), '');
    const ok = run(['files', '1.2.3', dir]);
    assert.equal(ok.status, 0, ok.stderr);
    rmSync(path.join(dir, 'ubms_1.2.3_android.apk'));
    const bad = run(['files', '1.2.3', dir]);
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /ubms_1\.2\.3_android\.apk/);
    assert.deepEqual(missingFiles('1.2.3', ['ubms.html']).length, releaseFiles('1.2.3').length - 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
