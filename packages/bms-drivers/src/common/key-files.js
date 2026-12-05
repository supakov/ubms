import { msg } from '@ubms/bms-core';
import { hex } from '@ubms/transport';
import { md5 } from './crypto.js';

/**
 * Key files (docs/key-files.md): key material that replaces the copy built into a driver, for
 * example after a vendor app changes it. The desktop app reads them from its `keys` folder
 * (apps/web/src/keys.js) and installs them here; drivers take them with `keyMaterial(id)` when a
 * session starts and fall back to their built-in copy. Every file is checked by name and size,
 * and by MD5 when the spec names one, so a wrong file is reported at start instead of failing a
 * session later.
 *
 * @typedef {Object} KeyFileSpec
 * @property {string} id key used by the drivers
 * @property {string} file expected file name (compared case-insensitively)
 * @property {string} label msg() literal shown in the app
 * @property {number} size bytes
 * @property {string} [md5] lower case hex digest of the expected content; without it any content
 *   of the right size is accepted (material that may change)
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
    // Size only: the file exists to replace the built-in table when the EcoFlow app changes it.
    size: 65280,
  }),
  // BLUETTI encrypted layer (docs/protocols/bluetti.md, spec 4.2), size only for the same reason.
  Object.freeze({ id: 'bluetti.localKey', file: 'bluetti-local-aes-key.bin', label: msg('BLUETTI local AES key'), size: 16 }),
  Object.freeze({ id: 'bluetti.signingKey', file: 'bluetti-signing-key-l1.bin', label: msg('BLUETTI app signing key (L1)'), size: 32 }),
  Object.freeze({ id: 'bluetti.deviceKey', file: 'bluetti-device-key-k2.bin', label: msg('BLUETTI device key (K2)'), size: 64 }),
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
    if (spec.md5 && hex(md5(bytes)).toLowerCase() !== spec.md5) {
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
