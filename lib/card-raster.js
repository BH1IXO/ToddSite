'use strict';
// 分享卡片的光栅化（零依赖）：读 scripts/build-card-font.py 打包的折线字形，
// 用扫描线面积累积做抗锯齿，排版换行后输出灰度 PNG（只用 Node 内置 zlib）。
const fs = require('fs'), zlib = require('zlib');

function loadFont(file) {
  const b = zlib.gunzipSync(fs.readFileSync(file));
  const upem = b.readUInt16LE(0), n = b.readUInt32LE(2), g = new Map();
  let o = 6;
  for (let i = 0; i < n; i++) {
    const cp = b.readUInt32LE(o), adv = b.readUInt16LE(o + 4), nc = b[o + 6]; o += 7;
    const cs = [];
    for (let c = 0; c < nc; c++) {
      const np = b.readUInt16LE(o); o += 2;
      const pts = new Int16Array(np * 2);
      for (let k = 0; k < np * 2; k++) { pts[k] = b.readInt16LE(o); o += 2; }
      cs.push(pts);
    }
    g.set(cp, { adv, cs });
  }
  return { upem, g };
}

// fonts 是按优先级排列的字体数组，第一个含该字符的字体生效；都没有就按半个字号占位
const glyphOf = (fonts, ch) => { const cp = ch.codePointAt(0); for (const f of fonts) { const gl = f.g.get(cp); if (gl) return { f, gl }; } return null; };
const advOf = (fonts, ch, size) => { const r = glyphOf(fonts, ch); return r ? r.gl.adv * size / r.f.upem : size * 0.5; };
const width = (fonts, s, size, track) => { let w = 0; for (const ch of s) w += advOf(fonts, ch, size) + (track || 0); return w; };

const canvas = (w, h, bg) => ({ w, h, px: new Uint8Array(w * h).fill(bg) });
function rect(c, x, y, w, h, v) {
  for (let j = Math.max(0, y); j < Math.min(c.h, y + h); j++) c.px.fill(v, j * c.w + Math.max(0, x), j * c.w + Math.min(c.w, x + w));
}
function box(c, x, y, w, h, t, v) { rect(c, x, y, w, t, v); rect(c, x, y + h - t, w, t, v); rect(c, x, y, t, h, v); rect(c, x + w - t, y, t, h, v); }

// 面积累积（font-rs 思路）：每条边把有符号面积记到所在像素，逐行累加后即为覆盖率
function edge(a, s, h, x0, y0, x1, y1) {
  if (y0 === y1) return;
  let dir = 1;
  if (y0 > y1) { let t = x0; x0 = x1; x1 = t; t = y0; y0 = y1; y1 = t; dir = -1; }
  const k = (x1 - x0) / (y1 - y0);
  let x = y0 < 0 ? x0 - y0 * k : x0;
  const ys = Math.max(0, Math.floor(y0)), ye = Math.min(h, Math.ceil(y1));
  for (let y = ys; y < ye; y++) {
    const dy = Math.min(y + 1, y1) - Math.max(y, y0), xn = x + k * dy, d = dy * dir;
    const xa = Math.min(x, xn), xb = Math.max(x, xn), xi = Math.floor(xa), xc = Math.ceil(xb), r = y * s;
    if (xc <= xi + 1) {
      const xm = 0.5 * (x + xn) - xi;
      a[r + xi] += d - d * xm; a[r + xi + 1] += d * xm;
    } else {
      const q = 1 / (xb - xa), f0 = xa - xi, a0 = 0.5 * q * (1 - f0) * (1 - f0), f1 = xb - xc + 1, am = 0.5 * q * f1 * f1;
      a[r + xi] += d * a0;
      if (xc === xi + 2) a[r + xi + 1] += d * (1 - a0 - am);
      else {
        const a1 = q * (1.5 - f0);
        a[r + xi + 1] += d * (a1 - a0);
        for (let i = xi + 2; i < xc - 1; i++) a[r + i] += d * q;
        a[r + xc - 1] += d * (1 - (a1 + (xc - xi - 3) * q) - am);
      }
      a[r + xc] += d * am;
    }
    x = xn;
  }
}

function drawGlyph(c, r, x, base, size, v) {
  const k = size / r.f.upem; let x0 = 1e9, x1 = -1e9, y0 = 1e9, y1 = -1e9;
  for (const p of r.gl.cs) for (let i = 0; i < p.length; i += 2) { x0 = Math.min(x0, p[i]); x1 = Math.max(x1, p[i]); y0 = Math.min(y0, p[i + 1]); y1 = Math.max(y1, p[i + 1]); }
  if (x0 > x1) return;
  const ox = Math.floor(x + x0 * k) - 1, oy = Math.floor(base - y1 * k) - 1;
  const w = Math.ceil(x + x1 * k) - ox + 2, h = Math.ceil(base - y0 * k) - oy + 2, s = w + 3, a = new Float32Array(s * h);
  for (const p of r.gl.cs) {
    const n = p.length / 2;
    for (let i = 0; i < n; i++) {
      const j = (i + 1) % n;
      edge(a, s, h, x + p[i * 2] * k - ox, base - p[i * 2 + 1] * k - oy, x + p[j * 2] * k - ox, base - p[j * 2 + 1] * k - oy);
    }
  }
  for (let yy = 0; yy < h; yy++) {
    let acc = 0; const cy = oy + yy;
    for (let xx = 0; xx < w; xx++) {
      acc += a[yy * s + xx];
      const cv = Math.min(1, Math.abs(acc)), cx = ox + xx;
      if (cv < 0.004 || cx < 0 || cy < 0 || cx >= c.w || cy >= c.h) continue;
      const i = cy * c.w + cx; c.px[i] = Math.round(c.px[i] * (1 - cv) + v * cv);
    }
  }
}

// 在 (x, 基线) 处写一行字，返回写完后的 x；track 是字间距（像素）
function text(c, fonts, str, x, base, size, v, track) {
  for (const ch of String(str)) {
    const r = glyphOf(fonts, ch);
    if (r) drawGlyph(c, r, x, base, size, v);
    x += advOf(fonts, ch, size) + (track || 0);
  }
  return x;
}

// 排版：英文数字词不拆开，标点不落行首，超出 maxLines 行在末行补省略号
const TOK = /[A-Za-z0-9][A-Za-z0-9.\-_'’%+#:\/]*|[\s\S]/gu;
const NOSTART = '，。、！？；：）》」』”’…—·,.!?;:)]}%';
function wrap(fonts, str, size, maxW, maxLines, track) {
  let toks = String(str || '').replace(/\s+/g, ' ').trim().match(TOK) || [];
  toks = toks.flatMap(t => (t.length > 1 && width(fonts, t, size, track) > maxW ? Array.from(t) : [t]));
  const lines = []; let cur = '', cw = 0, i = 0;
  for (; i < toks.length; i++) {
    const t = toks[i], tw = width(fonts, t, size, track);
    if (t === ' ' && !cur) continue;
    if (cur && cw + tw > maxW && !(t.length === 1 && NOSTART.includes(t))) {
      if (lines.length + 1 >= maxLines) break;
      lines.push(cur.trimEnd());
      cur = t === ' ' ? '' : t; cw = t === ' ' ? 0 : tw; continue;
    }
    cur += t; cw += tw;
  }
  if (i < toks.length) {
    const cs = Array.from(cur.trimEnd());
    while (cs.length && width(fonts, cs.join('') + '…', size, track) > maxW) cs.pop();
    cur = cs.join('') + '…';
  }
  if (cur) lines.push(cur.trimEnd());
  return lines;
}

const CRC = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
function crc32(b) { let c = 0xffffffff; for (let i = 0; i < b.length; i++) c = CRC[(c ^ b[i]) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; }
function chunk(type, data) {
  const t = Buffer.from(type, 'ascii'), out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0); t.copy(out, 4); data.copy(out, 8);
  out.writeUInt32BE(crc32(Buffer.concat([t, data])), 8 + data.length);
  return out;
}
// 8 位灰度 PNG
function png(c) {
  const raw = Buffer.alloc((c.w + 1) * c.h);
  for (let y = 0; y < c.h; y++) Buffer.from(c.px.buffer, c.px.byteOffset + y * c.w, c.w).copy(raw, y * (c.w + 1) + 1);
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(c.w, 0); ihdr.writeUInt32BE(c.h, 4); ihdr[8] = 8;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0))]);
}

module.exports = { loadFont, canvas, rect, box, text, wrap, width, png };
