import { msg } from '@ubms/bms-core';
import { fromHex, withTimeout } from '@ubms/transport';
import { installKeyFiles } from '@ubms/bms-drivers';

/**
 * Key files of the desktop app (docs/key-files.md): key material that replaces the copy built into
 * a driver, for example after a vendor app changes it. The Rust side (`keys_list`,
 * apps/desktop/src-tauri/src/keys.rs) reads the `keys` folder next to the app; this module hands
 * the files to the drivers (`installKeyFiles` in packages/bms-drivers/src/common/key-files.js),
 * which check them. Nothing
 * here throws: problems end up in the report (More, Plugins) and in the protocol log. Everything
 * except `loadDesktopKeys` runs in Node too, so the tests use the same path as the app.
 *
 * @typedef {Object} KeyListing result of `keys_list`
 * @property {string[]} dirs folders that are read (also missing ones)
 * @property {Array<{ file: string, hex: string }>} files
 * @property {Array<{ file: string, error: string }>} errors files the bridge did not read
 *
 * @typedef {Object} KeyReport
 * @property {string[]} dirs
 * @property {Array<{ file: string, label: string }>} loaded
 * @property {Array<{ file: string, message: string, params: Record<string, any> }>} failures
 * @property {string[]} ignored files that no driver uses
 */

/** Longest wait for the key list. */
export const KEY_TIMEOUT_MS = 3000;

/** Source tag of key file entries in the protocol log. */
const LOG_SOURCE = 'keys';

/** Texts of the Rust bridge (keys.rs), listed here so they are translated. */
export const KEY_BRIDGE_ERRORS = [msg('A key file with this name was already read from an earlier folder')];

/** @param {string} text @param {Record<string, any>} params */
function fill(text, params) {
  return text.replace(/\{(\w+)\}/g, (m, name) => (name in params ? String(params[name]) : m));
}

/** @param {unknown} err */
const errorText = (err) => (err instanceof Error ? err.message : String(err));

/**
 * Reads the key files through `list` and installs them for the drivers. Only names, sizes and
 * results are logged, never the content.
 * @param {Object} opts
 * @param {() => Promise<KeyListing>} opts.list the bridge's `keys_list`
 * @param {import('@ubms/transport').ProtocolLog} [opts.log]
 * @param {typeof installKeyFiles} [opts.install]
 * @param {number} [opts.timeoutMs]
 * @returns {Promise<KeyReport>}
 */
export async function loadKeys({ list, log, install = installKeyFiles, timeoutMs = KEY_TIMEOUT_MS }) {
  /** @type {KeyReport} */
  const report = { dirs: [], loaded: [], failures: [], ignored: [] };
  /** @param {string} file @param {string} message @param {Record<string, any>} [params] */
  const fail = (file, message, params = {}) => {
    report.failures.push({ file, message, params });
    log?.warn(`Key file ${file || 'list'}: ${fill(message, params)}`, { source: LOG_SOURCE });
  };
  /** @type {any} */
  let listing;
  try {
    listing = await withTimeout(Promise.resolve().then(list), timeoutMs, msg('No answer from the desktop app'));
  } catch (err) {
    fail('', msg('The key files could not be read: {error}'), { error: errorText(err) });
    return report;
  }
  report.dirs = Array.isArray(listing?.dirs) ? listing.dirs.map(String) : [];
  for (const e of Array.isArray(listing?.errors) ? listing.errors : []) fail(String(e?.file ?? ''), String(e?.error ?? ''));
  /** @type {Array<{ file: string, bytes: Uint8Array }>} */
  const files = [];
  for (const f of Array.isArray(listing?.files) ? listing.files : []) {
    if (typeof f?.file !== 'string' || typeof f?.hex !== 'string') continue;
    try {
      files.push({ file: f.file, bytes: fromHex(f.hex) });
    } catch (err) {
      fail(f.file, msg('The key file could not be read: {error}'), { error: errorText(err) });
    }
  }
  const result = install(files);
  for (const r of result.rejected) fail(r.file, r.message, r.params);
  for (const l of result.loaded) {
    report.loaded.push({ file: l.file, label: l.label });
    log?.event(`Key file ${l.file} loaded (${l.label})`, { source: LOG_SOURCE });
  }
  report.ignored = result.ignored;
  for (const file of result.ignored) log?.event(`Key file ${file} is not used by any driver`, { source: LOG_SOURCE });
  return report;
}

/**
 * Desktop app: read the key folder through the bridge and keep the report for the Plugins view.
 * @param {import('./controller.js').AppController} ctrl
 * @param {{ timeoutMs?: number }} [opts]
 */
export async function loadDesktopKeys(ctrl, { timeoutMs } = {}) {
  const invoke = /** @type {any} */ (window).__TAURI__.core.invoke;
  const report = await loadKeys({ list: () => invoke('keys_list'), log: ctrl.log, timeoutMs });
  ctrl.setKeyFiles(report);
  return report;
}
