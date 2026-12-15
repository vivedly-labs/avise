#!/usr/bin/env node
/**
 * Draws `media/icon.png`, the 128x128 marketplace icon.
 *
 * Written rather than committed as a binary for one reason: a PNG in git is a
 * blob nobody can review. This script is twenty lines of arithmetic that any
 * reader can check, and running it twice gives a byte-identical file, so the
 * committed icon is reproducible from the repository.
 *
 * The marketplace requires a raster icon, so an SVG is not an option here --
 * `media/activity.svg` covers the activity bar, which does take one.
 *
 * No dependencies: `node:zlib` has the deflate PNG needs, and a PNG is four
 * chunks with a CRC each.
 */
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';

const SIZE = 128;
const here = dirname(fileURLToPath(import.meta.url));
const out = join(here, '..', 'media', 'icon.png');

// The palette, matching the dashboard's dark theme.
const BG = [0x11, 0x13, 0x17];
const MARK = [0x6e, 0xa8, 0xfe];
const RADIUS = 28;

/** Signed distance from a point to the segment ab, in pixels. */
function distToSegment(px, py, ax, ay, bx, by) {
  const dx = bx - ax;
  const dy = by - ay;
  const len2 = dx * dx + dy * dy;
  const t = len2 === 0 ? 0 : Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / len2));
  const cx = ax + t * dx;
  const cy = ay + t * dy;
  return Math.hypot(px - cx, py - cy);
}

/** 0 outside, 1 inside, fractional across one pixel of edge: cheap AA. */
function coverage(d, halfWidth) {
  return Math.max(0, Math.min(1, halfWidth + 0.5 - d));
}

function insideRoundedSquare(x, y) {
  const r = RADIUS;
  const cx = Math.min(Math.max(x, r), SIZE - r);
  const cy = Math.min(Math.max(y, r), SIZE - r);
  const d = Math.hypot(x - cx, y - cy);
  return coverage(d, r - 0.5);
}

// The mark: a chevron with a crossbar and a dot, the same shape as
// media/activity.svg and the dashboard's favicon.
const APEX = [64, 26];
const LEFT = [26, 100];
const RIGHT = [102, 100];
const BAR_Y = 71;
const STROKE = 7;

function markCoverage(x, y) {
  let best = Infinity;
  best = Math.min(best, distToSegment(x, y, APEX[0], APEX[1], LEFT[0], LEFT[1]));
  best = Math.min(best, distToSegment(x, y, APEX[0], APEX[1], RIGHT[0], RIGHT[1]));
  best = Math.min(best, distToSegment(x, y, 45, BAR_Y, 83, BAR_Y));
  return coverage(best, STROKE / 2);
}

// --- raster
const raw = Buffer.alloc(SIZE * (SIZE * 4 + 1));
let p = 0;
for (let y = 0; y < SIZE; y += 1) {
  raw[p] = 0; // filter: none
  p += 1;
  for (let x = 0; x < SIZE; x += 1) {
    const px = x + 0.5;
    const py = y + 0.5;
    const square = insideRoundedSquare(px, py);
    const mark = markCoverage(px, py) * square;
    for (let c = 0; c < 3; c += 1) {
      raw[p + c] = Math.round(BG[c] * (1 - mark) + MARK[c] * mark);
    }
    raw[p + 3] = Math.round(255 * square);
    p += 4;
  }
}

// --- chunks
const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (const byte of buf) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}

const ihdr = Buffer.alloc(13);
ihdr.writeUInt32BE(SIZE, 0);
ihdr.writeUInt32BE(SIZE, 4);
ihdr[8] = 8; // bit depth
ihdr[9] = 6; // RGBA
// 10,11,12 stay 0: deflate, adaptive filtering, no interlace.

const png = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  chunk('IHDR', ihdr),
  // level 9 so the output is deterministic and small.
  chunk('IDAT', deflateSync(raw, { level: 9 })),
  chunk('IEND', Buffer.alloc(0)),
]);

mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, png);
process.stdout.write(
  `wrote ${out}\n  ${SIZE}x${SIZE}, ${png.length} bytes, sha256 ${createHash('sha256').update(png).digest('hex').slice(0, 16)}\n`,
);
