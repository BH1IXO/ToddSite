'use strict';
// GEO 公共件：canonical / Open Graph / Twitter Card / JSON-LD，无第三方依赖。
// 站点绝对地址只认常量（SITE_URL 可覆盖），不从请求头 Host 推，免得被伪造后写进 canonical。
const fs = require('fs'), path = require('path');
const SITE_URL = String(process.env.SITE_URL || 'https://aiucc.cn').replace(/[/]+$/, '');
const SITE_NAME = '刘涛 Todd';
const OG_IMAGE = SITE_URL + '/og-image.png';

const ENT = { '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;' };
const esc = s => String(s == null ? '' : s).replace(/[&<>'"]/g, c => ENT[c]);
const clip = (s, n) => { s = String(s || '').replace(/\s+/g, ' ').trim(); return s.length > n ? s.slice(0, n - 1) + '…' : s; };
const abs = p => SITE_URL + p;
const isDate = d => /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(String(d || ''));
const isHttp = u => /^https?:/.test(String(u || ''));
const absUrl = u => (isHttp(u) ? u : (String(u || '').charAt(0) === '/' ? abs(u) : ''));
const readJson = (f, d) => { try { return JSON.parse(fs.readFileSync(f, 'utf-8')); } catch (e) { return d; } };
const loadSite = root => readJson(path.join(root, 'data', 'site.json'), {});

// 已发布文章，按日期倒序；口径和顺序都与 /api/posts 一致（读目录后按日期稳定排序）
function loadPosts(root) {
  const dir = path.join(root, 'data', 'posts');
  let files = []; try { files = fs.readdirSync(dir).filter(f => f.endsWith('.json')); } catch (e) {}
  return files.map(f => readJson(path.join(dir, f), null))
    .filter(p => p && /^[a-z0-9][a-z0-9-]{0,63}$/.test(p.id || '') && p.title && p.published !== false)
    .sort((a, b) => String(b.date).localeCompare(String(a.date)));
}

// 正文里第一张本站图片，给文章页当 og:image
function firstImage(body) {
  const s = String(body || ''), i = s.indexOf('](/posts-img/');
  if (i < 0) return '';
  const rest = s.slice(i + 2), j = rest.indexOf(')'), u = j > 0 ? rest.slice(0, j) : '';
  return u && u.indexOf(' ') < 0 ? abs(u) : '';
}

// 首页 description 直接从 site.json 拼，不手写
function homeDesc(site) {
  const p = site.profile || {}, f = site.facts || [];
  const who = (p.name || '') + (p.alias ? '（' + p.alias + '）' : '');
  const job = ((f.find(x => x && x.k === '现任') || {}).v || '').replace(' · ', ' ');
  const areas = (site.workAreas || []).map(a => a && (a.key || a.title)).filter(Boolean).join('、');
  return clip([who, job].filter(Boolean).join('，') + '。' + (p.headline || '') + (areas ? ' 关注：' + areas + '。' : ''), 160);
}

function personLd(site) {
  const p = site.profile || {}, c = site.contact || {}, f = site.facts || [];
  const cur = ((f.find(x => x && x.k === '现任') || {}).v || '').split(' · ');
  const o = { '@context': 'https://schema.org', '@type': 'Person', '@id': abs('/#person'), name: p.name || '刘涛', alternateName: p.alias || 'Todd', url: abs('/'), description: homeDesc(site) };
  if (cur.length > 1) { o.worksFor = { '@type': 'Organization', name: cur[0] }; o.jobTitle = cur.slice(1).join(' · '); } else if (cur[0]) o.jobTitle = cur[0];
  const av = absUrl(p.avatar); if (av) o.image = av;
  const same = (c.github || []).concat((site.socials || []).map(s => s && s.url)).filter(isHttp);
  if (same.length) o.sameAs = same;
  const know = (site.workAreas || []).map(a => a && (a.key || a.title)).filter(Boolean);
  if (know.length) o.knowsAbout = know;
  return o;
}

function websiteLd(site, name) {
  return { '@context': 'https://schema.org', '@type': 'WebSite', '@id': abs('/#website'), url: abs('/'), name: name || SITE_NAME, inLanguage: 'zh-CN', description: homeDesc(site), publisher: { '@id': abs('/#person') } };
}

function articleLd(post, site, image) {
  const u = abs('/post/' + post.id), name = ((site || {}).profile || {}).name || '刘涛';
  const o = { '@context': 'https://schema.org', '@type': 'BlogPosting', headline: post.title, inLanguage: 'zh-CN', url: u, mainEntityOfPage: u, image: [image || firstImage(post.body) || OG_IMAGE], author: { '@type': 'Person', name, url: abs('/') } };
  if (isDate(post.date)) o.datePublished = post.date;
  if (post.summary) o.description = clip(post.summary, 300);
  return o;
}

// 把 < 转义后再嵌入，数据里即使出现 script 结束标签也截不断
const ldTag = o => '<script type="application/ld+json">' + JSON.stringify(o).split('<').join('\\u003c') + '</script>';

function headTags(o) {
  const url = abs(o.path), img = o.image || OG_IMAGE, desc = clip(o.desc, 160);
  const m = (k, n, v) => `<meta ${k}='${n}' content='${esc(v)}'>`;
  const t = [
    m('name', 'description', desc),
    `<link rel='canonical' href='${esc(url)}'>`,
    `<link rel='icon' href='/favicon.ico' sizes='any'>`,
    `<link rel='icon' type='image/png' sizes='192x192' href='/icon-192.png'>`,
    `<link rel='icon' type='image/png' sizes='512x512' href='/icon-512.png'>`,
    `<link rel='apple-touch-icon' href='/apple-touch-icon.png'>`,
    m('name', 'theme-color', '#ffffff'),
    m('property', 'og:site_name', o.siteName || SITE_NAME), m('property', 'og:locale', 'zh_CN'),
    m('property', 'og:type', o.ogType || 'website'), m('property', 'og:title', o.ogTitle || o.title),
    m('property', 'og:description', desc), m('property', 'og:url', url), m('property', 'og:image', img),
    m('name', 'twitter:card', 'summary_large_image'), m('name', 'twitter:title', o.ogTitle || o.title),
    m('name', 'twitter:description', desc), m('name', 'twitter:image', img),
  ];
  if (o.ogType === 'article' && isDate(o.date)) t.push(m('property', 'article:published_time', o.date));
  (o.ld || []).forEach(x => t.push(ldTag(x)));
  return t.join('\n');
}

function setTitle(h, t) {
  const a = h.indexOf('<title>'), b = h.indexOf('</title>');
  return a < 0 || b < a ? h : h.slice(0, a) + '<title>' + esc(t) + h.slice(b);
}

// 换掉模板里的 title 和旧 description，补 meta / JSON-LD；fills 是 {占位原文: 直出的 HTML}
function inject(html, o, fills) {
  let h = setTitle(String(html), o.title).replace(/<meta name=['"]description['"][^>]*>/g, '');
  h = h.replace('</head>', () => headTags(o) + '\n</head>');
  Object.keys(fills || {}).forEach(k => { h = h.split(k).join(fills[k]); });
  return h;
}

module.exports = { SITE_URL, SITE_NAME, OG_IMAGE, esc, clip, abs, absUrl, isDate, loadSite, loadPosts, firstImage, homeDesc, personLd, websiteLd, articleLd, headTags, inject };
