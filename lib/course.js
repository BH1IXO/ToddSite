'use strict';
// 课程讲次页：数据在 data/course-<课程id>.json（20 讲全文，按节标了 free），封面在 public/course-img/cover/。
// 免费的节直出；其余的节只有带有效读者 cookie（留过邮箱）的请求才下发，没留邮箱时 HTML 里根本没有这些内容。
// 读者 cookie 是 HMAC 签名的随机 id，服务端只验签，不需要查表。
const fs = require('fs'), path = require('path'), crypto = require('crypto');
const { esc, clip, abs, SITE_NAME } = require('./seo');

const ID_RE = /^[a-z0-9][a-z0-9-]{0,47}$/;
const pad2 = n => { n = parseInt(n, 10) || 0; return (n < 10 ? '0' : '') + n; };
const num = n => String(parseInt(n, 10) || 0).replace(/\B(?=(\d{3})+(?!\d))/g, ',');

// ---- 课程数据：按文件 mtime 缓存，改了文件不用重启 ----
const cache = new Map();
function load(root, id) {
  if (!ID_RE.test(String(id || ''))) return null;
  const f = path.join(root, 'data', 'course-' + id + '.json');
  let st; try { st = fs.statSync(f); } catch (e) { return null; }
  const c = cache.get(f);
  if (c && c.mtime === st.mtimeMs) return c.data;
  const raw = JSON.parse(fs.readFileSync(f, 'utf-8'));
  const lessons = (Array.isArray(raw.lessons) ? raw.lessons : []).filter(l => l && parseInt(l.no, 10) > 0 && Array.isArray(l.sections))
    .sort((a, b) => a.no - b.no);
  const data = { course: Object.assign({ id }, raw.course || {}, { id }), lessons, mtime: st.mtime };
  cache.set(f, { mtime: st.mtimeMs, data });
  return data;
}
const lesson = (data, no) => (data ? data.lessons.find(l => String(l.no) === String(no)) || null : null);

// 封面：public/course-img/cover/01.jpg；没有就找 01-01.jpg（目前交付的文件是这个名字）
const coverCache = new Map();
function cover(root, no) {
  const k = root + '|' + no;
  if (coverCache.has(k)) return coverCache.get(k);
  const dir = path.join(root, 'public', 'course-img', 'cover');
  const name = [pad2(no) + '.jpg', pad2(no) + '-01.jpg'].find(f => fs.existsSync(path.join(dir, f)));
  const u = name ? '/course-img/cover/' + name : '';
  coverCache.set(k, u);
  return u;
}

const lessonUrl = (id, no) => '/courses/' + id + '/' + parseInt(no, 10);
const lockedChars = l => Math.max(0, (parseInt(l.chars, 10) || 0) - (parseInt(l.freeChars, 10) || 0));
const charsLine = l => `全文 ${num(l.chars)} 字 · 前 ${num(l.freeChars)} 字免费`;

// 课程清单页卡片用：每讲的链接、封面、字数
function cardMeta(root, id) {
  const data = load(root, id);
  if (!data) return null;
  const m = {};
  data.lessons.forEach(l => { m[l.no] = { href: lessonUrl(id, l.no), cover: cover(root, l.no), chars: charsLine(l) }; });
  return m;
}

// ---- 读者凭证 ----
const COOKIE = 'cr';
function makeAuth(opts) {
  const secret = opts.secret;
  const sig = rid => crypto.createHmac('sha256', secret).update('course-reader:' + rid).digest('base64url').slice(0, 32);
  const issue = () => { const rid = crypto.randomBytes(9).toString('hex'); return 'v1.' + rid + '.' + sig(rid); };
  const verify = tok => {
    const m = /^v1\.([a-f0-9]{18})\.([A-Za-z0-9_-]{32})$/.exec(String(tok || ''));
    if (!m) return false;
    const a = Buffer.from(m[2]), b = Buffer.from(sig(m[1]));
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  };
  return { issue, verify };
}
// 签名密钥：优先环境变量 COURSE_SECRET；否则在 data/ 下生成一份并长期保留（部署不动 data/，重启、发版都不会让读者掉线）
function loadSecret(root) {
  if (process.env.COURSE_SECRET) return process.env.COURSE_SECRET;
  const f = process.env.COURSE_SECRET_FILE || path.join(root, 'data', 'course-secret');
  try { const s = fs.readFileSync(f, 'utf-8').trim(); if (s.length >= 32) return s; } catch (e) {}
  const s = crypto.randomBytes(32).toString('hex');
  try { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, s + '\n', { mode: 0o600 }); return s; } catch (e) {
    console.warn('[course] 写不了签名密钥文件，改用由后台密码派生的密钥：' + e.message);
    return crypto.createHash('sha256').update('course-secret:' + String(process.env.ADMIN_PASSWORD || '')).digest('hex');
  }
}

// ---- 留邮箱的读者名单：一行一个 JSON，同一邮箱只记一次 ----
function readers(file) {
  let seen = null;
  const all = () => {
    try { return fs.readFileSync(file, 'utf-8').split('\n').filter(Boolean).map(s => { try { return JSON.parse(s); } catch (e) { return null; } }).filter(Boolean); } catch (e) { return []; }
  };
  const add = rec => {
    if (!seen) seen = new Set(all().map(r => r.email));
    if (seen.has(rec.email)) return false;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, JSON.stringify(rec) + '\n');
    seen.add(rec.email);
    return true;
  };
  return { all, add };
}
const EMAIL_RE = /^[A-Za-z0-9.!#$%&*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*\.[A-Za-z]{2,24}$/;
const normEmail = s => { s = String(s || '').trim().toLowerCase(); return s.length <= 254 && EMAIL_RE.test(s) ? s : ''; };

// ---- 讲次页正文 ----
const txt = h => String(h || '').replace(/<[^>]+>/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&');

// 参考文献：markdown 列表（"## 标题" + "- 条目"），按纯文本转义输出
function refsHtml(md) {
  const items = String(md || '').split('\n').map(s => s.trim()).filter(s => s && !/^#/.test(s));
  if (!items.length) return '';
  return `<ol class='refs'>` + items.map(s => `<li>${esc(s.replace(/^[-*]\s+/, ''))}</li>`).join('') + `</ol>`;
}

function gateHtml(c, l, nLocked, total, next) {
  return `<section class='gate' id='unlock' aria-labelledby='gate-h'>` +
    `<p class='gate-k'>后面还有 ${nLocked} 节 · 约 ${num(lockedChars(l))} 字</p>` +
    `<h2 id='gate-h'>留个邮箱，免费读完全部 ${total} 讲</h2>` +
    `<p class='gate-p'>不收费。留一次邮箱，这门课 ${total} 讲的全文都能读。</p>` +
    `<form class='gate-f' id='gate-f' method='post' action='/api/course/unlock' data-next='${next}' novalidate>` +
    `<input type='hidden' name='course' value='${esc(c.id)}'><input type='hidden' name='lesson' value='${parseInt(l.no, 10)}'>` +
    `<input type='email' name='email' id='gate-email' autocomplete='email' inputmode='email' placeholder='你的邮箱' required maxlength='254' aria-label='邮箱'>` +
    `<input type='text' name='website' class='gate-hp' tabindex='-1' autocomplete='off' aria-hidden='true'>` +
    `<button type='submit'>免费解锁全文</button></form>` +
    `<p class='gate-m' id='gate-m' role='status' aria-live='polite'>邮箱不会公开展示。</p></section>`;
}

// reader=true 时下发全部节；否则只下发 free 的节，在第一个锁住的节处放留邮箱的表单
function renderLesson(root, data, l, reader) {
  const c = data.course, total = data.lessons.length, secs = l.sections;
  const firstLocked = secs.findIndex(s => !s.free);
  const locked = firstLocked >= 0 && !reader;
  const nLocked = secs.filter(s => !s.free).length;
  const sid = i => 's' + (i + 1);

  // 左栏目录：锁住的节只给标题，链到解锁表单
  const toc = secs.map((s, i) => {
    const lk = locked && !s.free;
    return (locked && i === firstLocked ? `<li class='lk-k'>以下 ${nLocked} 节留邮箱后可读</li>` : '') + `<li class='lv${s.level === 3 ? 3 : 2}${lk ? ' lk' : ''}'><a href='#${lk ? 'unlock' : sid(i)}'${lk ? ` title='留邮箱后可读'` : ''}>${esc(s.title)}</a></li>`;
  }).join('') + (l.refs && !locked ? `<li class='lv2'><a href='#refs'>参考文献</a></li>` : '');

  let body = '';
  secs.forEach((s, i) => {
    if (locked && i === firstLocked) body += gateHtml(c, l, nLocked, total, sid(i));
    if (locked && !s.free) return;
    const h = s.level === 3 ? 'h3' : 'h2';
    body += `<section class='sec lv${s.level === 3 ? 3 : 2}' id='${sid(i)}'><${h}>${esc(s.title)}</${h}>${s.html || ''}</section>`;
  });
  if (l.refs && !locked) body += `<section class='sec lv2' id='refs'><h2>参考文献</h2>${refsHtml(l.refs)}</section>`;

  const prev = lesson(data, l.no - 1), next = lesson(data, l.no + 1);
  const pager = `<nav class='pager' aria-label='上一讲和下一讲'>` +
    (prev ? `<a class='pv' href='${lessonUrl(c.id, prev.no)}'><small>← 上一讲 · 第 ${prev.no} 讲</small><span>${esc(prev.title)}</span></a>` : `<a class='pv' href='/courses#c-${esc(c.id)}'><small>← 返回</small><span>课程目录</span></a>`) +
    (next ? `<a class='nx' href='${lessonUrl(c.id, next.no)}'><small>下一讲 · 第 ${next.no} 讲 →</small><span>${esc(next.title)}</span></a>` : `<a class='nx' href='/courses#c-${esc(c.id)}'><small>返回 →</small><span>课程目录</span></a>`) +
    `</nav>`;

  const cv = cover(root, l.no), mins = Math.max(1, Math.round((parseInt(l.chars, 10) || 0) / 450));
  return `<p class='crumb'><a href='/courses'>课程</a><span>/</span><a href='/courses#c-${esc(c.id)}'>${esc(c.title || '')}</a><span>/</span>第 ${l.no} 讲</p>` +
    `<div class='lgrid'>` +
    `<nav class='toc' id='toc' aria-label='本讲目录'><button type='button' class='toc-tg' id='toc-tg' aria-expanded='false'>本讲目录 · ${secs.length} 节</button>` +
    `<p class='toc-k'>本讲目录</p><ol>${toc}</ol></nav>` +
    `<article class='lesson'>` +
    `<header class='lhead'><p class='kicker'>Lesson ${pad2(l.no)} / ${pad2(total)}</p><h1>${esc(l.title)}</h1>` +
    `<p class='lmeta'><span>${charsLine(l)}</span><span>约 ${mins} 分钟读完</span>${reader ? `<span class='ok'>已解锁全文</span>` : ''}</p>` +
    (cv ? `<img class='lcover' src='${esc(cv)}' alt='第 ${l.no} 讲 ${esc(l.title)} 封面' width='720' height='405'>` : '') +
    `</header><div class='lbody'>${body}</div>${pager}</article></div>`;
}

// 页面 meta：description 只取免费部分的文字
function meta(root, data, l) {
  const c = data.course, url = lessonUrl(c.id, l.no);
  const freeText = l.sections.filter(s => s.free).map(s => txt(s.html)).join(' ');
  const desc = clip(`《${c.title}》第 ${l.no} 讲：${l.title}。${freeText}`, 160);
  const cv = cover(root, l.no), img = cv ? abs(cv) : '';
  const ld = {
    '@context': 'https://schema.org', '@type': 'Article', headline: `第 ${l.no} 讲 ${l.title}`, inLanguage: 'zh-CN',
    url: abs(url), mainEntityOfPage: abs(url), description: desc, wordCount: parseInt(l.chars, 10) || undefined,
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
  let files = []; try { files = fs.readdirSync(path.join(root, 'data')).filter(f => /^course-[a-z0-9][a-z0-9-]*\.json$/.test(f)); } catch (e) {}
  const rows = [];
  files.forEach(f => {
    let data = null; try { data = load(root, f.slice(7, -5)); } catch (e) {}
    if (!data) return;
    const lastmod = new Date(data.mtime).toISOString().slice(0, 10);
    data.lessons.forEach(l => rows.push({ loc: abs(lessonUrl(data.course.id, l.no)), lastmod, prio: '0.7' }));
  });
  return rows;
}

module.exports = { ID_RE, COOKIE, load, lesson, cover, lessonUrl, cardMeta, charsLine, makeAuth, loadSecret, readers, normEmail, renderLesson, meta, sitemapRows };
