'use strict';
// 每篇文章的分享卡片（1200x1200 正方形）：深色底 + 2~4 字主词 + 单行网址。
// 微信朋友圈/聊天按中心正方形裁切，所以主词和网址整体垂直居中，左右留白远大于裁切量。
// 字形来源：优先系统里的 Hiragino Sans GB W6（CFF 轮廓，由 lib/sysfont 直接解析），
// 服务器上没这个字体时依次回退 W3、lib/card-fonts 的位图字体；任何一环缺失都不会崩。
const fs = require('fs'), path = require('path'), crypto = require('crypto'), zlib = require('zlib');
const R = require('./card-raster'), S = require('./seo'), P = require('./render_pages'), SYS = require('./sysfont');
const DIR = path.join(__dirname, 'card-fonts');
const W = 1200, H = 1200;
const MAIN_PX = 420;      // 主词字号
const URL_PX = 210;       // 网址字号
const GAP = 110;          // 主词底部到网址顶部
const SAFE_W = 1080;      // 单行最大宽度（两侧至少留 60px）
const SITE = 'aiucc.cn';

// 8 色深色低饱和调色板：同一篇文章按 id 哈希永远取同一种
const PALETTE = [
  ['deepblue', [22, 36, 72]],
  ['bloodred', [138, 26, 34]],
  ['forest', [18, 58, 46]],
  ['purple', [50, 30, 82]],
  ['graphite', [26, 29, 36]],
  ['teal', [16, 52, 60]],
  ['maroon', [86, 34, 52]],
  ['indigo', [34, 30, 68]],
];
const colorOf = p => PALETTE[Number(BigInt('0x' + crypto.createHash('sha1').update(String(p.id || '')).digest('hex')) % 8n)][1];

let F = null;
function sysFont(file, face) {
  try { return SYS.open(file, face); } catch (e) { console.warn('[card] 字体不可用，回退：' + file + '#' + face + ' ' + e.message); return null; }
}
function fonts() {
  if (F) return F;
  const bitmap = n => { try { return R.loadFont(path.join(DIR, n + '.bin.gz')); } catch (e) { return null; } };
  const main = [
    sysFont('/System/Library/Fonts/Hiragino Sans GB.ttc', 3),   // Hiragino Sans GB W6
    sysFont('/System/Library/Fonts/Hiragino Sans GB.ttc', 1),   // Hiragino Sans GB W3
    bitmap('noto'), bitmap('geist'),
  ].filter(Boolean);
  const mono = [
    sysFont('/System/Library/Fonts/SFNSMono.ttf', 0),
    sysFont('/System/Library/Fonts/Menlo.ttc', 0),
  ].filter(Boolean).concat(main);                                // 最后回退主字体，保证一定有字
  F = { main, mono };
  return F;
}

// 主词：优先 shortTitle；没有就把标题里的中文前 4 字拿来兜底（去掉标点/英文/数字）
function shortOf(p) {
  const s = Array.from(String(p.shortTitle || '').replace(/\s+/g, ''));
  if (s.length) return s.slice(0, 4).join('');
  const cjk = (String(p.title || '').match(/[㐀-鿿]/g) || []).slice(0, 4).join('');
  if (cjk) return cjk;
  const latin = Array.from(String(p.title || '').trim()).filter(c => !/[\s\p{P}]/u.test(c)).slice(0, 4).join('');
  return latin || '文章';
}

const glyphIn = (fonts, ch) => { const cp = ch.codePointAt(0); for (const f of fonts) { const g = f.g.get(cp); if (g) return { f, g }; } return null; };

// 量一行字：宽度按 advance，纵向取实际字形墨迹（用于精确控制 110px 间距和垂直居中）
function measure(fonts, str, size) {
  let x = 0, x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
  for (const ch of str) {
    const r = glyphIn(fonts, ch);
    if (!r) { x += size * 0.5; continue; }
    const k = size / r.f.upem;
    for (const c of r.g.cs) {
      for (let i = 0; i < c.length; i += 2) {
        const gx = x + c[i] * k, gy = c[i + 1] * k;
        if (gx < x0) x0 = gx; if (gx > x1) x1 = gx;
        if (gy < y0) y0 = gy; if (gy > y1) y1 = gy;
      }
    }
    x += r.g.adv * k;
  }
  if (x0 > x1) return { w: x, inkW: x, inkTop: 0, inkH: 0 };
  return { w: x, inkW: x1 - x0, inkTop: -y1, inkH: y1 - y0 };
}

// 单行放不下时按字数对半分两行（4 字 -> 2+2，3 字 -> 2+1），字号保持 420
function splitLines(fonts, str) {
  if (measure(fonts, str, MAIN_PX).w <= SAFE_W) return [str];
  const a = Array.from(str), cut = Math.ceil(a.length / 2);
  return [a.slice(0, cut).join(''), a.slice(cut).join('')];
}

// 单行不折行：超宽时才等比缩小（2 字 420 号约 840px，永远放得下）
function fitSize(fonts, str, size, maxW) {
  const w = measure(fonts, str, size).w;
  return w > maxW ? Math.floor(size * maxW / w) : size;
}

const ver = p => crypto.createHash('sha1').update([p.title, p.shortTitle || '', p.date, P.tagOf(p)].join('\n')).digest('hex').slice(0, 8);
const cardUrl = p => S.abs('/og/post/' + p.id + '.png?v=' + ver(p));

// 白色文字画成灰度遮罩（背景 0、文字 255），再映射到 256 级调色板：
// 第 i 项 = 背景色到白色按 i/255 混合。这样保留完整抗锯齿，PNG 仍是每像素 1 字节。
const CRC = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
const crc32 = b => { let c = 0xffffffff; for (let i = 0; i < b.length; i++) c = CRC[(c ^ b[i]) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
function chunk(type, data) {
  const t = Buffer.from(type, 'ascii'), out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0); t.copy(out, 4); data.copy(out, 8);
  out.writeUInt32BE(crc32(Buffer.concat([t, data])), 8 + data.length);
  return out;
}
function pngPalette(bg, mask) {
  const stride = W + 1, raw = Buffer.alloc(stride * H);
  for (let y = 0; y < H; y++) raw.set(mask.subarray(y * W, y * W + W), y * stride + 1); // 每行开头留 1 字节 filter=0
  const plte = Buffer.alloc(256 * 3);
  for (let i = 0; i < 256; i++) for (let k = 0; k < 3; k++) plte[i * 3 + k] = Math.round(bg[k] * (255 - i) / 255 + i);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(W, 0); ihdr.writeUInt32BE(H, 4); ihdr[8] = 8; ihdr[9] = 3; // 8 位索引色
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('PLTE', plte), chunk('IDAT', zlib.deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0))]);
}

function render(p) {
  const f = fonts(), bg = colorOf(p);
  const c = R.canvas(W, H, 0);
  const word = shortOf(p);
  const texts = splitLines(f.main, word), mainSize = MAIN_PX;
  const lines = texts.map(t => measure(f.main, t, mainSize));
  const lineStep = Math.round(mainSize * 1.02);                       // 两行主词的基线间距
  const mainH = (lines.length - 1) * lineStep + Math.max(...lines.map(l => l.inkH));
  const urlSize = fitSize(f.mono, SITE, URL_PX, SAFE_W);
  const u = measure(f.mono, SITE, urlSize);
  // 主词墨迹 + 110px 间距 + 网址墨迹，整体作为一个块垂直居中
  const blockH = mainH + GAP + u.inkH;
  const top = (H - blockH) / 2;
  const firstBase = Math.round(top - lines[0].inkTop);                // inkTop 是相对基线的负数
  lines.forEach((m, i) => R.text(c, f.main, texts[i], Math.round((W - m.w) / 2), firstBase + i * lineStep, mainSize, 255, 0));
  const urlBase = Math.round(top + mainH + GAP - u.inkTop);
  R.text(c, f.mono, SITE, Math.round((W - u.w) / 2), urlBase, urlSize, 255, 0);
  return pngPalette(bg, c.px);
}

// 内存里留最近 150 张（含内容哈希，标题或 shortTitle 一改就换新的）
const cache = new Map();
function png(p) {
  const k = p.id + ':' + ver(p);
  let b = cache.get(k);
  if (b) { cache.delete(k); cache.set(k, b); return b; }
  b = render(p); cache.set(k, b);
  if (cache.size > 150) cache.delete(cache.keys().next().value);
  return b;
}

// /og/post/ID.png：只给已发布文章出图；渲染失败时退回全站默认图，不会出现裂图
function serve(root, id) {
  const p = S.loadPosts(root).find(x => x.id === id);
  if (!p) return { status: 404, body: 'Not found', type: 'text/plain; charset=utf-8', cache: 'no-store' };
  try { return { status: 200, body: png(p), type: 'image/png', cache: 'public, max-age=86400' }; }
  catch (e) {
    console.warn('[card] 渲染失败，退回默认图：' + e.message);
    try { return { status: 200, body: fs.readFileSync(path.join(root, 'public', 'og-image.png')), type: 'image/png', cache: 'no-store' }; }
    catch (e2) { return { status: 500, body: 'error', type: 'text/plain; charset=utf-8', cache: 'no-store' }; }
  }
}

module.exports = { cardUrl, render, serve, ver };
