/**
 * Packed single-file build (docs/decisions/0012-packed-single-file.md).
 *
 * The app script of the single HTML file is compressed with gzip and stored as text in a
 * `<script type="text/plain">` block, 13 bits per two characters of a 91 character alphabet
 * (base64 would need about 8 % more). A small classic script made from unpack.js decompresses it
 * when the page opens and runs it as the same inline module script the unpacked build has.
 */
import { readFileSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { minifySync } from 'vite';
import { ALPHABET } from './unpack.js';

/** Id of the text block with the packed app; unpack.js reads it. */
export const CODE_ID = 'ubms-code';

/**
 * Text form of bytes that unpack.js decodes with decodeText(): 13 bits per pair of characters,
 * least significant bits first, the last pair padded with zero bits.
 * @param {Uint8Array} bytes
 * @returns {string}
 */
export function encodeText(bytes) {
  /** @type {string[]} */
  const out = [];
  const pair = (/** @type {number} */ v) => out.push(ALPHABET[v % 91] + ALPHABET[Math.floor(v / 91)]);
  let acc = 0;
  let bits = 0;
  for (const b of bytes) {
    acc |= b << bits;
    bits += 8;
    if (bits >= 13) {
      pair(acc & 8191);
      acc >>>= 13;
      bits -= 13;
    }
  }
  if (bits > 0) pair(acc);
  return out.join('');
}

/**
 * The start script: unpack.js without its `export` keywords, wrapped in a function that calls
 * start(), minified.
 * @returns {string}
 */
export function startScript() {
  const source = readFileSync(new URL('./unpack.js', import.meta.url), 'utf8').replace(/^export /gm, '');
  const { code, errors } = minifySync('unpack.js', `(() => {\n${source}\nstart();\n})();\n`, { compress: { target: 'es2017' } });
  if (errors.length) throw new Error(`unpack.js: ${errors.map((e) => e.message).join('; ')}`);
  return code.trim();
}

/** The inline app script of the single-file build: `<script type="module" ...>code</script>`. */
const MODULE_SCRIPT = /<script type="module"[^>]*>([^]*?)<\/script>/g;

/**
 * Pack the single HTML file: the inline module script leaves the head; the end of the body gets
 * the compressed script as a text block and the start script.
 * @param {string} html the output of vite-plugin-singlefile
 * @param {string} start the start script, see startScript()
 * @returns {string}
 */
export function packHtml(html, start) {
  const scripts = [...html.matchAll(MODULE_SCRIPT)];
  if (scripts.length !== 1) throw new Error(`Expected one inline module script in index.html, found ${scripts.length}`);
  const gzip = gzipSync(scripts[0][1], { level: 9 });
  const block = `<script type="text/plain" id="${CODE_ID}" data-length="${gzip.length}">${encodeText(gzip)}</script>`;
  // Neither the text nor the minified start script can end the script element early.
  if (/<\/script|<!--/i.test(start)) throw new Error('The start script contains </script or <!--');
  const parts = html.replace(MODULE_SCRIPT, '').split('</body>');
  if (parts.length !== 2) throw new Error('Expected one </body> in index.html');
  return `${parts[0]}${block}<script>${start}</script>\n</body>${parts[1]}`;
}

/**
 * Vite plugin (build only, after vite-plugin-singlefile) that packs index.html.
 * @returns {import('vite').Plugin}
 */
export function packSingleFile() {
  return {
    name: 'ubms-pack-single-file',
    apply: 'build',
    enforce: 'post',
    generateBundle: {
      order: 'post',
      handler(_options, bundle) {
        const html = bundle['index.html'];
        if (html?.type !== 'asset') throw new Error('index.html is missing from the bundle');
        html.source = packHtml(String(html.source), startScript());
      },
    },
  };
}
