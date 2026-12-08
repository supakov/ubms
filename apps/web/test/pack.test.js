import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { constants, deflateRawSync, gzipSync } from 'node:zlib';
import { encodeText, packHtml, startScript, CODE_ID } from '../build/pack.js';
import { ALPHABET, decodeText, gunzip, inflate, unpack } from '../build/unpack.js';

/** Deterministic pseudo-random bytes. @param {number} n @param {number} seed */
function noise(n, seed = 1) {
  const out = new Uint8Array(n);
  let x = seed;
  for (let i = 0; i < n; i++) {
    x = (Math.imul(x, 1103515245) + 12345) >>> 0;
    out[i] = x >>> 24;
  }
  return out;
}

/** A large real text with long and distant repetitions: every translation catalog. */
const catalogs = Buffer.from(
  ['cs', 'de', 'fr', 'ru', 'uk'].map((l) => readFileSync(new URL(`../src/locales/${l}.json`, import.meta.url), 'utf8')).join('\n'),
);

/** Inputs for the DEFLATE decoder: stored, fixed and dynamic blocks, short and long matches. */
const samples = {
  empty: new Uint8Array(0),
  'one byte': Uint8Array.of(42),
  'short text': Buffer.from('ubms, ubms, ubms: a short text gets fixed Huffman codes.'),
  'runs of one byte': new Uint8Array(100_000).fill(7),
  'random bytes': noise(70_000),
  'random bytes, repeated 40 KB apart': Buffer.concat([noise(40_000, 3), noise(40_000, 5), noise(40_000, 3)]),
  catalogs,
};

test('pack: the alphabet has 91 printable characters that are safe in a script element and a JS string', () => {
  assert.equal(ALPHABET.length, 91);
  assert.equal(new Set(ALPHABET).size, 91);
  for (const c of ALPHABET) {
    assert.ok(c > ' ' && c <= '~', JSON.stringify(c));
    assert.ok(!'"<\\'.includes(c), c);
  }
  // Two characters hold 13 bits.
  assert.ok(91 * 91 >= 2 ** 13);
});

test('pack: the text encoding round-trips every length and byte value', () => {
  for (let n = 0; n <= 40; n++) {
    const bytes = noise(n, n + 1);
    const text = encodeText(bytes);
    assert.equal(text.length, 2 * Math.ceil((8 * n) / 13));
    assert.deepEqual(decodeText(text, n), bytes);
  }
  const all = Uint8Array.from({ length: 256 * 3 }, (_, i) => i & 255);
  assert.deepEqual(decodeText(encodeText(all), all.length), all);
  assert.deepEqual(decodeText(encodeText(new Uint8Array(1000).fill(255)), 1000), new Uint8Array(1000).fill(255));
});

test('pack: a damaged or cut off text is refused', () => {
  const bytes = noise(100);
  const text = encodeText(bytes);
  assert.throws(() => decodeText(text.slice(0, -2), 100), /damaged or incomplete/);
  assert.throws(() => decodeText(`${text.slice(0, 10)} ${text.slice(11)}`, 100), /damaged or incomplete/);
  assert.throws(() => decodeText(`${text.slice(0, 10)}\u00e9${text.slice(11)}`, 100), /damaged or incomplete/);
});

test('pack: inflate() decodes what node:zlib writes, with every strategy', () => {
  const strategies = { default: constants.Z_DEFAULT_STRATEGY, fixed: constants.Z_FIXED, huffman: constants.Z_HUFFMAN_ONLY, rle: constants.Z_RLE, filtered: constants.Z_FILTERED };
  for (const [name, data] of Object.entries(samples)) {
    for (const level of [0, 1, 9]) {
      for (const [strategyName, strategy] of Object.entries(strategies)) {
        const packed = deflateRawSync(data, { level, strategy });
        assert.deepEqual(inflate(packed, data.length), new Uint8Array(data), `${name}, level ${level}, ${strategyName}`);
      }
    }
  }
});

test('pack: gunzip() checks the size and the CRC-32 and refuses damaged data', () => {
  const zipped = gzipSync(catalogs, { level: 9 });
  assert.deepEqual(gunzip(zipped), new Uint8Array(catalogs));
  // Damage in the data, in the CRC, in the size and in the header.
  for (const at of [zipped.length >> 1, zipped.length - 6, zipped.length - 2, 0]) {
    const bad = Uint8Array.from(zipped);
    bad[at] ^= 0x10;
    assert.throws(() => gunzip(bad), /damaged/, `byte ${at}`);
  }
  assert.throws(() => gunzip(zipped.subarray(0, zipped.length - 100)), /damaged/);
  // Bytes after the end of the last block are refused through the size check.
  assert.throws(() => inflate(deflateRawSync(catalogs), catalogs.length + 1), /damaged/);
});

test('pack: unpack() restores the text with DecompressionStream', async () => {
  const text = `${catalogs.toString('utf8')}\nÄnderung, напруга, 3.0–3.65 V`;
  const zipped = gzipSync(text, { level: 9 });
  assert.equal(await unpack(encodeText(zipped), zipped.length), text);
});

const page = `<!doctype html>
<html>
  <head>
    <title>t</title>
    <script type="module" crossorigin>window.ran = 'Änderung \\x3C/script> напруга';</script>
  </head>
  <body>
    <div id="app"><div id="boot">Loading…</div></div>
  </body>
</html>
`;

test('pack: packHtml() moves the module script into a text block at the end of the body', () => {
  const html = packHtml(page, 'start()');
  assert.doesNotMatch(html, /type="module"/);
  const m = html.match(new RegExp(`<script type="text/plain" id="${CODE_ID}" data-length="(\\d+)">([^<]*)</script><script>start\\(\\)</script>\\n</body>`));
  assert.ok(m, html);
  const code = new TextDecoder().decode(gunzip(decodeText(m[2], Number(m[1]))));
  assert.equal(code, "window.ran = 'Änderung \\x3C/script> напруга';");
  assert.throws(() => packHtml(page.replace('<script type="module" crossorigin>', '<script>'), 'start()'), /one inline module script/);
  assert.throws(() => packHtml(page.replace('</head>', '<script type="module">1</script></head>'), 'start()'), /one inline module script/);
  assert.throws(() => packHtml(page, 'x = "</script>"'), /start script/);
});

/**
 * Run the start script of a packed page against a minimal DOM in a fresh context.
 * @param {string} html packed page
 * @param {{ native: boolean }} options whether the context has DecompressionStream
 */
async function boot(html, { native }) {
  const block = html.match(/<script type="text\/plain" id="([^"]+)" data-length="(\d+)">([^<]*)<\/script>/);
  const start = html.match(/<script>([^]*?)<\/script>\n<\/body>/);
  assert.ok(block && start);
  const appended = [];
  const boot = { textContent: 'Loading…' };
  const elements = {
    [block[1]]: { textContent: block[3], dataset: { length: block[2] }, remove() {} },
    boot,
  };
  const document = {
    getElementById: (/** @type {string} */ id) => elements[id] ?? null,
    createElement: (/** @type {string} */ tag) => ({ tag }),
    head: { append: (/** @type {any} */ el) => appended.push(el) },
  };
  const errors = [];
  const console = { error: (/** @type {any} */ e) => errors.push(e), warn: () => {} };
  const context = vm.createContext({ document, console, TextDecoder, Blob, Response, ...(native ? { DecompressionStream } : {}) });
  vm.runInContext(start[1], context);
  // The start script returns at once; wait until the app script is added or the reason is shown.
  for (let i = 0; i < 400 && !appended.length && boot.textContent === 'Loading…'; i++) await new Promise((r) => setTimeout(r, 5));
  return { appended, boot, errors };
}

for (const native of [true, false]) {
  test(`pack: the start script runs the app as a module script (${native ? 'DecompressionStream' : 'built-in decoder'})`, async () => {
    const html = packHtml(page, startScript());
    const { appended, boot: bootText, errors } = await boot(html, { native });
    assert.deepEqual(errors, []);
    assert.equal(appended.length, 1);
    assert.equal(appended[0].tag, 'script');
    assert.equal(appended[0].type, 'module');
    assert.equal(appended[0].textContent, "window.ran = 'Änderung \\x3C/script> напруга';");
    assert.equal(bootText.textContent, 'Loading…');
  });
}

test('pack: the start script does nothing in a saved copy of the running page (no text block)', () => {
  const appended = [];
  const document = { getElementById: () => null, createElement: () => ({}), head: { append: (/** @type {any} */ el) => appended.push(el) } };
  assert.doesNotThrow(() => vm.runInContext(startScript(), vm.createContext({ document, console })));
  assert.equal(appended.length, 0);
});

test('pack: a damaged packed page shows the reason instead of the loading text', async () => {
  const html = packHtml(page, startScript());
  // Swap two characters of the payload: the text still decodes, the CRC-32 does not match.
  const damaged = html.replace(/(data-length="\d+">.{20})(.)(.)/, '$1$3$2');
  assert.notEqual(damaged, html);
  for (const native of [true, false]) {
    const { appended, boot: bootText, errors } = await boot(damaged, { native });
    assert.equal(appended.length, 0);
    assert.match(bootText.textContent, /^ubms could not start: .+\. Download the file again\.$/);
    assert.equal(errors.length, 1);
  }
  const cut = html.replace(/(data-length="\d+">[^<]{20})[^<]*/, '$1');
  const { boot: cutText } = await boot(cut, { native: false });
  assert.equal(cutText.textContent, 'ubms could not start: the packed app is damaged or incomplete. Download the file again.');
});
