# ▦ Deflated

**Every bit of a gzip, zlib or PNG file, decoded and explained. A DEFLATE decompressor written from scratch that records what each field of the stream means. Hover any bit to see the Huffman code it belongs to, or any output byte to see the exact bits that produced it. Zero dependencies, runs in the browser.**

### ▶ [Try it live](https://tochpita.github.io/deflated/) · [Run the test suite](https://tochpita.github.io/deflated/tests/)

![Hovering fields of a gzip stream: code tables, literals and back-references, with the bytes each one produced highlighted in the output](docs/demo.gif)

DEFLATE is in almost every file you touch: gzip, PNG, zip, HTTP compression, PDF, `.docx`. Explanations of it usually stop at "LZ77 plus Huffman coding". The interesting details are only visible bit by bit:
- codes packed LSB-first
- Huffman codes packed MSB-first inside them
- code lengths that are themselves Huffman-coded, in the odd order 16, 17, 18, 0, 8, 7…
- back-references that overlap themselves to encode runs

Deflated shows all of it on real files.

## What you can do

- **Type text** and the browser's own zlib (`CompressionStream`) compresses it as gzip, zlib or raw DEFLATE. Deflated then decodes the result field by field.
- **Open your own** `.gz`, `.png`, zlib or raw DEFLATE file.
- **Hover a field** in the compressed stream to see its bits, position, meaning and the output bytes it produced. For a back-reference you also see the text it copied from.
- **Hover an output byte** to find the bits responsible for it.
- **Bits per byte** colours the output by what each byte cost to store, which shows where compression works and where it doesn't.
- **Blocks and Huffman codes**: per-block statistics, plus each block's literal/length code, sorted by code length.
- **PNG**: chunk CRCs are checked, the IDAT stream is inflated, and the scanline filters (None, Sub, Up, Average, Paeth) are undone. The result is drawn next to your browser's own rendering and compared pixel by pixel.

## The decoder (`inflate.js`)

- RFC 1951 DEFLATE: stored, fixed-Huffman and dynamic-Huffman blocks; canonical Huffman construction with an over-subscription check; the length and distance tables; overlapping copies
- RFC 1950 zlib with Adler-32, RFC 1952 gzip (FEXTRA, FNAME, FCOMMENT, FHCRC) with CRC-32 and ISIZE, and PNG chunk parsing with per-chunk CRC
- Every field is recorded as a bit range with a label and explanation. Every output byte records its origin: either a literal, or the earlier byte it was copied from.
- Corrupt input fails with a precise error, such as an invalid code, a distance before the start of the output, a reserved block type, a CRC or Adler mismatch, or truncation.

## Tests

[`tests/`](https://tochpita.github.io/deflated/tests/) runs 25 tests in the browser, or with `node tests/node.js` on Node 18+:
- **Independent fixtures** produced by Python's `zlib`, `gzip` and PIL: zlib levels 0, 1, 6 and 9, forced fixed-Huffman, multi-block streams, random bytes, gzip with a file name, empty gzip, and a PNG.
- **200 random inputs × gzip / zlib / raw**, compressed by the browser's `CompressionStream` and decoded byte-for-byte.
- **Published check values** for CRC-32 and Adler-32, and RFC 1951's own canonical-Huffman example.
- **Invariants**: the recorded fields tile the stream with no gaps or overlaps, every output byte comes from exactly one field, and every back-reference points at an equal, earlier byte.
- **Corruption**: flipped bytes, truncation, a reserved block type and an out-of-range distance must all be rejected.

## Limits

- The views show the first 4,000 fields and 16,000 output bytes. Decoding and checks always cover the whole file.
- Zip archives and preset zlib dictionaries aren't supported. The PNG pixel preview handles 8-bit, non-interlaced images.

## Run it locally

Any static file server works, for example `python -m http.server`. There's no build step and there are no dependencies.

## References

RFC 1950 (zlib), RFC 1951 (DEFLATE), RFC 1952 (gzip), and the PNG specification (W3C, 2003).

MIT licensed.
