import { msg } from '@ubms/bms-core';
import { hex } from '@ubms/transport';
import { md5 } from './crypto.js';

/**
 * Key files (docs/key-files.md): data that some encrypted device sessions need and that ubms does
 * not ship. The desktop app reads them from its `keys` folder (apps/web/src/keys.js) and installs
 * them here; drivers take them with `keyMaterial(id)` when a session starts. Every file is checked
 * by name, size and MD5, so a wrong file is reported at start instead of failing a session later.
 *
 * @typedef {Object} KeyFileSpec
 * @property {string} id key used by the drivers
 * @property {string} file expected file name (compared case-insensitively)
 * @property {string} label msg() literal shown in the app
 * @property {number} size bytes
 * @property {string} md5 lower case hex digest of the expected content
 *
 * @typedef {Object} KeyFileReport
 * @property {Array<{ file: string, id: string, label: string }>} loaded
 * @property {Array<{ file: string, message: string, params: Record<string, any> }>} rejected
 * @property {string[]} ignored names that no driver uses
 */

/** @type {readonly KeyFileSpec[]} */
export const KEY_FILES = Object.freeze([
  Object.freeze({
    id: 'ecoflow.keyTable',
    file: 'ecoflow-key-table.bin',
    label: msg('EcoFlow session key table'),
    size: 65280,
    md5: '7b670dee9677ca6dff5285656484dfa9',
  }),
]);

/** @type {Map<string, Uint8Array>} */
const store = new Map();

/**
 * Checks key files and keeps the accepted ones for the drivers. A later call adds to the earlier
 * ones (a file with the same id replaces the old content).
 * @param {Array<{ file: string, bytes: Uint8Array }>} files
 * @param {readonly KeyFileSpec[]} [specs]
 * @returns {KeyFileReport}
 */
export function installKeyFiles(files, specs = KEY_FILES) {
  /** @type {KeyFileReport} */
  const report = { loaded: [], rejected: [], ignored: [] };
  for (const { file, bytes } of files) {
    const spec = specs.find((s) => s.file.toLowerCase() === file.toLowerCase());
    if (!spec) {
      report.ignored.push(file);
      continue;
    }
    if (bytes.length !== spec.size) {
      report.rejected.push({ file, message: msg('The file has {size} bytes instead of {expected}.'), params: { size: bytes.length, expected: spec.size } });
      continue;
    }
    if (hex(md5(bytes)).toLowerCase() !== spec.md5) {
      report.rejected.push({ file, message: msg('The content of the file is not the expected one.'), params: {} });
      continue;
    }
    store.set(spec.id, Uint8Array.from(bytes));
    report.loaded.push({ file, id: spec.id, label: spec.label });
  }
  return report;
}

/**
 * Installed key material, or null.
 * @param {string} id
 * @returns {Uint8Array | null}
 */
export function keyMaterial(id) {
  return store.get(id) ?? null;
}

/**
 * Sets or removes key material without the checks of `installKeyFiles` (tests).
 * @param {string} id
 * @param {Uint8Array | null} bytes
 */
export function setKeyMaterial(id, bytes) {
  if (bytes) store.set(id, bytes);
  else store.delete(id);
}
