// Generates extension/icons/icon{16,32,48,128}.png: an indigo rounded square with a
// white speech bubble. No dependencies; run with `npm run icons`.
import { deflateSync } from 'node:zlib';
import { writeFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const outDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'extension', 'icons');
mkdirSync(outDir, { recursive: true });

const crcTable = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(buf) {
  let c = 0xffffffff;
  for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}
function png(size, pixels) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  const raw = Buffer.alloc(size * (size * 4 + 1));
  for (let y = 0; y < size; y++) {
    raw[y * (size * 4 + 1)] = 0;
    pixels.copy(raw, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0)),
  ]);
}

// Signed distance to a rounded box centred at (cx, cy) with half-size (hx, hy) and radius r.
function sdRoundBox(x, y, cx, cy, hx, hy, r) {
  const qx = Math.abs(x - cx) - hx + r, qy = Math.abs(y - cy) - hy + r;
  return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r;
}
function sdTriangle(px, py, a, b, c) {
  // Exact signed distance to a triangle (negative inside).
  const e0 = [b[0] - a[0], b[1] - a[1]], e1 = [c[0] - b[0], c[1] - b[1]], e2 = [a[0] - c[0], a[1] - c[1]];
  const v0 = [px - a[0], py - a[1]], v1 = [px - b[0], py - b[1]], v2 = [px - c[0], py - c[1]];
  const proj = (v, e) => {
    const t = Math.min(Math.max((v[0] * e[0] + v[1] * e[1]) / (e[0] * e[0] + e[1] * e[1]), 0), 1);
    return [v[0] - e[0] * t, v[1] - e[1] * t];
  };
  const pq0 = proj(v0, e0), pq1 = proj(v1, e1), pq2 = proj(v2, e2);
  const s = Math.sign(e0[0] * e2[1] - e0[1] * e2[0]);
  const d0 = [pq0[0] ** 2 + pq0[1] ** 2, s * (v0[0] * e0[1] - v0[1] * e0[0])];
  const d1 = [pq1[0] ** 2 + pq1[1] ** 2, s * (v1[0] * e1[1] - v1[1] * e1[0])];
  const d2 = [pq2[0] ** 2 + pq2[1] ** 2, s * (v2[0] * e2[1] - v2[1] * e2[0])];
  const d = [Math.min(d0[0], d1[0], d2[0]), Math.min(d0[1], d1[1], d2[1])];
  return -Math.sqrt(d[0]) * Math.sign(d[1]);
}

const BG = [79, 70, 229];   // indigo
const FG = [255, 255, 255];
const DOT = [79, 70, 229];

for (const size of [16, 32, 48, 128]) {
  const px = Buffer.alloc(size * size * 4);
  const S = size / 128; // design on a 128 grid
  const ss = 4; // supersampling
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let acc = [0, 0, 0, 0];
      for (let sy = 0; sy < ss; sy++) for (let sx = 0; sx < ss; sx++) {
        const gx = (x + (sx + 0.5) / ss) / S, gy = (y + (sy + 0.5) / ss) / S;
        let col = null, a = 0;
        if (sdRoundBox(gx, gy, 64, 64, 60, 60, 28) <= 0) { col = BG; a = 1; }
        const bubble = Math.min(
          sdRoundBox(gx, gy, 64, 56, 38, 28, 14),
          sdTriangle(gx, gy, [44, 76], [66, 76], [40, 100]),
        );
        if (a && bubble <= 0) col = FG;
        const dots = Math.min(...[46, 64, 82].map((cx) => Math.hypot(gx - cx, gy - 56) - 7));
        if (a && bubble <= 0 && dots <= 0 && size >= 32) col = DOT;
        if (a) { acc[0] += col[0]; acc[1] += col[1]; acc[2] += col[2]; acc[3] += 255; }
      }
      const n = ss * ss, i = (y * size + x) * 4;
      const cov = acc[3] / 255;
      px[i] = cov ? Math.round(acc[0] / cov) : 0;
      px[i + 1] = cov ? Math.round(acc[1] / cov) : 0;
      px[i + 2] = cov ? Math.round(acc[2] / cov) : 0;
      px[i + 3] = Math.round(acc[3] / n);
    }
  }
  writeFileSync(path.join(outDir, `icon${size}.png`), png(size, px));
}
console.log('icons written to', outDir);
