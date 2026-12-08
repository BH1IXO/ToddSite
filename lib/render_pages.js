'use strict';
// 服务端直出用的页面片段：博客列表、文章正文、课程。输出结构与各页面原有的前端渲染一致，
// 前端 JS 取到数据后用同样内容覆盖，不会闪动；爬虫不执行 JS 也能读到正文。
const { esc } = require('./seo');
const pad2 = n => { n = parseInt(n, 10) || 0; return (n < 10 ? '0' : '') + n; };
const TAGN = { paper: '论文', news: '资讯', original: '原创' };
const tagOf = p => (p.tag === 'paper' || p.tag === 'news' ? p.tag : 'original');

const blogCount = n => (n ? `共 ${n} 篇，按时间倒序。` : '博客整理中，很快更新。');
const blogList = posts => posts.map(a => {
  const t = tagOf(a);
  return `<li><a href='/post/${encodeURIComponent(a.id)}'><span class='date'>${esc(a.date || '')}</span><div><span class='ptag ${t}'>${TAGN[t]}</span><h3>${esc(a.title)}</h3>` + (a.summary ? `<p>${esc(a.summary)}</p>` : '') + `</div><span class='date'>→</span></a></li>`;
}).join('');

// 行内：先转义再处理 **加粗**（顺序不能反，否则有 XSS 风险）
const inline = s => esc(String(s || '')).replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>');

// 文章正文：空行分段，单换行转 br，![](/posts-img/..) 为图片，# 开头为小标题（规则与 post.html 一致）
function bodyHtml(b) {
  const out = []; let para = [];
  const flush = () => { if (para.length) { out.push('<p>' + inline(para.join('\n')).split('\n').join('<br>') + '</p>'); para = []; } };
  String(b || '').split('\n').forEach(l => {
    const t = l.trim();
    if (!t) return flush();
    const k = t.indexOf('](/posts-img/'), u = k > 0 && t.startsWith('![') && t.endsWith(')') ? t.slice(k + 2, -1) : '';
    if (u && u.indexOf(' ') < 0 && u.indexOf(')') < 0) { flush(); out.push(`<p><img loading='lazy' alt='' src='${esc(u)}'></p>`); return; }
    let n = 0; while (t.charAt(n) === '#') n++;
    if (n >= 1 && n <= 3 && t.charAt(n) === ' ') { flush(); out.push('<h2>' + inline(t.slice(n).trim()) + '</h2>'); return; }
    para.push(t);
  });
  flush();
  return out.join('');
}

const postArticle = p => `<p class='date'>${esc(p.date || '')}</p><h1>${esc(p.title)}</h1>` + (p.summary ? `<p class='sum'>${esc(p.summary)}</p>` : '') + `<div class='body'>${bodyHtml(p.body)}</div>${require('./share').shareHtml(p)}<section class='cm' id='cm'></section>`;

// 课程分组：按 order 升序，没有 order 的排最后，同序保持原顺序；兼容旧的单课程结构
function courseGroups(d) {
  const c = d.courses || {};
  const gs = Array.isArray(c.groups) ? c.groups : (c.lessons ? [{ id: 'course', title: c.title, subtitle: c.intro, status: 'open', lessons: c.lessons }] : []);
  const ord = g => { const n = parseFloat(g.order); return isNaN(n) ? 1e9 : n; };
  return gs.map((g, i) => ({ g, i })).sort((a, b) => ord(a.g) - ord(b.g) || a.i - b.i).map(x => x.g);
}
function coursesIntro(gs) {
  const open = gs.filter(g => g.status !== 'wip').length;
  return gs.length ? `共 ${gs.length} 门课程，${open} 门已开课` + (gs.length > open ? `，${gs.length - open} 门筹备中` : '') + '。' : '课程内容整理中。';
}
// meta：{讲次号: {href, cover, coverCls, chars}}，有全文的课程才有；有 href 的讲次整张卡片是链接，带封面和字数
const lessonCards = (ls, meta) => `<div class='grid3'>` + ls.map(l => {
  const m = meta && meta[l.no], pts = `<ul>` + (l.points || []).slice(0, 4).map(x => `<li>${esc(x)}</li>`).join('') + `</ul>`;
  if (!m || !m.href) return `<div class='card'><span class='idx'>LESSON ${pad2(l.no)}</span><h3>${esc(l.title)}</h3>${pts}</div>`;
  return `<a class='card go' href='${esc(m.href)}'>` + (m.cover ? `<img class='${esc(m.coverCls || 'cover')}' src='${esc(m.cover)}' alt='' width='720' height='405' loading='lazy'>` : '') +
    `<span class='idx'>LESSON ${pad2(l.no)}</span><h3>${esc(l.title)}</h3>${pts}<span class='chars'>${esc(m.chars)}</span></a>`;
}).join('') + `</div>`;
// metaOf(课程id) 返回该课程的讲次 meta，没有全文返回 null
function coursesBody(gs, metaOf) {
  return gs.map((g, gi) => {
    const wip = g.status === 'wip', ls = g.lessons || [];
    const body = ls.length ? lessonCards(ls, metaOf && g.id ? metaOf(g.id) : null) : `<p class='empty'>${wip ? '课程内容筹备中，开课后会第一时间更新在这里。' : '讲次整理中。'}</p>`;
    return `<section class='group${wip ? ' wip' : ''}' id='c-${String(g.id || gi).replace(/[^a-z0-9-]/gi, '')}'><header class='ghead'><p class='gk'>COURSE ${pad2(gi + 1)}</p><h2>${esc(g.title)}${wip ? ` <span class='badge'>筹备中</span>` : ''}</h2>` + (g.subtitle ? `<p class='gsub'>${esc(g.subtitle)}</p>` : '') + (g.audience ? `<p class='gaud'>适合：${esc(g.audience)}</p>` : '') + `</header>${body}</section>`;
  }).join('');
}

// K12 专区：取 id 为 k12-ai 的那门课，没有就返回 null（页面保持原样）
function k12(d) {
  const g = courseGroups(d).find(x => x.id === 'k12-ai');
  if (!g) return null;
  const wip = g.status === 'wip', ls = g.lessons || [];
  return {
    title: g.title, sub: g.subtitle || '', audAttr: g.audience ? '适合：' + g.audience : '',
    h1: esc(g.title) + (wip ? `<span class='badge'>筹备中</span>` : ''),
    lessons: ls.length ? lessonCards(ls) : `<p class='empty'>${wip ? '课程内容筹备中，整理好后会第一时间更新在这里。' : '讲次整理中。'}</p>`,
  };
}

module.exports = { pad2, tagOf, blogCount, blogList, bodyHtml, postArticle, courseGroups, coursesIntro, coursesBody, k12 };
