/*
 * Deflated — an annotating DEFLATE / zlib / gzip / PNG decoder written from scratch (RFC 1950, 1951, 1952; PNG spec).
 *
 * Besides producing the decompressed bytes, it records *every field it reads* with its exact bit
 * position and a human-readable meaning, and *every output byte's origin* (literal, or copied by
 * an LZ77 back-reference from distance d). Zero dependencies; runs in browsers and Node.
 */
function DeflatedFactory() {
  "use strict";

  class DeflateError extends Error {
    constructor(msg, bit) { super(bit === undefined ? msg : `${msg} (at bit ${bit})`); this.bit = bit; }
  }

  // ── bit reader (DEFLATE packs bits LSB-first)
  class BitReader {
    constructor(bytes, byteOffset = 0) { this.b = bytes; this.pos = byteOffset * 8; }
    bit() {
      const i = this.pos >> 3;
      if (i >= this.b.length) throw new DeflateError("unexpected end of data", this.pos);
      const v = (this.b[i] >> (this.pos & 7)) & 1;
      this.pos++;
      return v;
    }
    bits(n) { let v = 0; for (let i = 0; i < n; i++) v |= this.bit() << i; return v; }
    alignToByte() { this.pos = (this.pos + 7) & ~7; }
  }

  // ── canonical Huffman codes (RFC 1951 §3.2.2)
  function buildHuffman(lengths) {
    const maxLen = Math.max(0, ...lengths);
    const blCount = new Array(maxLen + 1).fill(0);
    for (const l of lengths) if (l) blCount[l]++;
    // Over-subscription check: a valid prefix code uses at most the whole code space.
    let left = 1;
    for (let len = 1; len <= maxLen; len++) { left = left * 2 - blCount[len]; if (left < 0) throw new DeflateError("over-subscribed Huffman code"); }
    const next = new Array(maxLen + 2).fill(0);
    let code = 0;
    for (let bits = 1; bits <= maxLen; bits++) { code = (code + blCount[bits - 1]) << 1; next[bits] = code; }
    const codes = lengths.map((l) => (l ? next[l]++ : -1));
    // Decoding table: key = (len << 16) | code (code read MSB-first)
    const map = new Map();
    lengths.forEach((l, sym) => { if (l) map.set((l << 16) | codes[sym], sym); });
    return { lengths, codes, map, maxLen, incomplete: left > 0 };
  }
  function decodeSym(br, h) {
    let code = 0;
    for (let len = 1; len <= h.maxLen; len++) {
      code = (code << 1) | br.bit(); // Huffman codes are packed MSB-first
      const s = h.map.get((len << 16) | code);
      if (s !== undefined) return { sym: s, len, code };
    }
    throw new DeflateError("invalid Huffman code", br.pos);
  }
  const codeStr = (code, len) => code.toString(2).padStart(len, "0");

  const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
  const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
  const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
  const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
  const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

  let FIXED = null;
  function fixedCodes() {
    if (FIXED) return FIXED;
    const ll = new Array(288);
    for (let i = 0; i < 288; i++) ll[i] = i < 144 ? 8 : i < 256 ? 9 : i < 280 ? 7 : 8;
    FIXED = { lit: buildHuffman(ll), dist: buildHuffman(new Array(30).fill(5)) };
    return FIXED;
  }

  const printable = (c) => (c === 10 ? "\\n" : c === 13 ? "\\r" : c === 9 ? "\\t" : c >= 32 && c < 127 ? String.fromCharCode(c) : "0x" + c.toString(16).padStart(2, "0"));

  /*
   * Inflate a raw DEFLATE stream.
   * Returns { out: Uint8Array, fields: [...], origin: Int32Array, blocks: [...], endBit }.
   * fields: { start, len, kind, label, detail, block } — bit ranges, in stream order.
   * origin[i] = -1 for a literal byte, else the index of the output byte it was copied from.
   * copies: { at, len, dist, field } — one per back-reference.
   */
  function inflateRaw(bytes, byteOffset = 0, opts = {}) {
    const br = new BitReader(bytes, byteOffset);
    const fields = [], blocks = [], copies = [];
    const maxOut = opts.maxOut || 64 * 1024 * 1024;
    let out = new Uint8Array(Math.max(1024, bytes.length * 4)), n = 0;
    let originArr = new Int32Array(out.length);
    const record = opts.record !== false;
    const field = (start, kind, label, detail, extra) => {
      if (!record) return null;
      const f = Object.assign({ start, len: br.pos - start, kind, label, detail, block: blocks.length - 1 }, extra);
      fields.push(f);
      return f;
    };
    const grow = (need) => {
      if (n + need <= out.length) return;
      if (n + need > maxOut) throw new DeflateError("output exceeds limit", br.pos);
      let size = out.length * 2;
      while (size < n + need) size *= 2;
      const o = new Uint8Array(size); o.set(out.subarray(0, n)); out = o;
      const g = new Int32Array(size); g.set(originArr.subarray(0, n)); originArr = g;
    };

    let final = 0;
    do {
      const bStart = br.pos;
      final = br.bit();
      const type = br.bits(2);
      const block = { startBit: bStart, type: ["stored", "fixed", "dynamic", "reserved"][type], final: !!final, outStart: n, literals: 0, copies: 0, copiedBytes: 0 };
      blocks.push(block);
      field(bStart, "header", `block header: ${final ? "BFINAL=1 (last block)" : "BFINAL=0"}, BTYPE=${type} (${block.type})`,
        `Every DEFLATE block starts with 3 bits. BFINAL says whether this is the last block; BTYPE picks stored (0), fixed Huffman codes (1) or dynamic Huffman codes sent in the block (2).`);
      if (type === 3) throw new DeflateError("reserved block type 3", bStart);

      if (type === 0) {
        const s = br.pos;
        br.alignToByte();
        if (br.pos > s) field(s, "pad", `padding to a byte boundary`, `Stored blocks start on a byte boundary, so the remaining ${br.pos - s} bit(s) of this byte are skipped.`);
        const s2 = br.pos;
        const len = br.bits(16), nlen = br.bits(16);
        if ((len ^ 0xffff) !== nlen) throw new DeflateError(`stored block LEN ${len} does not match NLEN ${nlen}`, s2);
        field(s2, "header", `LEN=${len}, NLEN=${nlen}`, `A stored block holds ${len} raw bytes. NLEN is the one's complement of LEN, a cheap integrity check.`);
        grow(len);
        const s3 = br.pos;
        for (let i = 0; i < len; i++) { out[n] = br.bits(8); originArr[n] = -1; n++; }
        if (len) field(s3, "stored", `${len} raw bytes`, `Copied to the output unchanged. Encoders use stored blocks for data that does not compress.`, { outStart: n - len, outLen: len });
        block.literals += len;
      } else {
        let lit, dist;
        if (type === 1) {
          ({ lit, dist } = fixedCodes());
        } else {
          const s = br.pos;
          const hlit = br.bits(5) + 257, hdist = br.bits(5) + 1, hclen = br.bits(4) + 4;
          field(s, "header", `HLIT=${hlit - 257} → ${hlit} literal/length codes, HDIST=${hdist - 1} → ${hdist} distance codes, HCLEN=${hclen - 4} → ${hclen} code-length codes`,
            `A dynamic block sends its own Huffman codes. First come the counts: how many literal/length codes (257–286), distance codes (1–32), and code-length codes (4–19) follow.`);
          const clLens = new Array(19).fill(0);
          const s2 = br.pos;
          for (let i = 0; i < hclen; i++) clLens[CL_ORDER[i]] = br.bits(3);
          field(s2, "codelen", `code-length code lengths (${hclen} × 3 bits)`,
            `The Huffman code lengths are themselves Huffman-coded. These ${hclen} three-bit numbers give the bit length of each code-length symbol, in the odd order 16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15 (most useful first, so trailing zeros can be cut off). Lengths: ${CL_ORDER.slice(0, hclen).map((sym, i) => `${sym}:${clLens[sym]}`).join(" ")}.`);
          const clH = buildHuffman(clLens);
          const lens = [];
          while (lens.length < hlit + hdist) {
            const s3 = br.pos;
            const { sym, len, code } = decodeSym(br, clH);
            const which = () => (lens.length < hlit ? `literal/length symbol ${lens.length}` : `distance symbol ${lens.length - hlit}`);
            if (sym < 16) {
              const w = which();
              lens.push(sym);
              field(s3, "codelen", `length ${sym} for ${w}`, `Code-length symbol ${sym} (code ${codeStr(code, len)}): ${w} gets a ${sym}-bit code${sym === 0 ? ", meaning it is unused" : ""}.`);
            } else if (sym === 16) {
              if (!lens.length) throw new DeflateError("repeat with no previous length", s3);
              const r = 3 + br.bits(2), prev = lens[lens.length - 1];
              for (let i = 0; i < r; i++) lens.push(prev);
              field(s3, "codelen", `repeat previous length ${prev} × ${r}`, `Symbol 16 (code ${codeStr(code, len)}) plus 2 extra bits: copy the previous code length ${r} times (3–6).`);
            } else {
              const r = sym === 17 ? 3 + br.bits(3) : 11 + br.bits(7);
              for (let i = 0; i < r; i++) lens.push(0);
              field(s3, "codelen", `${r} zero lengths`, `Symbol ${sym} (code ${codeStr(code, len)}) plus ${sym === 17 ? 3 : 7} extra bits: the next ${r} symbols are unused (length 0). Runs of unused symbols are common, e.g. bytes that never appear.`);
            }
          }
          if (lens.length > hlit + hdist) throw new DeflateError("code lengths overflow the declared counts", br.pos);
          if (!lens[256]) throw new DeflateError("end-of-block symbol 256 has no code", br.pos);
          lit = buildHuffman(lens.slice(0, hlit));
          dist = buildHuffman(lens.slice(hlit));
        }
        block.lit = lit;
        block.dist = dist;
        for (;;) {
          const s = br.pos;
          const { sym, len: clen, code } = decodeSym(br, lit);
          if (sym < 256) {
            grow(1);
            out[n] = sym; originArr[n] = -1; n++;
            block.literals++;
            field(s, "literal", `literal '${printable(sym)}'`, `Literal byte ${sym} ('${printable(sym)}'), Huffman code ${codeStr(code, clen)} (${clen} bits instead of 8).`, { outStart: n - 1, outLen: 1, sym });
          } else if (sym === 256) {
            field(s, "eob", `end of block`, `Symbol 256 (code ${codeStr(code, clen)}) ends the block.`, { sym });
            break;
          } else {
            const li = sym - 257;
            if (li >= 29) throw new DeflateError(`invalid length symbol ${sym}`, s);
            const length = LEN_BASE[li] + br.bits(LEN_EXTRA[li]);
            const ds = decodeSym(br, dist);
            if (ds.sym >= 30) throw new DeflateError(`invalid distance symbol ${ds.sym}`, s);
            const distance = DIST_BASE[ds.sym] + br.bits(DIST_EXTRA[ds.sym]);
            if (distance > n) throw new DeflateError(`distance ${distance} reaches before the start of the output`, s);
            grow(length);
            const from = n - distance;
            for (let i = 0; i < length; i++) { out[n] = out[n - distance]; originArr[n] = n - distance; n++; }
            block.copies++;
            block.copiedBytes += length;
            const f = field(s, "copy", `copy ${length} bytes from ${distance} back`,
              `Length symbol ${sym} (code ${codeStr(code, clen)})${LEN_EXTRA[li] ? ` + ${LEN_EXTRA[li]} extra bits` : ""} → length ${length}; distance symbol ${ds.sym}${DIST_EXTRA[ds.sym] ? ` + ${DIST_EXTRA[ds.sym]} extra bits` : ""} → distance ${distance}. ${length} bytes in ${br.pos - s} bits.${distance < length ? " The source overlaps the copy itself, which repeats a short pattern: a run-length trick." : ""}`,
              { outStart: n - length, outLen: length, from, distance, length });
            copies.push({ at: n - length, len: length, dist: distance, field: f });
          }
        }
      }
      block.endBit = br.pos;
      block.outEnd = n;
    } while (!final);
    return { out: out.slice(0, n), origin: originArr.slice(0, n), fields, blocks, copies, endBit: br.pos };
  }

  // ── checksums
  const CRC_TABLE = (() => {
    const t = new Uint32Array(256);
    for (let i = 0; i < 256; i++) { let c = i; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[i] = c >>> 0; }
    return t;
  })();
  function crc32(bytes, start = 0, end = bytes.length, crc = 0) {
    crc = ~crc >>> 0;
    for (let i = start; i < end; i++) crc = CRC_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
    return ~crc >>> 0;
  }
  function adler32(bytes) {
    let a = 1, b = 0;
    for (let i = 0; i < bytes.length; i++) { a = (a + bytes[i]) % 65521; b = (b + a) % 65521; }
    return ((b << 16) | a) >>> 0;
  }
  const hex = (v, w = 8) => "0x" + (v >>> 0).toString(16).padStart(w, "0");
  const byteField = (fields, startByte, nBytes, kind, label, detail) => fields.push({ start: startByte * 8, len: nBytes * 8, kind, label, detail, block: -1 });

  // ── containers
  function gunzip(bytes) {
    if (bytes[0] !== 0x1f || bytes[1] !== 0x8b) throw new DeflateError("not a gzip file (magic bytes 1f 8b missing)");
    if (bytes[2] !== 8) throw new DeflateError(`unknown compression method ${bytes[2]}`);
    const pre = [];
    byteField(pre, 0, 2, "container", "gzip magic 1f 8b", "Every gzip file starts with these two bytes.");
    byteField(pre, 2, 1, "container", "CM=8 (deflate)", "Compression method 8 is DEFLATE, the only one ever used.");
    const flg = bytes[3];
    byteField(pre, 3, 1, "container", `FLG=${flg.toString(2).padStart(8, "0")}`, `Flags: ${["FTEXT", "FHCRC", "FEXTRA", "FNAME", "FCOMMENT"].filter((_, i) => flg & (1 << i)).join(", ") || "none"}.`);
    const mtime = bytes[4] | (bytes[5] << 8) | (bytes[6] << 16) | (bytes[7] << 24);
    byteField(pre, 4, 4, "container", `MTIME=${mtime >>> 0}`, mtime ? `Modification time: ${new Date((mtime >>> 0) * 1000).toISOString()}.` : "No timestamp recorded.");
    byteField(pre, 8, 1, "container", `XFL=${bytes[8]}`, "Extra flags: 2 = maximum compression, 4 = fastest.");
    byteField(pre, 9, 1, "container", `OS=${bytes[9]}`, `Operating system: ${{ 0: "FAT", 3: "Unix", 7: "Macintosh", 11: "NTFS", 255: "unknown" }[bytes[9]] || bytes[9]}.`);
    let p = 10;
    if (flg & 4) { const xlen = bytes[p] | (bytes[p + 1] << 8); byteField(pre, p, 2 + xlen, "container", `extra field (${xlen} bytes)`, "Optional extra data."); p += 2 + xlen; }
    const zstr = (kind) => { const s = p; while (bytes[p]) p++; p++; const t = new TextDecoder().decode(bytes.subarray(s, p - 1)); byteField(pre, s, p - s, "container", `${kind}: "${t}"`, `Zero-terminated ${kind}.`); return t; };
    let name = null;
    if (flg & 8) name = zstr("file name");
    if (flg & 16) zstr("comment");
    if (flg & 2) { byteField(pre, p, 2, "container", "header CRC16", "CRC of the header."); p += 2; }
    const r = inflateRaw(bytes, p);
    const end = (r.endBit + 7) >> 3;
    if (r.endBit % 8) r.fields.push({ start: r.endBit, len: end * 8 - r.endBit, kind: "pad", label: "padding", detail: "The DEFLATE stream ends mid-byte; the rest of this byte is unused.", block: -1 });
    if (end + 8 > bytes.length) throw new DeflateError("gzip trailer missing");
    const crc = (bytes[end] | (bytes[end + 1] << 8) | (bytes[end + 2] << 16) | (bytes[end + 3] << 24)) >>> 0;
    const isize = (bytes[end + 4] | (bytes[end + 5] << 8) | (bytes[end + 6] << 16) | (bytes[end + 7] << 24)) >>> 0;
    const actual = crc32(r.out);
    const post = [];
    byteField(post, end, 4, "container", `CRC32=${hex(crc)} ${actual === crc ? "✓" : "✗ mismatch"}`, `CRC-32 of the uncompressed data. Recomputed: ${hex(actual)}.`);
    byteField(post, end + 4, 4, "container", `ISIZE=${isize} ${isize === r.out.length % 2 ** 32 ? "✓" : "✗ mismatch"}`, `Uncompressed size mod 2³². Actual: ${r.out.length}.`);
    if (actual !== crc) throw new DeflateError(`CRC mismatch: stored ${hex(crc)}, computed ${hex(actual)}`);
    if (isize !== r.out.length % 2 ** 32) throw new DeflateError("ISIZE mismatch");
    return Object.assign(r, { format: "gzip", name, fields: pre.concat(r.fields, post), checks: [`CRC-32 ${hex(crc)} matches`, `size ${isize} matches`], consumed: end + 8 });
  }

  function zlibInflate(bytes, extraFields = []) {
    const cmf = bytes[0], flg = bytes[1];
    if ((cmf & 15) !== 8 || ((cmf << 8) | flg) % 31) throw new DeflateError("not a zlib stream");
    if (flg & 32) throw new DeflateError("preset dictionaries are not supported");
    const pre = extraFields.slice();
    byteField(pre, 0, 1, "container", `CMF=${hex(cmf, 2)}: deflate, ${1 << ((cmf >> 4) + 8)}-byte window`, "zlib header: compression method 8 (DEFLATE) and the LZ77 window size.");
    byteField(pre, 1, 1, "container", `FLG=${hex(flg, 2)}: level ${flg >> 6}`, "zlib flags. The two header bytes, read as a 16-bit number, are a multiple of 31: a quick sanity check.");
    const r = inflateRaw(bytes, 2);
    const end = (r.endBit + 7) >> 3;
    if (r.endBit % 8) r.fields.push({ start: r.endBit, len: end * 8 - r.endBit, kind: "pad", label: "padding", detail: "Unused bits of the last byte.", block: -1 });
    const want = ((bytes[end] << 24) | (bytes[end + 1] << 16) | (bytes[end + 2] << 8) | bytes[end + 3]) >>> 0;
    const got = adler32(r.out);
    const post = [];
    byteField(post, end, 4, "container", `Adler-32=${hex(want)} ${want === got ? "✓" : "✗ mismatch"}`, `Adler-32 checksum of the uncompressed data (big-endian). Recomputed: ${hex(got)}.`);
    if (want !== got) throw new DeflateError(`Adler-32 mismatch: stored ${hex(want)}, computed ${hex(got)}`);
    return Object.assign(r, { format: "zlib", fields: pre.concat(r.fields, post), checks: [`Adler-32 ${hex(want)} matches`], consumed: end + 4 });
  }

  // PNG: verify chunk CRCs, concatenate IDAT data (one zlib stream) and inflate it.
  function png(bytes) {
    const sig = [137, 80, 78, 71, 13, 10, 26, 10];
    if (!sig.every((v, i) => bytes[i] === v)) throw new DeflateError("not a PNG file");
    const chunks = [];
    let p = 8, ihdr = null;
    const idat = [];
    while (p + 12 <= bytes.length) {
      const len = ((bytes[p] << 24) | (bytes[p + 1] << 16) | (bytes[p + 2] << 8) | bytes[p + 3]) >>> 0;
      const type = String.fromCharCode(...bytes.subarray(p + 4, p + 8));
      const data = bytes.subarray(p + 8, p + 8 + len);
      const crc = ((bytes[p + 8 + len] << 24) | (bytes[p + 9 + len] << 16) | (bytes[p + 10 + len] << 8) | bytes[p + 11 + len]) >>> 0;
      const ok = crc32(bytes, p + 4, p + 8 + len) === crc;
      if (!ok) throw new DeflateError(`CRC mismatch in ${type} chunk`);
      chunks.push({ type, len, offset: p, ok });
      if (type === "IHDR") {
        const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
        ihdr = { width: dv.getUint32(0), height: dv.getUint32(4), bitDepth: data[8], colorType: data[9], interlace: data[12] };
      }
      if (type === "IDAT") idat.push(data);
      p += 12 + len;
      if (type === "IEND") break;
    }
    const total = idat.reduce((a, d) => a + d.length, 0);
    const z = new Uint8Array(total);
    let q = 0;
    for (const d of idat) { z.set(d, q); q += d.length; }
    const r = zlibInflate(z);
    return Object.assign(r, { format: "png", ihdr, chunks, stream: z, checks: [`${chunks.length} chunk CRCs match`].concat(r.checks) });
  }

  function detect(bytes) {
    if (bytes[0] === 0x1f && bytes[1] === 0x8b) return "gzip";
    if (bytes[0] === 137 && bytes[1] === 80 && bytes[2] === 78 && bytes[3] === 71) return "png";
    if ((bytes[0] & 15) === 8 && ((bytes[0] << 8) | bytes[1]) % 31 === 0) return "zlib";
    return "raw";
  }
  function decode(bytes) {
    const f = detect(bytes);
    if (f === "gzip") return gunzip(bytes);
    if (f === "png") return png(bytes);
    if (f === "zlib") return zlibInflate(bytes);
    const r = inflateRaw(bytes);
    return Object.assign(r, { format: "raw deflate", checks: [], consumed: (r.endBit + 7) >> 3 });
  }

  // Bits each output byte cost: literals cost their code; a copy's bits are shared by its bytes.
  function costPerByte(r) {
    const cost = new Float32Array(r.out.length);
    for (const f of r.fields) if (f.outLen) for (let i = 0; i < f.outLen; i++) cost[f.outStart + i] = f.len / f.outLen;
    return cost;
  }

  return { inflateRaw, gunzip, zlibInflate, png, decode, detect, crc32, adler32, buildHuffman, costPerByte, DeflateError, LEN_BASE, DIST_BASE };
}

if (typeof module !== "undefined" && module.exports) module.exports = DeflatedFactory();
else if (typeof self !== "undefined") self.Deflated = DeflatedFactory();
