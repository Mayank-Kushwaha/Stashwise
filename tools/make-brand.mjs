// Builds the sidebar logo and favicons from icons/logo.png (Node built-ins only).
// Crops the white margin around the mark, keeps a white square background, and box-downscales.
// Run: node tools/make-brand.mjs
import { inflateSync, deflateSync } from 'node:zlib';
import { readFileSync, writeFileSync } from 'node:fs';

function decode(buf) {
  let p = 8, w, h, ct, idat = [];
  while (p < buf.length) {
    const len = buf.readUInt32BE(p), type = buf.toString('latin1', p + 4, p + 8), d = buf.subarray(p + 8, p + 8 + len);
    if (type === 'IHDR') {
      w = d.readUInt32BE(0); h = d.readUInt32BE(4); ct = d[9];
      if (d[8] !== 8 || d[12] !== 0 || ![2, 6].includes(ct)) throw new Error('Need 8-bit, non-interlaced RGB/RGBA PNG');
    } else if (type === 'IDAT') idat.push(d);
    p += 12 + len;
  }
  const bpp = ct === 6 ? 4 : 3, stride = w * bpp, raw = inflateSync(Buffer.concat(idat));
  const px = new Uint8Array(w * h * 4), cur = new Uint8Array(stride), prev = new Uint8Array(stride);
  for (let y = 0; y < h; y++) {
    const f = raw[y * (stride + 1)], row = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    for (let i = 0; i < stride; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0, b = prev[i], c = i >= bpp ? prev[i - bpp] : 0;
      const pr = () => { const q = a + b - c, pa = Math.abs(q - a), pb = Math.abs(q - b), pc = Math.abs(q - c); return pa <= pb && pa <= pc ? a : pb <= pc ? b : c; };
      cur[i] = (row[i] + [0, a, b, (a + b) >> 1, pr()][f]) & 255;
    }
    for (let x = 0; x < w; x++) {
      const o = (y * w + x) * 4;
      px[o] = cur[x * bpp]; px[o + 1] = cur[x * bpp + 1]; px[o + 2] = cur[x * bpp + 2]; px[o + 3] = bpp === 4 ? cur[x * bpp + 3] : 255;
    }
    prev.set(cur);
  }
  // Flatten onto white so a transparent source and a white source look the same.
  for (let i = 0; i < px.length; i += 4) {
    const al = px[i + 3] / 255;
    for (let k = 0; k < 3; k++) px[i + k] = Math.round(px[i + k] * al + 255 * (1 - al));
    px[i + 3] = 255;
  }
  return { w, h, px };
}

const T = new Uint32Array(256).map((_, n) => { for (let k = 0; k < 8; k++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1; return n >>> 0; });
const crc = b => { let c = ~0; for (const x of b) c = T[(c ^ x) & 255] ^ (c >>> 8); return ~c >>> 0; };
const chunk = (t, d) => { const b = Buffer.alloc(12 + d.length); b.writeUInt32BE(d.length); b.write(t, 4); d.copy(b, 8); b.writeUInt32BE(crc(b.subarray(4, 8 + d.length)), 8 + d.length); return b; };
function encode(n, px) {
  const raw = Buffer.alloc(n * (n * 3 + 1));
  for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) {
    const o = y * (n * 3 + 1) + 1 + x * 3, s = (y * n + x) * 4;
    raw[o] = px[s]; raw[o + 1] = px[s + 1]; raw[o + 2] = px[s + 2];
  }
  const h = Buffer.alloc(13); h.writeUInt32BE(n, 0); h.writeUInt32BE(n, 4); h[8] = 8; h[9] = 2; // RGB
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', h), chunk('IDAT', deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0))]);
}

const { w, h, px } = decode(readFileSync('icons/logo.png'));

// Bounding box of everything that isn't near-white.
let x0 = w, y0 = h, x1 = -1, y1 = -1;
for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
  const o = (y * w + x) * 4;
  if (Math.min(px[o], px[o + 1], px[o + 2]) < 235) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
}
if (x1 < 0) throw new Error('Logo looks blank');
// Square crop around the mark with a margin, so it doesn't touch the edges at small sizes.
const side = Math.round(Math.max(x1 - x0, y1 - y0) * 1.16), cx = (x0 + x1) / 2, cy = (y0 + y1) / 2;
const sx = cx - side / 2, sy = cy - side / 2;

function resize(n) {
  const out = new Uint8Array(n * n * 4), s = side / n;
  for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) {
    let r = 0, g = 0, b = 0, c = 0;
    for (let yy = Math.floor(sy + y * s); yy < Math.ceil(sy + (y + 1) * s); yy++) for (let xx = Math.floor(sx + x * s); xx < Math.ceil(sx + (x + 1) * s); xx++) {
      const inside = xx >= 0 && yy >= 0 && xx < w && yy < h, o = (yy * w + xx) * 4;
      r += inside ? px[o] : 255; g += inside ? px[o + 1] : 255; b += inside ? px[o + 2] : 255; c++;
    }
    const o = (y * n + x) * 4;
    out[o] = r / c; out[o + 1] = g / c; out[o + 2] = b / c; out[o + 3] = 255;
  }
  return out;
}

const files = { 'icons/brand-64.png': 64, 'icons/favicon-32.png': 32, 'icons/favicon-16.png': 16, 'icons/apple-touch-180.png': 180 };
for (const [f, n] of Object.entries(files)) writeFileSync(f, encode(n, resize(n)));
console.log(`mark ${x0},${y0}-${x1},${y1} -> crop ${side}px`, Object.keys(files).join(', '));
