# 0012. Packed single-file build

Status: accepted, 2026-12-08

## Context

The single-file build of [0005](0005-single-file-build.md) had grown to about 3 MB. People pass
`ubms.html` around and open it from disk on phones and laptops, so its size matters; nobody reads
the built file. Two thirds of it were the 11 translation catalogs: objects keyed by the English
source text, so the text of every key was stored 11 times. Most of the rest is code, and the
EcoFlow key table (random bytes as base64).

## Decision

The production build makes three changes to the file; the source files, the dev server
(`npm run dev`) and the tests stay as they are.

1. **Catalogs with one shared key list** (`apps/web/build/catalogs.js`, a Vite plugin). In the
   build each catalog module (`apps/web/src/locales/<lang>.json`, `packages/ui/locales/<lang>.json`)
   becomes the list of its values in the order of one key list that the bundle holds once; the
   catalog object is rebuilt when the module is evaluated. `locales/index.js` still imports the
   JSON files.
2. **Packed app script** (`apps/web/build/pack.js`, a Vite plugin after `vite-plugin-singlefile`).
   The inline module script is compressed with gzip (`node:zlib`, level 9) and stored at the end of
   the body as `<script type="text/plain" id="ubms-code" data-length="<bytes>">`. The text holds 13
   bits per two characters of a 91 character alphabet (printable ASCII without space, `"`, `<`
   and `\`), so it can never end the element early and survives any ASCII-compatible
   transcoding; base64 would be about 8 % larger. A small classic start script follows it
   (`apps/web/build/unpack.js`, minified at build time): it decodes the text, decompresses it with
   `DecompressionStream('gzip')`, or with its own inflate (RFC 1951, CRC-32 and size checked)
   where the browser has none or it fails, and adds the code to the head as an inline
   `<script type="module">`, which is how the unpacked build runs it. If unpacking fails, the
   loading text of the page shows the reason ("ubms could not start: ...").
3. **No module preload polyfill**: the single file has no preload links
   (`build.modulePreload.polyfill: false`).

`UBMS_UNPACKED=1 npm run build` keeps the script readable (steps 1 and 3 only);
`UBMS_MULTIFILE=1` still gives a regular multi-file build.

### Measurements

Sizes of `dist/ubms.html` built from the 0.1.6 code.

| Build | Bytes |
| --- | --- |
| 0.1.6 as released | 2 986 196 |
| without the module preload polyfill | 2 985 538 |
| and catalogs with one shared key list (`UBMS_UNPACKED=1`) | 2 250 460 |
| packed with base64 instead, without the shared key list | 1 174 544 |
| packed, without the shared key list | 1 084 590 |
| packed with base64 instead | 886 968 |
| packed (all three steps) | 819 138 |

The start script is 3.5 KB of it. Brotli instead of gzip would have given about 650 000 bytes.

Unpacking costs time at the start. In headless Edge on the development PC (Windows, busy with
other builds, so the times vary between sessions) decoding the text took about 20 to 25 ms and
`DecompressionStream` about 30 to 45 ms, while the smaller HTML file is parsed faster. Opened
from `file://`, the app rendered (`<ubms-app>` got its content) at a median of 442 ms with the
0.1.6 file and 498 ms with the packed one (15 runs each); other sessions gave +40 to +80 ms,
10 to 20 %. With the built-in decoder instead of `DecompressionStream` unpacking took about
190 ms (376 ms against 517 ms).

## Alternatives considered

- Raw bytes in a `windows-1252` page (about 2 % overhead instead of 23 %): a server that sends
  `charset=utf-8` in its `Content-Type`, as static hosts do, overrides the page and destroys the
  data.
- Brotli (about 20 % smaller than gzip): `DecompressionStream` does not offer it in every engine,
  so every start would run a JavaScript brotli decoder (third-party code with a 120 KB
  dictionary) instead of the browser's own gzip.
- Running the code from a Blob URL with `import()`: one more way of loading a module (a `blob:`
  URL from a `file://` page, which a Content-Security-Policy would have to allow as well) for no
  gain; an inline module script is what the unpacked build already runs.
- Minifying the whitespace inside Lit templates: about 23 KB before compression but only about
  2 KB after it, and it needs another build dependency.
- zopfli instead of zlib for the gzip data: a few percent smaller, but another build dependency.

## Consequences

- The file is about 3.6 times smaller; the app starts a little later (see the measurements).
- It needs what the app needed before (module scripts, typed arrays, `TextDecoder`).
  `DecompressionStream` (Chrome and Edge 80, Firefox 113, Safari 16.4) is optional; without it
  (older WebKit, for example the webview of the desktop app on macOS 10.15 or with an old
  WebKitGTK) the built-in decoder unpacks the 2.25 MB script in about 0.2 s on a desktop CPU.
- The app script no longer runs before `DOMContentLoaded`: with `DecompressionStream` it runs
  after `DOMContentLoaded` and `load`, with the built-in decoder after `DOMContentLoaded` but
  before `load` (headless Edge). Nothing in the app waits for these events; code that runs before
  the app (the Tauri bridge, test scripts) must not either.
- The packed data does not compress again, so a server sends about 0.67 MB whatever compression
  it uses. Whether that is more or less than before depends on the server: the unpacked 0.1.6
  page was about 0.57 MB with brotli at its best level, 0.69 MB with brotli at level 4 and
  0.88 MB with gzip. The service worker caches the page. A host that compresses with brotli at
  its best level and should send less can deploy a `UBMS_UNPACKED=1` build (about 0.52 MB).
- The desktop installers barely change, because Tauri compresses the embedded files anyway.
- A Content-Security-Policy would have to allow the inline start script and the inline module
  script it adds (`'unsafe-inline'`, or hashes of both). The desktop app (`csp: null`) and the
  hosted copy send none.
- The built file is not readable. Debug with `UBMS_UNPACKED=1` or the dev server.
