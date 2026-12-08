/**
 * Build-time form of the translation catalogs (docs/decisions/0012-packed-single-file.md).
 *
 * A catalog is a JSON object keyed by the English source text, so every catalog repeats every key.
 * In the production build each catalog module becomes the list of its values in the order of one
 * shared key list, which the bundle holds once; the catalog object is put back together when the
 * module is evaluated. The JSON files and `apps/web/src/locales/index.js` stay as they are, and the
 * dev server and the tests read the JSON files directly.
 */
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

/** Import name of the shared key list, as the catalog modules import it. */
const KEYS_IMPORT = 'virtual:ubms-catalog-keys';
/** Module id of the shared key list; the \0 prefix keeps other plugins away from it. */
const KEYS_ID = `\0${KEYS_IMPORT}`;
/**
 * Module id prefix of a catalog in its build-time form, followed by the file path without `.json`
 * (an id that ends in `.json` would go through Vite's JSON plugin).
 */
const CATALOG_PREFIX = '\0ubms-catalog:';
/** Value of a key that a catalog lacks (real values are strings or plural objects). */
const MISSING = 0;

/**
 * The catalog files in the given folders: every `*.json`, the English plural forms included.
 * @param {string[]} dirs absolute folder paths
 * @returns {string[]} absolute file paths in a stable order
 */
export function catalogFiles(dirs) {
  return dirs.flatMap((dir) =>
    readdirSync(dir)
      .filter((f) => f.endsWith('.json'))
      .sort()
      .map((f) => path.join(dir, f)),
  );
}

/**
 * Every key of the catalogs, each once, in the order of first appearance when the catalogs with
 * fewer keys come first. A small catalog (the UI kit's, the English plural forms) then has a short
 * value list instead of one with a place for every key of the app.
 * @param {Array<Record<string, unknown>>} catalogs
 * @returns {string[]}
 */
export function sharedKeys(catalogs) {
  const bySize = [...catalogs].sort((a, b) => Object.keys(a).length - Object.keys(b).length);
  return [...new Set(bySize.flatMap((c) => Object.keys(c)))];
}

/**
 * Source of the module that holds the shared key list and rebuilds catalog objects from it.
 * @param {string[]} keys
 */
export function keysModule(keys) {
  return [
    `const keys = ${JSON.stringify(keys)};`,
    `export function catalog(values) {`,
    `  const result = {};`,
    `  values.forEach((value, i) => {`,
    `    if (value !== ${MISSING}) result[keys[i]] = value;`,
    `  });`,
    `  return result;`,
    `}`,
  ].join('\n');
}

/**
 * Source of the build-time form of one catalog: its values in the order of the shared keys.
 * @param {Record<string, unknown>} catalog
 * @param {string[]} keys the shared key list, which holds every key of the catalog
 */
export function catalogModule(catalog, keys) {
  const values = keys.map((k) => (Object.hasOwn(catalog, k) ? catalog[k] : MISSING));
  while (values.length && values.at(-1) === MISSING) values.pop();
  return `import { catalog } from '${KEYS_IMPORT}';\nexport default catalog(${JSON.stringify(values)});`;
}

/**
 * Vite plugin (build only) that stores the keys of the catalogs in `dirs` once.
 * @param {{ dirs: string[] }} options absolute paths of the folders with catalog files
 * @returns {import('vite').Plugin}
 */
export function sharedCatalogKeys({ dirs }) {
  /** @type {Map<string, Record<string, unknown>> | null} catalog by normalized file path */
  let catalogs = null;
  /** @type {string[]} */
  let keys = [];
  const read = () => {
    catalogs = new Map(catalogFiles(dirs).map((f) => [path.normalize(f), JSON.parse(readFileSync(f, 'utf8'))]));
    keys = sharedKeys([...catalogs.values()]);
  };
  return {
    name: 'ubms-shared-catalog-keys',
    apply: 'build',
    enforce: 'pre',
    buildStart() {
      read();
    },
    async resolveId(source, importer, options) {
      if (source === KEYS_IMPORT) return KEYS_ID;
      if (!source.endsWith('.json')) return null;
      const resolved = await this.resolve(source, importer, { ...options, skipSelf: true });
      const file = resolved && path.normalize(resolved.id);
      if (!file || !catalogs?.has(file)) return null;
      return `${CATALOG_PREFIX}${file.slice(0, -'.json'.length)}`;
    },
    load(id) {
      if (id === KEYS_ID) return keysModule(keys);
      if (!id.startsWith(CATALOG_PREFIX)) return null;
      const file = `${id.slice(CATALOG_PREFIX.length)}.json`;
      this.addWatchFile(file);
      return catalogModule(/** @type {Record<string, unknown>} */ (catalogs?.get(file)), keys);
    },
  };
}
