// Shared test runner for the browser (tests/index.html) and Node (`node tests/node.js`).
async function runDeflatedTests(D, F) {
  const results = [];
  const test = async (name, fn) => {
    try { const d = await fn(); results.push({ name, ok: d === true || d === undefined, detail: d === true || d === undefined ? "" : String(d) }); }
    catch (e) { results.push({ name, ok: false, detail: "threw: " + e.message }); }
  };
  const b64 = (s) => (typeof atob === "function" ? Uint8Array.from(atob(s), (c) => c.charCodeAt(0)) : new Uint8Array(Buffer.from(s, "base64")));
  const enc = (s) => new TextEncoder().encode(s);
  const dec = (b) => new TextDecoder().decode(b);
  const eq = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);
  const hexOf = (b) => Array.from(b, (v) => v.toString(16).padStart(2, "0")).join("");
  const throws = (fn, re) => { try { fn(); return "did not throw"; } catch (e) { return re.test(e.message) || `wrong error: ${e.message}`; } };

  // ── checksums against published values
  await test("CRC-32 check value", () => D.crc32(enc("123456789")) === 0xcbf43926 || D.crc32(enc("123456789")).toString(16));
  await test("Adler-32 of 'Wikipedia'", () => D.adler32(enc("Wikipedia")) === 0x11e60398 || D.adler32(enc("Wikipedia")).toString(16));

  // ── hand-built streams
  await test("stored block, hand-built", () => {
    const r = D.inflateRaw(new Uint8Array([0x01, 0x05, 0x00, 0xfa, 0xff, 104, 101, 108, 108, 111]));
    return dec(r.out) === "hello" && r.blocks[0].type === "stored" || dec(r.out);
  });
  await test("fixed-Huffman 'a' (zlib 78 9c 4b 04 00 00 62 00 62)", () => {
    const r = D.zlibInflate(new Uint8Array([0x78, 0x9c, 0x4b, 0x04, 0x00, 0x00, 0x62, 0x00, 0x62]));
    return (dec(r.out) === "a" && r.blocks[0].type === "fixed") || dec(r.out);
  });
  await test("canonical Huffman codes match RFC 1951's example", () => {
    // RFC 1951 §3.2.2: lengths (3,3,3,3,3,2,4,4) give codes 010 011 100 101 110 00 1110 1111
    const h = D.buildHuffman([3, 3, 3, 3, 3, 2, 4, 4]);
    const got = h.codes.map((c, i) => c.toString(2).padStart(h.lengths[i], "0")).join(" ");
    return got === "010 011 100 101 110 00 1110 1111" || got;
  });
  await test("over-subscribed code is rejected", () => throws(() => D.buildHuffman([1, 1, 1]), /over-subscribed/));

  // ── fixtures made by Python's zlib / gzip / PIL
  await test("gzip with a file name (Python gzip)", () => {
    const r = D.gunzip(b64(F.gzipNamed.data));
    return (dec(r.out) === F.gzipNamed.text && r.name === F.gzipNamed.name) || `name=${r.name}`;
  });
  await test("gzip of empty input", () => D.gunzip(b64(F.gzipEmpty.data)).out.length === 0);
  for (const lvl of [0, 1, 6, 9]) {
    await test(`zlib level ${lvl}${lvl === 0 ? " (stored blocks)" : ""}`, () => {
      const r = D.zlibInflate(b64(F[`zlib${lvl}`].data));
      if (dec(r.out) !== F[`zlib${lvl}`].text) return "wrong output";
      if (lvl === 0 && !r.blocks.every((b) => b.type === "stored")) return "expected stored blocks";
    });
  }
  await test("zlib of random bytes", () => hexOf(D.zlibInflate(b64(F.zlibRandom.data)).out) === F.zlibRandom.hex || "mismatch");
  await test("raw deflate forced to fixed Huffman (Z_FIXED)", () => {
    const r = D.inflateRaw(b64(F.rawFixed.data));
    return (dec(r.out) === F.rawFixed.text && r.blocks.every((b) => b.type === "fixed")) || r.blocks.map((b) => b.type).join();
  });
  await test("several blocks (Z_FULL_FLUSH in the middle)", () => {
    const r = D.inflateRaw(b64(F.rawMulti.data));
    return (dec(r.out) === F.rawMulti.text && r.blocks.length >= 3) || `${r.blocks.length} blocks`;
  });
  await test("PNG: chunk CRCs, IHDR, IDAT inflates to (w·3+1)·h bytes", () => {
    const r = D.png(b64(F.png.data));
    return (r.ihdr.width === F.png.w && r.ihdr.height === F.png.h && r.out.length === F.png.rawLen && r.out.length === (F.png.w * 3 + 1) * F.png.h) || JSON.stringify(r.ihdr) + " " + r.out.length;
  });

  // ── annotation invariants
  await test("fields tile the stream with no gaps or overlaps", () => {
    for (const key of ["gzipNamed", "zlib9", "zlibRandom", "png"]) {
      const r = D.decode(b64(F[key].data));
      const fs = r.fields.slice().sort((a, b) => a.start - b.start);
      let at = 0;
      for (const f of fs) {
        if (f.start !== at) return `${key}: gap or overlap at bit ${at} (next field starts at ${f.start}: ${f.label})`;
        at = f.start + f.len;
      }
      const total = (key === "png" ? 0 : 0) + (r.consumed || 0) * 8;
      if (key !== "png" && at !== total) return `${key}: fields end at bit ${at}, stream is ${total} bits`;
    }
  });
  await test("every output byte is produced by exactly one field", () => {
    const r = D.decode(b64(F.zlib9.data));
    const seen = new Uint8Array(r.out.length);
    for (const f of r.fields) if (f.outLen) for (let i = 0; i < f.outLen; i++) seen[f.outStart + i]++;
    return seen.every((v) => v === 1) || "some byte produced 0 or 2+ times";
  });
  await test("back-reference origins point at equal, earlier bytes", () => {
    const r = D.decode(b64(F.zlib9.data));
    for (let i = 0; i < r.out.length; i++) if (r.origin[i] >= 0 && (r.origin[i] >= i || r.out[r.origin[i]] !== r.out[i])) return `byte ${i}`;
    return r.copies.length > 0 || "no copies found";
  });
  await test("overlapping copy (run-length) decodes correctly", () => {
    const r = D.zlibInflate(new Uint8Array(zlibOf("a".repeat(300))));
    return (dec(r.out) === "a".repeat(300) && r.copies.some((c) => c.dist === 1 && c.len > 1)) || "no distance-1 copy";
  });

  // ── corruption is detected
  await test("flipped data byte → CRC mismatch or decode error", () => {
    const g = b64(F.gzipNamed.data).slice();
    g[g.length - 12] ^= 0x40;
    return throws(() => D.gunzip(g), /mismatch|invalid|distance|end of data|reserved|over-subscribed|overflow/);
  });
  await test("truncated stream is rejected", () => throws(() => D.zlibInflate(b64(F.zlib9.data).slice(0, 20)), /end of data|trailer|mismatch/));
  await test("reserved block type 3 is rejected", () => throws(() => D.inflateRaw(new Uint8Array([0x07, 0, 0])), /reserved/));
  await test("distance before start of output is rejected", () => {
    // fixed block: length symbol 257 (code 0000001), distance code 0 (00000) with no prior output
    return throws(() => D.inflateRaw(new Uint8Array([0x03, 0x02, 0x00, 0x00])), /before the start/);
  });

  // ── against the platform's own decompressor, many random inputs
  if (typeof CompressionStream === "function") {
    const pipe = async (data, Stream, fmt) => new Uint8Array(await new Response(new Blob([data]).stream().pipeThrough(new Stream(fmt))).arrayBuffer());
    await test("200 random inputs × 3 formats agree with CompressionStream", async () => {
      let seed = 1;
      const rnd = () => ((seed = (seed * 1103515245 + 12345) >>> 0) / 4294967296);
      const words = ["the ", "deflate ", "huffman ", "tree ", "lz77 ", "window ", "a", "b", "\n", "0123456789 "];
      for (let k = 0; k < 200; k++) {
        const len = Math.floor(rnd() ** 3 * 60000);
        const mode = k % 4;
        const data = new Uint8Array(len);
        if (mode === 0) for (let i = 0; i < len; i++) data[i] = Math.floor(rnd() * 256);
        else if (mode === 1) for (let i = 0; i < len; i++) data[i] = 97 + Math.floor(rnd() * 3);
        else { const s = []; while (s.join("").length < len) s.push(words[Math.floor(rnd() * words.length)]); data.set(enc(s.join("")).subarray(0, len)); }
        const fmt = ["gzip", "deflate", "deflate-raw"][k % 3];
        const c = await pipe(data, CompressionStream, fmt);
        const r = fmt === "gzip" ? D.gunzip(c) : fmt === "deflate" ? D.zlibInflate(c) : D.inflateRaw(c, 0, { record: false });
        if (!eq(r.out, data)) return `input ${k} (${fmt}, ${len} bytes) decoded wrongly`;
      }
    });
  }

  return results;

  // Tiny zlib encoder for tests: a single fixed-Huffman block, run-length only (distance 1).
  function zlibOf(s) {
    const bits = [];
    const put = (v, n) => { for (let i = 0; i < n; i++) bits.push((v >> i) & 1); };
    const putRev = (code, n) => { for (let i = n - 1; i >= 0; i--) bits.push((code >> i) & 1); };
    const lit = (c) => (c < 144 ? putRev(0x30 + c, 8) : putRev(0x190 + c - 144, 9));
    put(1, 1); put(1, 2);
    const bytes = enc(s);
    lit(bytes[0]);
    let left = bytes.length - 1;
    while (left >= 3) {
      const L = Math.min(258, left);
      if (L === 258) { putRev(0xc5, 8); } // symbol 285 → length 258 (fixed code 11000101)
      else {
        let li = 0; while (li < 28 && D.LEN_BASE[li + 1] <= L) li++;
        const sym = 257 + li, extra = [0,0,0,0,0,0,0,0,1,1,1,1,2,2,2,2,3,3,3,3,4,4,4,4,5,5,5,5,0][li];
        const realL = D.LEN_BASE[li] + Math.min((1 << extra) - 1, L - D.LEN_BASE[li]);
        sym < 280 ? putRev(sym - 256, 7) : putRev(0xc0 + sym - 280, 8);
        put(realL - D.LEN_BASE[li], extra);
        left -= realL; putRev(0, 5); continue;
      }
      putRev(0, 5);
      left -= L;
    }
    while (left-- > 0) lit(bytes[0]);
    putRev(0, 7);
    const out = [0x78, 0x01];
    for (let i = 0; i < bits.length; i += 8) { let b = 0; for (let j = 0; j < 8 && i + j < bits.length; j++) b |= bits[i + j] << j; out.push(b); }
    const a = D.adler32(bytes);
    out.push(a >>> 24, (a >>> 16) & 255, (a >>> 8) & 255, a & 255);
    return out;
  }
}

if (typeof module !== "undefined" && module.exports) module.exports = runDeflatedTests;
