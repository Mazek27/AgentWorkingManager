#!/usr/bin/env node
// Generates the PWA icons in public/icons/ (SVG source + PNG exports) without any image dependency:
// the glyph (a checklist on a dark rounded square) is described once as shapes, rendered to SVG and
// rasterised to PNG with signed-distance anti-aliasing, and encoded with node:zlib.
// Run once after changing the glyph: `node packages/web/scripts/gen-icons.mjs`; the outputs are committed.
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';

const OUT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'public', 'icons');

// Glyph in a 512 x 512 box.
const BG = '#0f172a'; // slate-900
const RADIUS = 104;
const ROWS = [160, 256, 352];
/** Shapes: capsules (segment + half-width) and circles, drawn in order over the background. */
const SHAPES = [
  // rows 1-2: emerald check + white bar
  ...ROWS.slice(0, 2).flatMap((y) => [
    { kind: 'capsule', a: [116, y], b: [140, y + 24], r: 13, color: '#34d399' },
    { kind: 'capsule', a: [140, y + 24], b: [184, y - 26], r: 13, color: '#34d399' },
    { kind: 'capsule', a: [224, y], b: [396, y], r: 16, color: '#f8fafc' },
  ]),
  // row 3: open item (grey dot + dimmer bar)
  { kind: 'circle', c: [148, ROWS[2]], r: 16, color: '#64748b' },
  { kind: 'capsule', a: [224, ROWS[2]], b: [340, ROWS[2]], r: 16, color: '#94a3b8' },
];

// ---- SVG ----
function svg({ rounded, scale }) {
  const t = (256 * (1 - scale)).toFixed(2);
  const bg = rounded
    ? `<rect width="512" height="512" rx="${RADIUS}" fill="${BG}"/>`
    : `<rect width="512" height="512" fill="${BG}"/>`;
  const shapes = SHAPES.map((s) =>
    s.kind === 'circle'
      ? `<circle cx="${s.c[0]}" cy="${s.c[1]}" r="${s.r}" fill="${s.color}"/>`
      : `<path d="M${s.a[0]} ${s.a[1]}L${s.b[0]} ${s.b[1]}" stroke="${s.color}" stroke-width="${s.r * 2}" stroke-linecap="round" fill="none"/>`,
  ).join('');
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512">${bg}<g transform="translate(${t} ${t}) scale(${scale})">${shapes}</g></svg>\n`;
}

// ---- raster ----
const hex = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
const clamp01 = (v) => Math.max(0, Math.min(1, v));

function sdRoundedSquare(x, y, r) {
  const qx = Math.abs(x - 256) - (256 - r);
  const qy = Math.abs(y - 256) - (256 - r);
  return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r;
}

function sdShape(s, x, y) {
  if (s.kind === 'circle') return Math.hypot(x - s.c[0], y - s.c[1]) - s.r;
  const [ax, ay] = s.a;
  const [bx, by] = s.b;
  const px = x - ax,
    py = y - ay,
    dx = bx - ax,
    dy = by - ay;
  const h = clamp01((px * dx + py * dy) / (dx * dx + dy * dy));
  return Math.hypot(px - dx * h, py - dy * h) - s.r;
}

function render(size, { rounded, scale }) {
  const k = 512 / size; // glyph units per pixel
  const data = Buffer.alloc(size * size * 4);
  const bg = hex(BG);
  const layers = SHAPES.map((s) => ({ s, rgb: hex(s.color) }));
  for (let py = 0; py < size; py++) {
    for (let px = 0; px < size; px++) {
      const x = (px + 0.5) * k;
      const y = (py + 0.5) * k;
      const bgAlpha = rounded ? clamp01(0.5 - sdRoundedSquare(x, y, RADIUS) / k) : 1;
      let [r, g, b] = bg;
      // content coordinates (scaled about the centre)
      const cx = (x - 256) / scale + 256;
      const cy = (y - 256) / scale + 256;
      for (const { s, rgb } of layers) {
        const a = clamp01(0.5 - (sdShape(s, cx, cy) * scale) / k);
        if (a > 0) {
          r += (rgb[0] - r) * a;
          g += (rgb[1] - g) * a;
          b += (rgb[2] - b) * a;
        }
      }
      const o = (py * size + px) * 4;
      data[o] = Math.round(r);
      data[o + 1] = Math.round(g);
      data[o + 2] = Math.round(b);
      data[o + 3] = Math.round(bgAlpha * 255);
    }
  }
  return png(size, size, data);
}

// ---- PNG encoder (RGBA8, filter 0) ----
const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let i = 0; i < 8; i++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(buf) {
  let c = 0xffffffff;
  for (const byte of buf) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type, body) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(body.length);
  const tb = Buffer.concat([Buffer.from(type, 'ascii'), body]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(tb));
  return Buffer.concat([len, tb, crc]);
}
function png(w, h, rgba) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const raw = Buffer.alloc(h * (w * 4 + 1));
  for (let y = 0; y < h; y++) rgba.copy(raw, y * (w * 4 + 1) + 1, y * w * 4, (y + 1) * w * 4);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

// ---- outputs ----
const ICON = { rounded: true, scale: 1 };
// Maskable: full-bleed background, content inside the 80 % safe circle.
const MASKABLE = { rounded: false, scale: 0.78 };
// iOS rounds the corners itself and shows transparency as black: opaque square.
const APPLE = { rounded: false, scale: 0.9 };

mkdirSync(OUT, { recursive: true });
writeFileSync(path.join(OUT, 'icon.svg'), svg(ICON));
writeFileSync(path.join(OUT, 'icon-192.png'), render(192, ICON));
writeFileSync(path.join(OUT, 'icon-512.png'), render(512, ICON));
writeFileSync(path.join(OUT, 'icon-maskable-512.png'), render(512, MASKABLE));
writeFileSync(path.join(OUT, 'apple-touch-icon.png'), render(180, APPLE));
console.log(`icons written to ${OUT}`);
