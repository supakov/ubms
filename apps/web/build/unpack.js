/**
 * Start of the packed single-file build (docs/decisions/0012-packed-single-file.md).
 *
 * The build (pack.js) stores the app script gzip-compressed in a text block of the page and
 * turns this file into a small classic script after it: the `export` keywords are removed, the
 * code is wrapped in a function that calls start(), and the result is minified. The tests import
 * this file as a module.
 *
 * start() decodes the text to the gzip bytes, decompresses them with the browser's
 * DecompressionStream, or with inflate() below where the browser has none (WebKit before
 * Safari 16.4) or it fails, and runs the app as an inline module script, like the unpacked build.
 * When that fails, the loading text of the page shows the reason.
 *
 * Plain ES2017 without dependencies: no optional chaining, no nullish coalescing.
 */

/** Characters of the text encoding: printable ASCII without space, `"`, `<` and `\` (91 characters). */
export const ALPHABET = Array.from({ length: 94 }, (_, i) => String.fromCharCode(33 + i))
  .filter((c) => c !== '"' && c !== '<' && c !== '\\')
  .join('');

/** Value of every character of ALPHABET by its code, -1 for other characters. */
const DIGITS = new Int8Array(128).fill(-1);
for (let i = 0; i < ALPHABET.length; i++) DIGITS[ALPHABET.charCodeAt(i)] = i;

/**
 * Bytes of a text written by encodeText() in pack.js: every pair of characters holds 13 bits
 * (91 * 91 >= 2^13), least significant bits first.
 * @param {string} text
 * @param {number} length number of bytes
 * @returns {Uint8Array}
 */
export function decodeText(text, length) {
  const out = new Uint8Array(length);
  let acc = 0;
  let bits = 0;
  let o = 0;
  for (let i = 0; o < length; i += 2) {
    const low = DIGITS[text.charCodeAt(i)];
    const high = DIGITS[text.charCodeAt(i + 1)];
    const value = low + high * 91;
    // A character outside the alphabet, the end of a cut off text (NaN is no index), or a pair
    // that encodeText() never writes.
    if (!(low >= 0 && high >= 0 && value < 8192)) throw new Error('the packed app is damaged or incomplete');
    acc |= value << bits;
    bits += 13;
    while (bits >= 8 && o < length) {
      out[o++] = acc & 255;
      acc >>>= 8;
      bits -= 8;
    }
  }
  return out;
}

/** Extra bits and base values of the length codes 257..285 and the distance codes (RFC 1951, 3.2.5). */
const LENGTH_EXTRA = [];
const LENGTH_BASE = [];
const DISTANCE_EXTRA = [];
const DISTANCE_BASE = [];
for (let i = 0, base = 3; i < 28; i++) {
  LENGTH_EXTRA.push(i < 8 ? 0 : (i >> 2) - 1);
  LENGTH_BASE.push(base);
  base += 1 << LENGTH_EXTRA[i];
}
LENGTH_EXTRA.push(0);
LENGTH_BASE.push(258);
for (let i = 0, base = 1; i < 30; i++) {
  DISTANCE_EXTRA.push(i < 4 ? 0 : (i >> 1) - 1);
  DISTANCE_BASE.push(base);
  base += 1 << DISTANCE_EXTRA[i];
}
/** Order of the code length code lengths in a dynamic block header. */
const CODE_LENGTH_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

/**
 * Canonical Huffman code from code lengths: the number of codes of every length and the symbols
 * ordered by code.
 * @param {ArrayLike<number>} lengths code length of every symbol, 0 for unused symbols
 */
function huffman(lengths) {
  const counts = new Uint16Array(16);
  const offsets = new Uint16Array(16);
  const symbols = new Uint16Array(lengths.length);
  for (let s = 0; s < lengths.length; s++) counts[lengths[s]]++;
  counts[0] = 0;
  for (let len = 1; len < 15; len++) offsets[len + 1] = offsets[len] + counts[len];
  for (let s = 0; s < lengths.length; s++) if (lengths[s]) symbols[offsets[lengths[s]]++] = s;
  return { counts, symbols };
}

/**
 * Decompress raw DEFLATE data (RFC 1951) whose decompressed size is known. A plain decoder that
 * reads one bit at a time: fast enough for a fallback, and short.
 * @param {Uint8Array} data
 * @param {number} size decompressed size in bytes
 * @returns {Uint8Array}
 */
export function inflate(data, size) {
  const out = new Uint8Array(size);
  let o = 0;
  let pos = 0;
  let buffer = 0;
  let count = 0;
  const damaged = () => new Error('the packed app is damaged');

  /** @param {number} n 0..16 */
  function bits(n) {
    while (count < n) {
      if (pos >= data.length) throw damaged();
      buffer |= data[pos++] << count;
      count += 8;
    }
    const value = buffer & ((1 << n) - 1);
    buffer >>>= n;
    count -= n;
    return value;
  }

  /** @param {{ counts: Uint16Array, symbols: Uint16Array }} code */
  function symbol(code) {
    let value = 0; // the bits read so far, first bit most significant
    let first = 0; // first code of the current length
    let index = 0; // index of that code in code.symbols
    for (let len = 1; len < 16; len++) {
      value |= bits(1);
      const n = code.counts[len];
      if (value - first < n) return code.symbols[index + value - first];
      index += n;
      first = (first + n) << 1;
      value <<= 1;
    }
    throw damaged();
  }

  /** @param {{ counts: Uint16Array, symbols: Uint16Array }} literals @param {{ counts: Uint16Array, symbols: Uint16Array }} distances */
  function codes(literals, distances) {
    for (;;) {
      let s = symbol(literals);
      if (s < 256) {
        if (o >= size) throw damaged();
        out[o++] = s;
      } else if (s === 256) {
        return;
      } else {
        s -= 257;
        if (s >= 29) throw damaged();
        const length = LENGTH_BASE[s] + bits(LENGTH_EXTRA[s]);
        const d = symbol(distances);
        if (d >= 30) throw damaged();
        const distance = DISTANCE_BASE[d] + bits(DISTANCE_EXTRA[d]);
        if (distance > o || o + length > size) throw damaged();
        for (let k = 0; k < length; k++, o++) out[o] = out[o - distance];
      }
    }
  }

  let last = 0;
  while (!last) {
    last = bits(1);
    const type = bits(2);
    if (type === 0) {
      // Stored block: skip to the byte boundary (bits() never keeps more than the rest of the
      // current byte), then LEN and its one's complement NLEN.
      buffer = 0;
      count = 0;
      if (pos + 4 > data.length) throw damaged();
      const length = data[pos] | (data[pos + 1] << 8);
      if ((length ^ (data[pos + 2] | (data[pos + 3] << 8))) !== 0xffff) throw damaged();
      pos += 4;
      if (pos + length > data.length || o + length > size) throw damaged();
      out.set(data.subarray(pos, pos + length), o);
      pos += length;
      o += length;
    } else if (type === 1) {
      // Fixed Huffman codes (RFC 1951, 3.2.6).
      const lengths = new Uint8Array(288).fill(8, 0, 144).fill(9, 144, 256).fill(7, 256, 280).fill(8, 280);
      codes(huffman(lengths), huffman(new Uint8Array(30).fill(5)));
    } else if (type === 2) {
      // Dynamic Huffman codes (RFC 1951, 3.2.7).
      const nlen = bits(5) + 257;
      const ndist = bits(5) + 1;
      const ncode = bits(4) + 4;
      const codeLengths = new Uint8Array(19);
      for (let i = 0; i < ncode; i++) codeLengths[CODE_LENGTH_ORDER[i]] = bits(3);
      const lengthCode = huffman(codeLengths);
      const lengths = new Uint8Array(nlen + ndist);
      for (let i = 0; i < lengths.length; ) {
        const s = symbol(lengthCode);
        if (s < 16) {
          lengths[i++] = s;
          continue;
        }
        let repeat = 0;
        let value = 0;
        if (s === 16) {
          if (i === 0) throw damaged();
          value = lengths[i - 1];
          repeat = 3 + bits(2);
        } else if (s === 17) {
          repeat = 3 + bits(3);
        } else {
          repeat = 11 + bits(7);
        }
        if (i + repeat > lengths.length) throw damaged();
        lengths.fill(value, i, i + repeat);
        i += repeat;
      }
      codes(huffman(lengths.subarray(0, nlen)), huffman(lengths.subarray(nlen)));
    } else {
      throw damaged();
    }
  }
  if (o !== size) throw damaged();
  return out;
}

/** CRC-32 of the gzip trailer (RFC 1952, 8). @param {Uint8Array} bytes */
function crc32(bytes) {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  let crc = -1;
  for (let i = 0; i < bytes.length; i++) crc = table[(crc ^ bytes[i]) & 255] ^ (crc >>> 8);
  return (crc ^ -1) >>> 0;
}

/**
 * Decompress a gzip member as node:zlib writes it (RFC 1952): a 10 byte header without optional
 * fields, raw DEFLATE data, then the CRC-32 and the size of the data, both checked.
 * @param {Uint8Array} bytes
 * @returns {Uint8Array}
 */
export function gunzip(bytes) {
  const n = bytes.length;
  if (n < 18 || bytes[0] !== 0x1f || bytes[1] !== 0x8b || bytes[2] !== 8 || bytes[3] !== 0) throw new Error('the packed app is damaged');
  const word = (/** @type {number} */ i) => (bytes[i] | (bytes[i + 1] << 8) | (bytes[i + 2] << 16) | (bytes[i + 3] << 24)) >>> 0;
  const out = inflate(bytes.subarray(10, n - 8), word(n - 4));
  if (crc32(out) !== word(n - 8)) throw new Error('the packed app is damaged');
  return out;
}

/**
 * The app script from the packed text.
 * @param {string} text
 * @param {number} length number of gzip bytes in the text
 * @returns {Promise<string>}
 */
export async function unpack(text, length) {
  const bytes = decodeText(text, length);
  if (typeof DecompressionStream === 'function') {
    try {
      const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
      return await new Response(stream).text();
    } catch (err) {
      console.warn('DecompressionStream failed, using the built-in decoder', err);
    }
  }
  return new TextDecoder().decode(gunzip(bytes));
}

/**
 * Unpack the app from the text block #ubms-code (its data-length attribute is the number of
 * bytes) and run it as a module script. On failure the element #boot shows the reason.
 * @returns {Promise<void>}
 */
export function start() {
  const block = document.getElementById('ubms-code');
  // A copy of the running page saved by the browser holds the unpacked app script instead.
  if (!block) return Promise.resolve();
  return unpack(block.textContent || '', Number(block.dataset.length)).then(
    (code) => {
      block.remove();
      const script = document.createElement('script');
      script.type = 'module';
      script.textContent = code;
      document.head.append(script);
    },
    (err) => {
      console.error(err);
      const boot = document.getElementById('boot');
      if (boot) boot.textContent = `ubms could not start: ${err instanceof Error ? err.message : err}. Download the file again.`;
    },
  );
}
