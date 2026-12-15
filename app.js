/* Deflated UI: compress or open a file, then explore every field of the stream. */
(() => {
  "use strict";
  const D = window.Deflated;
  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  const MAX_FIELDS = 4000, MAX_OUT = 16000;
  const KINDS = { container: "container", header: "block header", codelen: "code tables", literal: "literal", copy: "back-reference", eob: "end of block", stored: "stored bytes", pad: "padding" };
  const KCOL = { container: "#6b7485", header: "#c08bff", codelen: "#8a6bd1", literal: "#5aa9ff", copy: "#ff9d3d", eob: "#ff6b9a", stored: "#4dd6d6", pad: "#3a404c" };

  const DEFAULT_TEXT = `It was the best of times, it was the worst of times, it was the age of wisdom, it was the age of foolishness, it was the epoch of belief, it was the epoch of incredulity, it was the season of Light, it was the season of Darkness, it was the spring of hope, it was the winter of despair.`;

  let R = null, stream = null, inputBytes = null, mode = "origin", fieldOfOut = null, cost = null, selBlock = 0, hlState = null, srcBlobUrl = null;

  $("legend").innerHTML = Object.entries(KINDS).map(([k, v]) => `<span><i style="background:${KCOL[k]}"></i>${v}</span>`).join("");
  $("text").value = DEFAULT_TEXT;

  // ── input

  async function compressText() {
    const fmt = $("fmt").value;
    const data = new TextEncoder().encode($("text").value);
    const c = new Uint8Array(await new Response(new Blob([data]).stream().pipeThrough(new CompressionStream(fmt))).arrayBuffer());
    load(c, fmt === "gzip" ? "gzip" : fmt === "deflate" ? "zlib" : "raw", `your text, compressed by the browser's own zlib (CompressionStream "${fmt}")`, null);
  }
  $("compress").onclick = compressText;
  $("file").onchange = async (e) => {
    const f = e.target.files[0];
    if (!f) return;
    const b = new Uint8Array(await f.arrayBuffer());
    load(b, D.detect(b), `${esc(f.name)}`, f);
  };
  document.querySelectorAll("[data-sample]").forEach((btn) => {
    btn.onclick = async () => {
      const res = await fetch(btn.dataset.sample);
      const b = new Uint8Array(await res.arrayBuffer());
      load(b, D.detect(b), btn.textContent, new Blob([b], { type: btn.dataset.sample.endsWith(".png") ? "image/png" : "application/gzip" }));
    };
  });
  document.querySelectorAll("#viewmode button").forEach((b) => {
    b.onclick = () => {
      mode = b.dataset.mode;
      document.querySelectorAll("#viewmode button").forEach((x) => x.classList.toggle("on", x === b));
      renderOut();
    };
  });

  function load(bytes, kind, source, blob) {
    inputBytes = bytes;
    try {
      R = kind === "raw" ? Object.assign(D.inflateRaw(bytes), { format: "raw DEFLATE", checks: [] }) : D.decode(bytes);
      if (kind === "raw") R.consumed = (R.endBit + 7) >> 3;
    } catch (err) {
      R = null;
      $("summary").innerHTML = `<span class="err">✖ ${esc(err.message)}</span>`;
      $("bits").innerHTML = $("out").innerHTML = $("blocks").innerHTML = $("codes").innerHTML = $("pngcmp").innerHTML = "";
      return;
    }
    stream = R.format === "png" ? R.stream : bytes;
    fieldOfOut = new Int32Array(R.out.length).fill(-1);
    R.fields.forEach((f, i) => { if (f.outLen) for (let k = 0; k < f.outLen; k++) fieldOfOut[f.outStart + k] = i; });
    cost = D.costPerByte(R);
    selBlock = 0;
    renderSummary(source);
    renderBits();
    renderOut();
    renderBlocks();
    renderCodes();
    renderPng(blob);
    showDetail(null);
  }

  // ── summary

  function renderSummary(source) {
    const totals = {};
    for (const f of R.fields) totals[f.kind] = (totals[f.kind] || 0) + f.len;
    const totalBits = Object.values(totals).reduce((a, b) => a + b, 0);
    const bar = Object.keys(KINDS).filter((k) => totals[k]).map((k) => `<span title="${KINDS[k]}: ${totals[k].toLocaleString()} bits (${((100 * totals[k]) / totalBits).toFixed(1)}%)" style="width:${(100 * totals[k]) / totalBits}%;background:${KCOL[k]}"></span>`).join("");
    const inLen = R.format === "png" ? R.stream.length : inputBytes.length;
    const ratio = R.out.length ? (100 * inLen) / R.out.length : 0;
    const types = R.blocks.map((b) => b.type).reduce((m, t) => ((m[t] = (m[t] || 0) + 1), m), {});
    $("summary").innerHTML =
      `<span>${source}</span>` +
      `<span>format <b>${R.format}</b>${R.ihdr ? ` · ${R.ihdr.width}×${R.ihdr.height}, colour type ${R.ihdr.colorType}` : ""}</span>` +
      `<span><b>${inLen.toLocaleString()}</b> bytes ${R.format === "png" ? "of IDAT data " : ""}→ <b>${R.out.length.toLocaleString()}</b> bytes (${ratio.toFixed(1)}%)</span>` +
      `<span>${R.blocks.length} block${R.blocks.length > 1 ? "s" : ""}: ${Object.entries(types).map(([t, c]) => `${c} ${t}`).join(", ")}</span>` +
      `<span class="bar">${bar}</span>` +
      R.checks.map((c) => `<span class="ok">✓ ${esc(c)}</span>`).join("");
  }

  // ── bit stream

  function bitString(f) {
    if (f.kind === "container" || f.kind === "stored") {
      const s = f.start >> 3, n = Math.min(f.len >> 3, 12);
      const hx = Array.from(stream.subarray(s, s + n), (b) => b.toString(16).padStart(2, "0")).join(" ");
      return hx + (f.len >> 3 > 12 ? ` … (${(f.len >> 3).toLocaleString()} bytes)` : "");
    }
    let s = "";
    const n = Math.min(f.len, 40);
    for (let p = f.start; p < f.start + n; p++) s += (stream[p >> 3] >> (p & 7)) & 1;
    return s + (f.len > 40 ? `… (${f.len} bits)` : "");
  }

  function renderBits() {
    const fs = R.fields;
    const n = Math.min(fs.length, MAX_FIELDS);
    let h = "";
    for (let i = 0; i < n; i++) {
      const f = fs[i];
      h += `<span class="f k-${f.kind}" data-f="${i}">${bitString(f)}</span>`;
      if (f.kind === "eob" || (f.kind === "header" && i + 1 < n && fs[i + 1].kind !== "header")) h += "<br>";
    }
    if (fs.length > n) h += `<div class="more">… ${(fs.length - n).toLocaleString()} more fields not shown</div>`;
    $("bits").innerHTML = h;
  }

  // ── output

  const isText = () => {
    if (R.format === "png") return false;
    const n = Math.min(R.out.length, 4000);
    let bad = 0;
    for (let i = 0; i < n; i++) { const c = R.out[i]; if (c < 9 || (c > 13 && c < 32)) bad++; }
    return bad <= n * 0.02;
  };
  const costColor = (c) => {
    const t = Math.max(0, Math.min(1, c / 9));
    const hue = 140 - 140 * t;
    return `hsla(${hue}, 75%, 50%, ${0.18 + 0.45 * t})`;
  };

  function renderOut() {
    if (!R) return;
    const n = Math.min(R.out.length, MAX_OUT), text = isText();
    const dec = new TextDecoder();
    let h = "";
    for (let i = 0; i < n; i++) {
      const c = R.out[i];
      const cls = R.origin[i] >= 0 ? "cp" : "lit";
      const style = mode === "cost" ? ` style="background:${costColor(cost[i])};color:#e8ebf1"` : "";
      let ch;
      if (!text) ch = c.toString(16).padStart(2, "0");
      else if (c === 10) ch = `<span class="nl">↵</span>\n`;
      else if (c === 60) ch = "&lt;"; else if (c === 38) ch = "&amp;"; else if (c === 62) ch = "&gt;";
      else if (c < 128) ch = String.fromCharCode(c);
      else ch = "·";
      h += `<span class="${mode === "origin" ? cls : ""}${text ? "" : " hex"}" data-o="${i}"${style}>${ch}</span>`;
      if (!text && i % 32 === 31) h += "\n";
    }
    if (R.out.length > n) h += `\n<span class="dim">… ${(R.out.length - n).toLocaleString()} more bytes</span>`;
    $("out").innerHTML = h;
  }

  // ── highlight / details

  function clearHl() {
    if (!hlState) return;
    for (const el of hlState) el.classList.remove("hl", "srcb", "src");
    hlState = null;
  }
  function highlightField(i, scrollBits, scrollOut) {
    clearHl();
    const f = R.fields[i];
    const els = [];
    const fe = $("bits").querySelector(`[data-f="${i}"]`);
    if (fe) { fe.classList.add("hl"); els.push(fe); if (scrollBits) fe.scrollIntoView({ block: "nearest" }); }
    if (f.outLen) {
      let first = null;
      for (let k = 0; k < f.outLen && f.outStart + k < MAX_OUT; k++) {
        const o = $("out").querySelector(`[data-o="${f.outStart + k}"]`);
        if (o) { o.classList.add("hl"); els.push(o); first = first || o; }
      }
      if (f.from !== undefined) {
        for (let k = 0; k < f.length && f.from + k < MAX_OUT; k++) {
          const o = $("out").querySelector(`[data-o="${f.from + k}"]`);
          if (o && !o.classList.contains("hl")) { o.classList.add("srcb"); els.push(o); }
        }
      }
      if (first && scrollOut) first.scrollIntoView({ block: "nearest" });
    }
    hlState = els;
    showDetail(f);
    if (f.block >= 0 && f.block !== selBlock) { selBlock = f.block; renderBlocks(); renderCodes(); }
  }

  function showDetail(f) {
    if (!f) {
      $("detail").innerHTML = `<p class="dim">Hover any field of the stream, or any byte of the output, to see exactly which bits produced it.</p>`;
      return;
    }
    let extra = "";
    if (f.kind === "copy") {
      const take = (a, n) => Array.from(R.out.subarray(a, a + Math.min(n, 60)), (c) => (c >= 32 && c < 127 ? String.fromCharCode(c) : c === 10 ? "↵" : "·")).join("");
      extra = `<p>Copies <b>“${esc(take(f.from, f.length))}”</b> from output position ${f.from.toLocaleString()} to ${f.outStart.toLocaleString()}. Saving: ${f.length * 8 - f.len} bits versus ${f.length} literal bytes.</p>`;
    }
    const pos = f.start % 8 === 0 && f.len % 8 === 0 ? `bytes ${(f.start >> 3).toLocaleString()}–${((f.start + f.len) / 8 - 1).toLocaleString()}` : `bits ${f.start.toLocaleString()}–${(f.start + f.len - 1).toLocaleString()} (byte ${(f.start >> 3).toLocaleString()}, bit ${f.start & 7})`;
    $("detail").innerHTML = `<div class="lab" style="color:${KCOL[f.kind]}">${esc(f.label)}</div><div class="pos">${pos} · ${f.len} bit${f.len === 1 ? "" : "s"}${f.block >= 0 ? ` · block ${f.block + 1}` : ""}</div><div class="bitsview">${esc(bitString(f))}</div><p>${esc(f.detail)}</p>${extra}`;
  }

  $("bits").addEventListener("mouseover", (e) => {
    const el = e.target.closest("[data-f]");
    if (el) highlightField(+el.dataset.f, false, true);
  });
  $("out").addEventListener("mouseover", (e) => {
    const el = e.target.closest("[data-o]");
    if (!el) return;
    const fi = fieldOfOut[+el.dataset.o];
    if (fi >= 0) highlightField(fi, true, false);
  });

  // ── blocks and codes

  function renderBlocks() {
    $("blocks").innerHTML = R.blocks.map((b, i) => {
      const bits = b.endBit - b.startBit;
      return `<div class="blk${i === selBlock ? " on" : ""}" data-b="${i}"><b>${i + 1}. ${b.type}</b>${b.final ? " · final" : ""} — ${(b.outEnd - b.outStart).toLocaleString()} bytes out of ${Math.ceil(bits / 8).toLocaleString()} in
        <div class="stats">${b.literals.toLocaleString()} literals · ${b.copies.toLocaleString()} copies (${b.copiedBytes.toLocaleString()} bytes) · ${((bits) / Math.max(1, b.outEnd - b.outStart)).toFixed(2)} bits/byte</div></div>`;
    }).join("");
    $("blocks").querySelectorAll("[data-b]").forEach((el) => (el.onclick = () => { selBlock = +el.dataset.b; renderBlocks(); renderCodes(); }));
  }

  function symName(s) {
    if (s < 256) return s >= 33 && s < 127 ? `'${String.fromCharCode(s)}'` : s === 32 ? "' '" : s === 10 ? "'\\n'" : `byte ${s}`;
    if (s === 256) return "end";
    const li = s - 257, base = D.LEN_BASE[li];
    const next = li < 28 ? D.LEN_BASE[li + 1] - 1 : 258;
    return `len ${base}${next > base && li < 28 ? "–" + next : ""}`;
  }
  function renderCodes() {
    const b = R.blocks[selBlock];
    $("codeTitle").textContent = `— block ${selBlock + 1}`;
    if (!b || !b.lit) { $("codes").innerHTML = `<div class="note">Stored blocks have no Huffman code.</div>`; return; }
    const used = [];
    b.lit.lengths.forEach((l, s) => { if (l) used.push(s); });
    used.sort((x, y) => b.lit.lengths[x] - b.lit.lengths[y] || x - y);
    const shown = used.slice(0, 120);
    $("codes").innerHTML = `<div class="note">${b.type === "fixed" ? "The fixed code from RFC 1951: 7–9 bits per symbol, decided in advance." : `This block's own literal/length code: ${used.length} symbols in use. Frequent symbols get short codes.`}</div>` +
      shown.map((s) => `<div class="row"><span class="sym">${esc(symName(s))}</span><span class="code">${b.lit.codes[s].toString(2).padStart(b.lit.lengths[s], "0")}</span><span class="len">${b.lit.lengths[s]}</span></div>`).join("") +
      (used.length > shown.length ? `<div class="note">… ${used.length - shown.length} more</div>` : "");
  }

  // ── PNG: unfilter our own output and compare it with the browser's decoder

  function renderPng(blob) {
    const box = $("pngcmp");
    box.innerHTML = "";
    if (srcBlobUrl) { URL.revokeObjectURL(srcBlobUrl); srcBlobUrl = null; }
    if (R.format !== "png" || !blob) return;
    const { width: w, height: h, bitDepth, colorType, interlace } = R.ihdr;
    const bpp = { 2: 3, 6: 4, 0: 1, 4: 2 }[colorType];
    if (bitDepth !== 8 || !bpp || interlace) { box.innerHTML = `<span class="dim">Pixel preview supports 8-bit, non-interlaced grey/RGB/RGBA images.</span>`; return; }
    const px = unfilter(R.out, w, h, bpp);
    const cv = document.createElement("canvas");
    cv.width = w; cv.height = h;
    const ctx = cv.getContext("2d"), img = ctx.createImageData(w, h);
    for (let i = 0; i < w * h; i++) {
      const s = i * bpp, d = i * 4;
      if (bpp >= 3) { img.data[d] = px[s]; img.data[d + 1] = px[s + 1]; img.data[d + 2] = px[s + 2]; img.data[d + 3] = bpp === 4 ? px[s + 3] : 255; }
      else { img.data[d] = img.data[d + 1] = img.data[d + 2] = px[s]; img.data[d + 3] = bpp === 2 ? px[s + 1] : 255; }
    }
    ctx.putImageData(img, 0, 0);
    srcBlobUrl = URL.createObjectURL(blob);
    const im = new Image();
    im.onload = () => {
      const c2 = document.createElement("canvas");
      c2.width = w; c2.height = h;
      const x = c2.getContext("2d");
      x.drawImage(im, 0, 0);
      const ref = x.getImageData(0, 0, w, h).data;
      let diff = 0;
      for (let i = 0; i < ref.length; i++) if (Math.abs(ref[i] - img.data[i]) > 1) diff++;
      $("pngverdict").innerHTML = diff === 0 ? `<span class="ok">✓ pixel-identical</span><br>(${w}×${h})` : `${diff} channel values differ`;
    };
    im.src = srcBlobUrl;
    const f1 = document.createElement("figure"); f1.appendChild(cv); f1.append("decoded by Deflated");
    const f2 = document.createElement("figure"); f2.appendChild(im); f2.append("decoded by your browser");
    const v = document.createElement("figure"); v.id = "pngverdict"; v.textContent = "comparing…";
    box.append(f1, f2, v);
  }
  function unfilter(data, w, h, bpp) {
    const stride = w * bpp, out = new Uint8Array(stride * h);
    for (let y = 0; y < h; y++) {
      const ft = data[y * (stride + 1)], row = y * (stride + 1) + 1, o = y * stride;
      for (let x = 0; x < stride; x++) {
        const raw = data[row + x];
        const a = x >= bpp ? out[o + x - bpp] : 0, b = y ? out[o - stride + x] : 0, c = x >= bpp && y ? out[o - stride + x - bpp] : 0;
        let p;
        if (ft === 0) p = 0; else if (ft === 1) p = a; else if (ft === 2) p = b; else if (ft === 3) p = (a + b) >> 1;
        else { const pa = Math.abs(b - c), pb = Math.abs(a - c), pc = Math.abs(a + b - 2 * c); p = pa <= pb && pa <= pc ? a : pb <= pc ? b : c; }
        out[o + x] = (raw + p) & 255;
      }
    }
    return out;
  }

  window.deflatedApp = { load, compressText, highlightField, get R() { return R; } };
  compressText();
})();
