'use strict';
// 每篇文章的分享卡片（1200x630，黑白极简，与站点风格一致）：服务端按文章实时渲染 PNG，
// 没有配图的文章也有。字形来自 lib/card-fonts（scripts/build-card-font.py 打包），不依赖系统字体或图像库。
const fs = require('fs'), path = require('path'), crypto = require('crypto');
const R = require('./card-raster'), S = require('./seo'), P = require('./render_pages');
const DIR = path.join(__dirname, 'card-fonts');
const W = 1200, H = 630, PAD = 88, FG = 17, MUTE = 107;
const TAG = { paper: '论文', news: '资讯', original: '原创' };

let F = null;
function fonts() {
  if (F) return F;
  const f = n => R.loadFont(path.join(DIR, n + '.bin.gz'));
  F = { noto: f('noto'), geist: f('geist'), mono: f('geistmono') };
  return F;
}

const ver = p => crypto.createHash('sha1').update([p.title, p.date, P.tagOf(p)].join('\n')).digest('hex').slice(0, 8);
const cardUrl = p => S.abs('/og/post/' + p.id + '.png?v=' + ver(p));

// 标题自动缩字号：从大到小选第一个既不被截断、又不会让最后一行只剩一个字的；
// 都做不到时，退而求其次——把可选字号里排版最"体面"的那个拿来用（见 score）
function fitTitle(fs_, title) {
  const sizes = [[76, 3], [64, 3], [54, 4], [46, 4], [40, 4], [36, 5]];
  let best = null;
  const score = o => (o.cut ? 1000 : 0) + (o.orphan ? 100 : 0) + o.size / 1000;
  for (const [size, max] of sizes) {
    const lines = R.wrap(fs_, title, size, W - PAD * 2, max, -size * 0.015);
    const t = String(title).trim();
    const lastLine = lines.length ? lines[lines.length - 1] : '';
    // 截断：结尾是省略号，但原标题本身不是以省略号结尾
    const cut = !!lastLine && lastLine.endsWith('…') && !t.endsWith('…');
    // 孤字：最后一行只有一个字（连同标点算一个字），且正文不止一行
    const bare = lastLine.replace(/[，。、！？；：）》」』”’…—·,.!?;:)"']/g, '');
    const orphan = lines.length > 1 && Array.from(bare).length <= 1;
    const o = { size, lines, cut, orphan };
    if (!best || score(o) < score(best)) best = o;
    if (!cut && !orphan) return o;   // 理想情况，立即采用
  }
  return best;
}

function render(p) {
  const f = fonts(), c = R.canvas(W, H, 255);
  // 归一化字体里不存在的等价字符（U+2011 不换行连字符等 -> 普通连字符），避免标题丢字
  const norm = s => String(s == null ? '' : s)
    .replace(/[\u2010\u2011\u2012\u2013\u2014\u2015\uFF0D]/g, '-')
    .replace(/[\u00A0\u2007\u202F\u3000]/g, ' ');
  p = Object.assign({}, p, { title: norm(p.title) });
  R.box(c, 40, 40, W - 80, H - 80, 2, FG);
  // 日期 + 分类（等宽字体，分类用描边小标签，沿用站点“原创=描边”的写法）
  const x = R.text(c, [f.mono], S.isDate(p.date) ? p.date : '', PAD, 120, 28, MUTE, 1);
  const tag = TAG[P.tagOf(p)], tw = R.width([f.noto], tag, 24, 2);
  R.box(c, Math.round(x + 24), 88, Math.round(tw + 28), 44, 2, FG);
  R.text(c, [f.noto], tag, Math.round(x + 38), 120, 24, FG, 2);
  // 标题
  const t = fitTitle([f.geist, f.noto], p.title), lh = Math.round(t.size * 1.32);
  t.lines.forEach((l, i) => R.text(c, [f.geist, f.noto], l, PAD, 230 + t.size * 0.8 + i * lh - 24, t.size, FG, -t.size * 0.015));
  // 底部：站名与网址
  R.rect(c, PAD, 508, W - PAD * 2, 2, 228);
  R.text(c, [f.geist, f.noto], '刘涛 Todd', PAD, 556, 26, FG, 0);
  const url = 'aiucc.cn', uw = R.width([f.mono], url, 26, 1);
  R.text(c, [f.mono], url, W - PAD - uw, 556, 26, MUTE, 1);
  return R.png(c);
}

// 内存里留最近 150 张（含内容哈希，标题或日期一改就换新的）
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
