/**
 * Pure TypeScript RFC 9649 VP8L Lossless WebP Encoder (Zero native/WASM dependencies).
 * Used as a rock-solid offline fallback on iOS WKWebView & Safari where both Apple ImageIO
 * CGImageDestination and HTMLCanvasElement.toBlob('image/webp') lack WebP encoding support.
 */

const CODE_LENGTH_ORDER = [17, 18, 0, 1, 2, 3, 4, 5, 16, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15];

class BitWriter {
  private buf: Uint8Array;
  private bytePos = 0;
  private bitBuf = 0;
  private bitCount = 0;

  constructor(initialCapacity: number) {
    this.buf = new Uint8Array(Math.max(256, initialCapacity));
  }

  private ensureCapacity(extraBytes: number) {
    if (this.bytePos + extraBytes <= this.buf.length) return;
    let nextLen = this.buf.length * 2;
    while (nextLen < this.bytePos + extraBytes) nextLen *= 2;
    const grown = new Uint8Array(nextLen);
    grown.set(this.buf.subarray(0, this.bytePos));
    this.buf = grown;
  }

  writeBits(value: number, numBits: number) {
    if (numBits <= 0) return;
    this.bitBuf |= (value & ((1 << numBits) - 1)) << this.bitCount;
    this.bitCount += numBits;
    if (this.bitCount >= 8) {
      this.ensureCapacity(8);
      while (this.bitCount >= 8) {
        this.buf[this.bytePos++] = this.bitBuf & 0xff;
        this.bitBuf >>>= 8;
        this.bitCount -= 8;
      }
    }
  }

  finish(): Uint8Array {
    if (this.bitCount > 0) {
      this.ensureCapacity(1);
      this.buf[this.bytePos++] = this.bitBuf & 0xff;
      this.bitBuf = 0;
      this.bitCount = 0;
    }
    return this.buf.subarray(0, this.bytePos);
  }
}

function reverseBits(code: number, len: number): number {
  let out = 0;
  for (let i = 0; i < len; i++) {
    out = (out << 1) | ((code >>> i) & 1);
  }
  return out;
}

/**
 * Builds canonical Huffman bit-lengths bounded by `maxBits` (<= 15 for VP8L, <= 7 for code-length tree).
 */
function buildLengthLimitedCodeLengths(freqs: Uint32Array, maxBits: number): Uint8Array {
  const n = freqs.length;
  const lengths = new Uint8Array(n);
  const active: Array<{ sym: number; freq: number }> = [];
  for (let i = 0; i < n; i++) {
    if (freqs[i] > 0) active.push({ sym: i, freq: freqs[i] });
  }

  if (active.length === 0) return lengths;
  if (active.length === 1) {
    lengths[active[0].sym] = 1;
    return lengths;
  }

  interface Node {
    freq: number;
    sym: number;
    left?: Node;
    right?: Node;
  }

  const runHuffman = (scaleShift: number): number => {
    lengths.fill(0);
    const heap: Node[] = active.map((a) => ({
      freq: Math.max(1, Math.ceil(a.freq / (1 << scaleShift))),
      sym: a.sym,
    }));
    while (heap.length > 1) {
      heap.sort((a, b) => a.freq - b.freq);
      const a = heap.shift()!;
      const b = heap.shift()!;
      heap.push({ freq: a.freq + b.freq, sym: -1, left: a, right: b });
    }
    let maxDepth = 0;
    const walk = (node: Node, depth: number) => {
      if (node.sym >= 0) {
        lengths[node.sym] = depth;
        if (depth > maxDepth) maxDepth = depth;
        return;
      }
      if (node.left) walk(node.left, depth + 1);
      if (node.right) walk(node.right, depth + 1);
    };
    walk(heap[0], 0);
    return maxDepth;
  };

  // Increase frequency flattening until natural Huffman tree stays strictly within `maxBits`
  for (let shift = 0; shift <= 24; shift++) {
    if (runHuffman(shift) <= maxBits) {
      return lengths;
    }
  }

  // Guaranteed complete fallback: uniform ceil(log2(active.length)) tree (Kraft sum == 1)
  lengths.fill(0);
  const k = active.length;
  let bits = 1;
  while ((1 << bits) < k) bits++;
  const slots = 1 << bits;
  const shorterCount = slots - k;
  for (let i = 0; i < k; i++) {
    lengths[active[i].sym] = i < shorterCount ? bits - 1 : bits;
  }
  return lengths;
}

function buildCanonicalCodes(lengths: Uint8Array, maxBits: number): Uint32Array {
  const n = lengths.length;
  const blCount = new Uint32Array(maxBits + 1);
  for (let i = 0; i < n; i++) {
    if (lengths[i] > 0) blCount[lengths[i]]++;
  }
  const nextCode = new Uint32Array(maxBits + 1);
  let code = 0;
  for (let bits = 1; bits <= maxBits; bits++) {
    code = (code + blCount[bits - 1]) << 1;
    nextCode[bits] = code;
  }
  const codes = new Uint32Array(n);
  for (let sym = 0; sym < n; sym++) {
    const len = lengths[sym];
    if (len > 0) {
      codes[sym] = reverseBits(nextCode[len]++, len);
    }
  }
  return codes;
}

interface PrefixTable {
  codes: Uint32Array;
  lengths: Uint8Array;
}

function writePrefixCode(bw: BitWriter, freqs: Uint32Array, alphabetSize: number): PrefixTable {
  const uniqueSyms: number[] = [];
  for (let i = 0; i < alphabetSize; i++) {
    if (freqs[i] > 0) uniqueSyms.push(i);
  }

  const codes = new Uint32Array(alphabetSize);
  const lengths = new Uint8Array(alphabetSize);

  // Simple 1-symbol or 2-symbol prefix code (huge savings on opaque alpha or flat channels!)
  if (uniqueSyms.length === 0) {
    bw.writeBits(1, 1); // is_simple_code = 1
    bw.writeBits(0, 1); // num_symbols - 1 = 0 (1 symbol)
    bw.writeBits(0, 1); // is_first_8bits = 0 (1-bit symbol)
    bw.writeBits(0, 1); // symbol 0
    return { codes, lengths };
  }

  if (uniqueSyms.length === 1 && uniqueSyms[0] < 256) {
    const s0 = uniqueSyms[0];
    bw.writeBits(1, 1); // is_simple_code = 1
    bw.writeBits(0, 1); // 1 symbol -> 0 bits per pixel!
    if (s0 <= 1) {
      bw.writeBits(0, 1);
      bw.writeBits(s0, 1);
    } else {
      bw.writeBits(1, 1);
      bw.writeBits(s0, 8);
    }
    return { codes, lengths };
  }

  if (uniqueSyms.length === 2 && uniqueSyms[0] < 256 && uniqueSyms[1] < 256) {
    const [s0, s1] = uniqueSyms;
    bw.writeBits(1, 1); // is_simple_code = 1
    bw.writeBits(1, 1); // 2 symbols -> 1 bit per pixel!
    if (s0 <= 1) {
      bw.writeBits(0, 1);
      bw.writeBits(s0, 1);
    } else {
      bw.writeBits(1, 1);
      bw.writeBits(s0, 8);
    }
    bw.writeBits(s1, 8);
    codes[s0] = 0;
    lengths[s0] = 1;
    codes[s1] = 1;
    lengths[s1] = 1;
    return { codes, lengths };
  }

  // Normal canonical Huffman prefix code (RFC 9649 Section 3.5.2.2)
  const symLengths = buildLengthLimitedCodeLengths(freqs, 15);
  const symCodes = buildCanonicalCodes(symLengths, 15);

  // RLE-encode `symLengths` using meta symbols 0..15, 16 (repeat prev), 17 (repeat zero 3..10), 18 (repeat zero 11..138)
  const rleSyms: number[] = [];
  const rleExtraBits: number[] = [];
  const rleExtraVals: number[] = [];
  let i = 0;
  while (i < alphabetSize) {
    const len = symLengths[i];
    if (len === 0) {
      let run = 1;
      while (i + run < alphabetSize && symLengths[i + run] === 0 && run < 138) run++;
      if (run >= 11) {
        rleSyms.push(18);
        rleExtraBits.push(7);
        rleExtraVals.push(run - 11);
      } else if (run >= 3) {
        rleSyms.push(17);
        rleExtraBits.push(3);
        rleExtraVals.push(run - 3);
      } else {
        for (let k = 0; k < run; k++) {
          rleSyms.push(0);
          rleExtraBits.push(0);
          rleExtraVals.push(0);
        }
      }
      i += run;
    } else {
      rleSyms.push(len);
      rleExtraBits.push(0);
      rleExtraVals.push(0);
      i++;
      let rep = 0;
      while (i + rep < alphabetSize && symLengths[i + rep] === len && rep < 6) rep++;
      if (rep >= 3) {
        rleSyms.push(16);
        rleExtraBits.push(2);
        rleExtraVals.push(rep - 3);
        i += rep;
      }
    }
  }

  const clFreqs = new Uint32Array(19);
  for (const s of rleSyms) clFreqs[s]++;
  const clLengths = buildLengthLimitedCodeLengths(clFreqs, 7);
  const clCodes = buildCanonicalCodes(clLengths, 7);

  let numCodeLengths = 19;
  while (numCodeLengths > 4 && clLengths[CODE_LENGTH_ORDER[numCodeLengths - 1]] === 0) {
    numCodeLengths--;
  }

  bw.writeBits(0, 1); // is_simple_code = 0 (normal prefix code)
  bw.writeBits(numCodeLengths - 4, 4);
  for (let k = 0; k < numCodeLengths; k++) {
    bw.writeBits(clLengths[CODE_LENGTH_ORDER[k]], 3);
  }
  bw.writeBits(0, 1); // use_max_symbol = 0 (decode full alphabetSize)

  // If only 1 unique code-length symbol exists, RFC 9649 assigns it 0 bits (skip writing per-entry bits)
  let activeClCount = 0;
  for (let k = 0; k < 19; k++) {
    if (clLengths[k] > 0) activeClCount++;
  }
  for (let idx = 0; idx < rleSyms.length; idx++) {
    const s = rleSyms[idx];
    if (activeClCount > 1) {
      bw.writeBits(clCodes[s], clLengths[s]);
    }
    if (rleExtraBits[idx] > 0) {
      bw.writeBits(rleExtraVals[idx], rleExtraBits[idx]);
    }
  }

  return { codes: symCodes, lengths: symLengths };
}

/**
 * Encodes an RGBA pixel buffer into a 100% spec-compliant RFC 9649 Lossless WebP (`RIFF....WEBPVP8L`).
 * Applies VP8L Subtract-Green decorrelation transform for improved lossless compression.
 */
export function encodeWebpLosslessFromRgba(
  rgba: Uint8ClampedArray | Uint8Array,
  width: number,
  height: number,
): Uint8Array {
  if (width < 1 || height < 1 || width > 16384 || height > 16384) {
    throw new Error(`Invalid WebP dimensions: ${width}x${height}`);
  }
  const pixelCount = width * height;
  if (rgba.length < pixelCount * 4) {
    throw new Error('RGBA buffer smaller than width * height * 4');
  }

  // Apply VP8L Subtract-Green transform (type 2): r' = (r - g) & 255, b' = (b - g) & 255
  const rArr = new Uint8Array(pixelCount);
  const gArr = new Uint8Array(pixelCount);
  const bArr = new Uint8Array(pixelCount);
  const aArr = new Uint8Array(pixelCount);

  const gFreqs = new Uint32Array(280);
  const rFreqs = new Uint32Array(256);
  const bFreqs = new Uint32Array(256);
  const aFreqs = new Uint32Array(256);
  let alphaUsed = 0;

  for (let p = 0; p < pixelCount; p++) {
    const off = p * 4;
    const r = rgba[off];
    const g = rgba[off + 1];
    const b = rgba[off + 2];
    const a = rgba[off + 3];
    if (a < 255) alphaUsed = 1;
    const dr = (r - g) & 0xff;
    const db = (b - g) & 0xff;
    rArr[p] = dr;
    gArr[p] = g;
    bArr[p] = db;
    aArr[p] = a;
    gFreqs[g]++;
    rFreqs[dr]++;
    bFreqs[db]++;
    aFreqs[a]++;
  }

  const bw = new BitWriter(pixelCount * 2 + 256);

  // VP8L Header
  bw.writeBits(0x2f, 8); // signature
  bw.writeBits(width - 1, 14);
  bw.writeBits(height - 1, 14);
  bw.writeBits(alphaUsed, 1);
  bw.writeBits(0, 3); // version = 0

  // Transform: SubtractGreen (present=1, type=2 (0b10), next_present=0)
  bw.writeBits(1, 1);
  bw.writeBits(2, 2);
  bw.writeBits(0, 1);

  // Color cache = 0, Meta prefix = 0
  bw.writeBits(0, 1);
  bw.writeBits(0, 1);

  // 5 Prefix Codes: Green(280), Red(256), Blue(256), Alpha(256), Distance(40)
  const gTable = writePrefixCode(bw, gFreqs, 280);
  const rTable = writePrefixCode(bw, rFreqs, 256);
  const bTable = writePrefixCode(bw, bFreqs, 256);
  const aTable = writePrefixCode(bw, aFreqs, 256);
  writePrefixCode(bw, new Uint32Array(40), 40);

  // Encode pixel stream (Green, Red, Blue, Alpha)
  const gCodes = gTable.codes;
  const gLens = gTable.lengths;
  const rCodes = rTable.codes;
  const rLens = rTable.lengths;
  const bCodes = bTable.codes;
  const bLens = bTable.lengths;
  const aCodes = aTable.codes;
  const aLens = aTable.lengths;

  for (let p = 0; p < pixelCount; p++) {
    const g = gArr[p];
    const r = rArr[p];
    const b = bArr[p];
    const a = aArr[p];
    if (gLens[g] > 0) bw.writeBits(gCodes[g], gLens[g]);
    if (rLens[r] > 0) bw.writeBits(rCodes[r], rLens[r]);
    if (bLens[b] > 0) bw.writeBits(bCodes[b], bLens[b]);
    if (aLens[a] > 0) bw.writeBits(aCodes[a], aLens[a]);
  }

  const vp8lPayload = bw.finish();
  const padByte = vp8lPayload.byteLength & 1;
  const riffSize = 4 + 8 + vp8lPayload.byteLength + padByte;
  const out = new Uint8Array(8 + riffSize);
  const view = new DataView(out.buffer);

  // "RIFF" + size + "WEBP"
  out[0] = 0x52;
  out[1] = 0x49;
  out[2] = 0x46;
  out[3] = 0x46;
  view.setUint32(4, riffSize, true);
  out[8] = 0x57;
  out[9] = 0x45;
  out[10] = 0x42;
  out[11] = 0x50;

  // "VP8L" + payloadSize + payload
  out[12] = 0x56;
  out[13] = 0x50;
  out[14] = 0x38;
  out[15] = 0x4c;
  view.setUint32(16, vp8lPayload.byteLength, true);
  out.set(vp8lPayload, 20);

  return out;
}
