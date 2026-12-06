#!/usr/bin/env node
/**
 * Release helpers, used by the Release workflow (.github/workflows/release.yml) and the tests:
 *
 *   node scripts/release.mjs notes <version>          print the GitHub release text of a version
 *   node scripts/release.mjs files <version> <dir>    fail when <dir> lacks a release file
 *
 * The release text is docs/releases/<version>.md without its title line (GitHub shows the release
 * title itself). `notes` fails when the file is missing or empty, or when it links to a relative
 * path, which would be a dead link on the release page.
 *
 * `files` checks the built files against apps/web/src/release.js, the list the About block links
 * to, so a renamed installer cannot leave dead download links behind.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { releaseFiles } from '../apps/web/src/release.js';

export const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const notesDir = path.join(root, 'docs/releases');

/** @param {string} version */
export const notesFile = (version) => path.join(notesDir, `${version}.md`);

/**
 * Problems of a release notes file. An empty list means it can be published.
 * @param {string} version
 * @param {string} text the whole file
 * @returns {string[]}
 */
export function notesProblems(version, text) {
  const problems = [];
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  if (lines[0] !== `# ubms ${version}`) problems.push(`the first line must be "# ubms ${version}"`);
  if (!releaseBody(text).trim()) problems.push('there is no text after the title');
  for (const m of text.matchAll(/\]\(([^)\s]+)[^)]*\)/g)) {
    if (!/^(https?:|mailto:|#)/.test(m[1])) problems.push(`relative link "${m[1]}": use a full https://github.com/... URL`);
  }
  return problems;
}

/**
 * The release text: the file without its title line and the blank lines after it. Lines wrapped
 * inside a paragraph or a list item are joined, because GitHub shows every line break of a
 * release text as a break.
 * @param {string} text
 */
export function releaseBody(text) {
  const lines = text.replace(/\r\n/g, '\n').replace(/^# .*\n/, '').replace(/^\s*\n/, '').trimEnd().split('\n');
  /** @type {string[]} */
  const out = [];
  let fence = false;
  for (const line of lines) {
    const t = line.trim();
    if (t.startsWith('```')) fence = !fence;
    const prev = out.at(-1) ?? '';
    const block = !t || /^([-*+] |\d+\. |#|\||>|```)/.test(t);
    if (!fence && !block && prev.trim() && !/^(#|\||```)/.test(prev.trim())) out[out.length - 1] = `${prev} ${t}`;
    else out.push(line);
  }
  return `${out.join('\n')}\n`;
}

/**
 * Release files of a version that are not among the given names.
 * @param {string} version
 * @param {string[]} names
 */
export const missingFiles = (version, names) => releaseFiles(version).map((f) => f.file).filter((f) => !names.includes(f));

/** @param {string} message */
function fail(message) {
  console.error(message);
  process.exit(1);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [command, version, dir] = process.argv.slice(2);
  if (!version || !/^\d+\.\d+\.\d+$/.test(version)) fail('Usage: node scripts/release.mjs notes|files <version> [dir]');
  if (command === 'notes') {
    const file = notesFile(version);
    if (!existsSync(file)) fail(`No release notes: write docs/releases/${version}.md (see docs/releases/README.md)`);
    const text = readFileSync(file, 'utf8');
    const problems = notesProblems(version, text);
    if (problems.length) fail(`docs/releases/${version}.md:\n  ${problems.join('\n  ')}`);
    process.stdout.write(releaseBody(text));
  } else if (command === 'files') {
    if (!dir || !existsSync(dir)) fail(`No such folder: ${dir}`);
    const names = readdirSync(dir);
    const missing = missingFiles(version, names);
    if (missing.length) fail(`Release files missing in ${dir}:\n  ${missing.join('\n  ')}\nThe About block links to them (apps/web/src/release.js).`);
    const extra = names.filter((n) => !releaseFiles(version).some((f) => f.file === n));
    if (extra.length) console.log(`Also attached, not linked from About: ${extra.join(', ')}`);
    console.log(`All ${releaseFiles(version).length} release files are present.`);
  } else {
    fail('Usage: node scripts/release.mjs notes|files <version> [dir]');
  }
}
