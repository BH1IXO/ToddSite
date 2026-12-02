'use strict';
// 课程讲次页：数据在 data/course-<课程id>.json，每门课一个文件。两种数据格式在读入时统一成同一种结构，页面逻辑只有一套：
//   - HTML 格式（vibe-coding）：lessons[].sections[{level, title, html}]，可带 refs（参考文献）
//   - 纯文本格式（web3-pm）：lessons[].secs[{lv, t, x}]，lv1 章标题、lv2 小节标题、标题为空的是正文；正文按换行分段，
//     [FIG:10_1] 是插图标记，对应 public/<插图目录>/10_1.png
// 每讲只下发开头三成正文（按字数算，切在段落或句末）；后面的正文、后面的节标题、参考文献、后面的插图一律不下发，
// 只有作者在后台同意过这一讲阅读申请的读者（lib/course-access.js，按讲授权）才拿到全文。正文文字原样输出，不做任何改写。
const fs = require('fs'), path = require('path');
const { esc, clip, abs, SITE_NAME } = require('./seo');

const ID_RE = /^[a-z0-9][a-z0-9-]{0,47}$/;
const OPEN_RATIO = 0.3;
// 插图目录：默认 public/<课程id>-img/，个别课程目录名不同在这里登记
const FIG_DIRS = { 'web3-pm': 'web3-img' };
const figDir = id => FIG_DIRS[id] || id + '-img';
// 讲次页标题下的提示（独立于正文显示，不改正文）
const NOTICES = {
  'web3-pm': { 8: '时效提示：本讲内容成稿于 2022 年 11 月，此后相关监管政策可能已有调整，落地前请核实最新政策。' },
};

const pad2 = n => { n = parseInt(n, 10) || 0; return (n < 10 ? '0' : '') + n; };
const num = n => String(parseInt(n, 10) || 0).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
const decode = s => String(s || '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&');
const plain = h => decode(String(h || '').replace(/<[^>]+>/g, ' '));
const FIG_RE = /\[FIG:([0-9]{1,3}_[0-9]{1,3})\]/g;
const count = s => String(s || '').replace(FIG_RE, '').replace(/\s+/g, '').length;

// ---- 把一段 HTML 拆成顶层块（<p>、<div class='tw'><table>…、<pre>、<ul> 等），块之间的游离文字也单独成块，不丢内容 ----
const VOID = new Set(['br', 'img', 'hr', 'wbr', 'input', 'meta', 'link', 'source']);
function splitBlocks(html) {
  html = String(html || '');
  const out = [], re = /<(\/?)([a-zA-Z][a-zA-Z0-9]*)\b[^>]*>/g;
  let depth = 0, start = 0, last = 0, m;
  const loose = (a, b) => { const s = html.slice(a, b); if (s.trim()) out.push(s); };
  while ((m = re.exec(html))) {
    const tag = m[2].toLowerCase(), closing = m[1] === '/', selfClose = /\/>$/.test(m[0]) || VOID.has(tag);
    if (closing) {
      if (depth > 0 && --depth === 0) { out.push(html.slice(start, re.lastIndex)); last = re.lastIndex; }
    } else if (!selfClose) {
      if (depth === 0) { loose(last, m.index); start = m.index; }
      depth++;
    } else if (depth === 0) { loose(last, m.index); out.push(m[0]); last = re.lastIndex; }
  }
  if (depth > 0) out.push(html.slice(start)); // 不闭合的残段原样保留
  else loose(last, html.length);
  return out;
}

// ---- 两种数据格式统一成：secs[{level: 2|3, title, blocks[{t:'h', html} | {t:'x', text}]}] ----
function fromHtml(l) {
  return l.sections.map(s => ({ level: s.level === 3 ? 3 : 2, title: String(s.title || ''), blocks: splitBlocks(s.html).map(h => ({ t: 'h', html: h, n: count(plain(h)) })) }));
}
function fromText(l) {
  const out = [];
  l.secs.forEach(s => {
    const t = String((s && s.t) || '').trim(), x = String((s && s.x) || '');
    if (t || !out.length) out.push({ level: s && s.lv === 1 ? 2 : 3, title: t, blocks: [] });
    x.split('\n').filter(p => p.trim()).forEach(p => out[out.length - 1].blocks.push({ t: 'x', text: p, n: count(p) }));
  });
  return out;
}

// 纯文本段落切在句末：取不超过 room 字的最长前缀
function partial(text, room) {
  if (room < 20) return null;
  const re = /[。！？!?；;][”’」』）)]*/g;
  let m, best = 0;
  while ((m = re.exec(text))) { const k = m.index + m[0].length; if (count(text.slice(0, k)) <= room) best = k; else break; }
  return best ? { t: 'x', text: text.slice(0, best), n: count(text.slice(0, best)) } : null;
}
// 开头三成：按块顺序累加字数，不超过总字数的 30%
function cut(secs, total) {
  const target = Math.floor(total * OPEN_RATIO), open = [];
  let used = 0;
  for (let i = 0; i < secs.length; i++) {
    const s = secs[i], blocks = [];
    let stop = false;
    for (const b of s.blocks) {
      if (used + b.n <= target) { blocks.push(b); used += b.n; continue; }
      const part = b.t === 'x' ? partial(b.text, target - used) : null;
      if (part) { blocks.push(part); used += part.n; }
      stop = true; break;
    }
    open.push({ i, level: s.level, title: s.title, blocks });
    if (stop) break;
  }
  while (open.length && !open[open.length - 1].blocks.length) open.pop(); // 结尾只剩标题、没有正文的节不放
  return { open, openChars: used };
}

const figsOf = blocks => {
  const out = [];
  blocks.forEach(b => { if (b.t === 'x') { let m; FIG_RE.lastIndex = 0; while ((m = FIG_RE.exec(b.text))) out.push(m[1]); } });
  return out;
};

// ---- 课程数据：按文件 mtime 缓存，改了文件不用重启 ----
const cache = new Map();
function load(root, id) {
  if (!ID_RE.test(String(id || ''))) return null;
  const f = path.join(root, 'data', 'course-' + id + '.json');
  let st; try { st = fs.statSync(f); } catch (e) { return null; }
  const c = cache.get(f);
  if (c && c.mtime === st.mtimeMs) return c.data;
  const raw = JSON.parse(fs.readFileSync(f, 'utf-8'));
  const meta = raw.course && typeof raw.course === 'object' ? raw.course : {};
  const course = { id, title: meta.title || raw.title || id, subtitle: meta.subtitle || raw.subtitle || '', source: meta.source || raw.source || '' };
  const figs = new Map(); // 图号 → {no, open}
  const lessons = (Array.isArray(raw.lessons) ? raw.lessons : [])
    .filter(l => l && parseInt(l.no, 10) > 0 && (Array.isArray(l.sections) || Array.isArray(l.secs)))
    .map(l => {
      const secs = Array.isArray(l.sections) ? fromHtml(l) : fromText(l);
      const total = secs.reduce((a, s) => a + s.blocks.reduce((b, x) => b + x.n, 0), 0);
      const { open, openChars } = cut(secs, total);
      const no = parseInt(l.no, 10), openFigs = new Set(figsOf(open.flatMap(s => s.blocks)));
      figsOf(secs.flatMap(s => s.blocks)).forEach(n => figs.set(n, { no, open: openFigs.has(n) }));
      return { no, title: String(l.title || ''), chars: parseInt(l.chars, 10) || total, total, openChars, secs, open, refs: l.refs || '' };
    })
    .sort((a, b) => a.no - b.no);
  const data = { course, lessons, figs, mtime: st.mtime };
  cache.set(f, { mtime: st.mtimeMs, data });
  return data;
}
const lesson = (data, no) => (data ? data.lessons.find(l => String(l.no) === String(no)) || null : null);
function courseIds(root) {
  try { return fs.readdirSync(path.join(root, 'data')).filter(f => /^course-[a-z0-9][a-z0-9-]*\.json$/.test(f)).map(f => f.slice(7, -5)).filter(id => ID_RE.test(id)); } catch (e) { return []; }
}

// 封面：public/course-img/<课程id>/cover/01.jpg（或 01-01.jpg）。
// vibe-coding 的封面早于多门课，放在 public/course-img/cover/，地址已对外分享过，保留原位置。
const LEGACY_COVER = { 'vibe-coding': 'course-img/cover' };
// 竖版封面（如 web3-pm 用的是书的封面）：放进 16:9 的框里完整显示、两侧留白，不裁切。其余课程的横版封面照旧撑满。
const CONTAIN_COVER = new Set(['web3-pm']);
const coverCls = (base, id) => base + (CONTAIN_COVER.has(id) ? ' contain' : '');
const coverCache = new Map();
function cover(root, id, no) {
  const k = root + '|' + id + '|' + no;
  if (coverCache.has(k)) return coverCache.get(k);
  let u = '';
  for (const d of ['course-img/' + id + '/cover', LEGACY_COVER[id]].filter(Boolean)) {
    const name = [pad2(no) + '.jpg', pad2(no) + '-01.jpg'].find(f => fs.existsSync(path.join(root, 'public', d, f)));
    if (name) { u = '/' + d + '/' + name; break; }
  }
  coverCache.set(k, u);
  return u;
}

// 插图：读 PNG 头拿宽高，避免图片加载时页面跳动
const figCache = new Map();
function figure(root, id, name) {
  const k = root + '|' + id + '|' + name;
  if (!figCache.has(k)) {
    const rel = '/' + figDir(id) + '/' + name + '.png';
    let v = null;
    try {
      const fd = fs.openSync(path.join(root, 'public', rel), 'r'), b = Buffer.alloc(24);
      fs.readSync(fd, b, 0, 24, 0); fs.closeSync(fd);
      const png = b.readUInt32BE(12) === 0x49484452; // IHDR
      v = { src: rel, w: png ? b.readUInt32BE(16) : 0, h: png ? b.readUInt32BE(20) : 0 };
    } catch (e) { console.warn('[course] 缺插图 ' + rel); }
    figCache.set(k, v);
  }
  const f = figCache.get(k);
  if (!f) return '';
  return `<figure class='fig'><img src='${f.src}' alt='图 ${name.replace('_', '-')}'${f.w ? ` width='${f.w}' height='${f.h}'` : ''} loading='lazy' decoding='async'></figure>`;
}

// 插图访问控制用：/<插图目录>/<图号>.png 属于哪门课、在不在开头三成里
function figInfo(root, dir, name) {
  for (const id of courseIds(root)) {
    if (figDir(id) !== dir) continue;
    let data = null; try { data = load(root, id); } catch (e) {}
    const f = data && data.figs.get(name);
    if (f) return { course: id, no: f.no, open: f.open };
  }
  return null;
}

const lessonUrl = (id, no) => '/courses/' + id + '/' + parseInt(no, 10);
const charsLine = l => `全文 ${num(l.chars)} 字 · 开头三成可读`;

// 课程清单页卡片用：每讲的链接、封面、字数
function cardMeta(root, id) {
  const data = load(root, id);
  if (!data) return null;
  const m = {};
  data.lessons.forEach(l => { m[l.no] = { href: lessonUrl(id, l.no), cover: cover(root, id, l.no), coverCls: coverCls('cover', id), chars: charsLine(l) }; });
  return m;
}

// ---- 讲次页正文 ----
function textHtml(root, id, text) {
  return text.split(/\[FIG:([0-9]{1,3}_[0-9]{1,3})\]/).map((p, i) => (i % 2 ? figure(root, id, p) : (p.trim() ? `<p>${esc(p)}</p>` : ''))).join('');
}
const blockHtml = (root, id, b) => (b.t === 'h' ? b.html : textHtml(root, id, b.text));

// 参考文献：markdown 列表（"## 标题" + "- 条目"），按纯文本转义输出
function refsHtml(md) {
  const items = String(md || '').split('\n').map(s => s.trim()).filter(s => s && !/^#/.test(s));
  if (!items.length) return '';
  return `<ol class='refs'>` + items.map(s => `<li>${esc(s.replace(/^[-*]\s+/, ''))}</li>`).join('') + `</ol>`;
}

// 开头三成之后：一行小字提示 + 申请按钮（点一下即提交本讲的阅读申请，作者在后台同意后可读本讲全文）+ 联系方式（site.json 的 contact，没填就不显示）
// g = { user: {phone, ...} | null, status: null | 'pending' | 'rejected' }
function gateHtml(l, contact, g, courseId) {
  const c = contact || {}, rows = [], st = (g && g.status) || null, user = g && g.user;
  if (String(c.email || '').trim()) rows.push(['邮箱', `<a href='mailto:${esc(String(c.email).trim())}'>${esc(String(c.email).trim())}</a>`]);
  if (String(c.wechat || '').trim()) rows.push(['微信', esc(String(c.wechat).trim())]);
  const how = rows.length ? `<ul class='gate-c'>` + rows.map(r => `<li><span class='k'>${r[0]}</span><span class='v'>${r[1]}</span></li>`).join('') + `</ul>` : '';
  const here = lessonUrl(courseId, l.no);
  let act;
  if (!user) act = `<a class='gate-btn' href='/login?next=${encodeURIComponent(here + '#more')}'>申请</a><span class='gate-s'>先登录，再点申请提交本讲的阅读申请</span>`;
  else if (st === 'pending') act = `<button type='button' class='gate-btn' disabled>已申请</button><span class='gate-s'>已提交申请，作者同意后刷新本页即可读全文</span>`;
  else act = `<button type='button' class='gate-btn' id='gate-apply' data-course='${esc(courseId)}' data-lesson='${l.no}'>申请</button>` +
    `<span class='gate-s' id='gate-s' role='status'>${st === 'rejected' ? '上次申请没有通过，可以再申请一次' : '点一下即提交本讲的阅读申请，作者同意后可读全文'}</span>`;
  return `<section class='gate' id='more' aria-label='阅读全文'>` +
    `<p class='gate-k'>以上是本讲开头的三成 · 后面还有约 ${num(Math.max(0, Math.round(l.chars * (1 - l.openChars / (l.total || 1)))))} 字</p>` +
    `<p class='gate-t'>想读全文，可以请作者喝杯咖啡</p><div class='gate-a'>${act}</div>` +
    (user ? `<p class='gate-u'>已登录 ${esc(user.phone)} · <a href='#' id='gate-out'>退出</a></p>` : '') + `${how}</section>`;
}

// opt.reader 为真时下发全文；否则只下发开头三成，结尾放阅读申请的框（opt.gate 是当前读者的登录和申请状态）
function renderLesson(root, data, l, opt) {
  opt = opt || {};
  const c = data.course, total = data.lessons.length, full = !!opt.reader;
  const view = full ? l.secs.map((s, i) => ({ i, level: s.level, title: s.title, blocks: s.blocks })) : l.open;
  const sid = i => 's' + (i + 1);
  const hasRefs = full && l.refs && refsHtml(l.refs);

  const toc = view.filter(s => s.title).map(s => `<li class='lv${s.level}'><a href='#${sid(s.i)}'>${esc(s.title)}</a></li>`).join('') +
    (hasRefs ? `<li class='lv2'><a href='#refs'>参考文献</a></li>` : '') +
    (full ? '' : `<li class='lk-k'><a href='#more'>想读全文 →</a></li>`);

  let body = view.map(s => {
    const h = s.level === 3 ? 'h3' : 'h2';
    return `<section class='sec lv${s.level}' id='${sid(s.i)}'>${s.title ? `<${h}>${esc(s.title)}</${h}>` : ''}${s.blocks.map(b => blockHtml(root, c.id, b)).join('')}</section>`;
  }).join('');
  if (hasRefs) body += `<section class='sec lv2' id='refs'><h2>参考文献</h2>${refsHtml(l.refs)}</section>`;
  if (!full) body += gateHtml(l, opt.contact, opt.gate, c.id);

  const prev = lesson(data, l.no - 1), next = lesson(data, l.no + 1);
  const pager = `<nav class='pager' aria-label='上一讲和下一讲'>` +
    (prev ? `<a class='pv' href='${lessonUrl(c.id, prev.no)}'><small>← 上一讲 · 第 ${prev.no} 讲</small><span>${esc(prev.title)}</span></a>` : `<a class='pv' href='/courses#c-${esc(c.id)}'><small>← 返回</small><span>课程目录</span></a>`) +
    (next ? `<a class='nx' href='${lessonUrl(c.id, next.no)}'><small>下一讲 · 第 ${next.no} 讲 →</small><span>${esc(next.title)}</span></a>` : `<a class='nx' href='/courses#c-${esc(c.id)}'><small>返回 →</small><span>课程目录</span></a>`) +
    `</nav>`;

  const cv = cover(root, c.id, l.no), mins = Math.max(1, Math.round(l.chars / 450));
  const notice = (NOTICES[c.id] || {})[l.no];
  const nToc = view.filter(s => s.title).length;
  return `<p class='crumb'><a href='/courses'>课程</a><span>/</span><a href='/courses#c-${esc(c.id)}'>${esc(c.title)}</a><span>/</span>第 ${l.no} 讲</p>` +
    `<div class='lgrid'>` +
    `<nav class='toc' id='toc' aria-label='本讲目录'><button type='button' class='toc-tg' id='toc-tg' aria-expanded='false'>本讲目录 · ${nToc} 节</button>` +
    `<p class='toc-k'>本讲目录</p><ol>${toc}</ol></nav>` +
    `<article class='lesson'>` +
    `<header class='lhead'><p class='kicker'>Lesson ${pad2(l.no)} / ${pad2(total)}</p><h1>${esc(l.title)}</h1>` +
    (notice ? `<p class='notice' role='note'>${esc(notice)}</p>` : '') +
    `<p class='lmeta'><span>${charsLine(l)}</span><span>约 ${mins} 分钟读完</span>${full ? `<span class='ok'>已开通全文</span>` : ''}</p>` +
    (c.source ? `<p class='lsrc'>${esc(c.source)}</p>` : '') +
    (cv ? `<img class='${coverCls('lcover', c.id)}' src='${esc(cv)}' alt='第 ${l.no} 讲 ${esc(l.title)} 封面' width='720' height='405'>` : '') +
    `</header><div class='lbody'>${body}</div>${pager}</article></div>`;
}

// 页面 meta：description 只取开头三成的文字
function meta(root, data, l) {
  const c = data.course, url = lessonUrl(c.id, l.no);
  const openText = l.open.flatMap(s => s.blocks).map(b => (b.t === 'h' ? plain(b.html) : b.text.replace(FIG_RE, ''))).join(' ');
  const desc = clip(`《${c.title}》第 ${l.no} 讲：${l.title}。${openText}`, 160);
  const cv = cover(root, c.id, l.no), img = cv ? abs(cv) : '';
  const ld = {
    '@context': 'https://schema.org', '@type': 'Article', headline: `第 ${l.no} 讲 ${l.title}`, inLanguage: 'zh-CN',
    url: abs(url), mainEntityOfPage: abs(url), description: desc, wordCount: l.chars || undefined,
    author: { '@type': 'Person', name: '刘涛', url: abs('/') },
    isPartOf: { '@type': 'Course', name: c.title, description: c.subtitle || c.title, url: abs('/courses#c-' + c.id), provider: { '@type': 'Person', name: '刘涛', url: abs('/') } },
  };
  if (img) ld.image = [img];
  const crumbs = { '@context': 'https://schema.org', '@type': 'BreadcrumbList', itemListElement: [
    { '@type': 'ListItem', position: 1, name: '课程', item: abs('/courses') },
    { '@type': 'ListItem', position: 2, name: c.title, item: abs('/courses#c-' + c.id) },
    { '@type': 'ListItem', position: 3, name: `第 ${l.no} 讲 ${l.title}`, item: abs(url) },
  ] };
  return { path: url, title: `第 ${l.no} 讲 ${l.title} · ${c.title} · ${SITE_NAME}`, desc, ogType: 'article', image: img || undefined, ld: [ld, crumbs] };
}

// sitemap 用：所有有全文的课程的讲次地址
function sitemapRows(root) {
  const rows = [];
  courseIds(root).forEach(id => {
    let data = null; try { data = load(root, id); } catch (e) {}
    if (!data) return;
    const lastmod = new Date(data.mtime).toISOString().slice(0, 10);
    data.lessons.forEach(l => rows.push({ loc: abs(lessonUrl(data.course.id, l.no)), lastmod, prio: '0.7' }));
  });
  return rows;
}

// 签名密钥（读者登录 cookie 用）：优先环境变量 COURSE_SECRET；否则在 data/ 下生成一份并长期保留
function loadSecret(root) {
  const crypto = require('crypto');
  if (process.env.COURSE_SECRET) return process.env.COURSE_SECRET;
  const f = process.env.COURSE_SECRET_FILE || path.join(root, 'data', 'course-secret');
  try { const s = fs.readFileSync(f, 'utf-8').trim(); if (s.length >= 32) return s; } catch (e) {}
  const s = crypto.randomBytes(32).toString('hex');
  try { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, s + '\n', { mode: 0o600 }); return s; } catch (e) {
    console.warn('[course] 写不了签名密钥文件，改用由后台密码派生的密钥：' + e.message);
    return crypto.createHash('sha256').update('course-secret:' + String(process.env.ADMIN_PASSWORD || '')).digest('hex');
  }
}

module.exports = { ID_RE, OPEN_RATIO, load, lesson, courseIds, cover, figDir, figInfo, lessonUrl, cardMeta, charsLine, splitBlocks, renderLesson, meta, sitemapRows, loadSecret };
