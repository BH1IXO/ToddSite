'use strict';
// /llms.txt：给 AI 读的站点索引。纯文本，UTF-8，无 BOM，末尾不留空行。
// 只读 lib/seo.js 已有的 loadSite / loadPosts，不改任何现有渲染逻辑。
const { SITE_URL, loadSite, loadPosts } = require('./seo');

// 一级页面是站点结构的一部分，硬编码这份清单，不做动态发现
const NAV = [
  ['/', '首页'],
  ['/blog', '文章列表'],
  ['/courses', '课程目录'],
  ['/inference', '推理专区'],
  ['/compute', '算力专区'],
  ['/fde', '前置部署工程师专区'],
  ['/k12', '中小学专区'],
  ['/music', '音乐 / 工作之外'],
  ['/chat', '与站主 AI 分身对话'],
  ['/support', '支持'],
];

const FALLBACK_DESC = '独立开发者与产品人，写 AI、Vibe Coding、Web3 与产品判断。';

// 按字符（不是 UTF-16 码元）截断，避免切坏中文和 emoji
const cut = (s, n) => {
  const a = Array.from(String(s || '').replace(/\s+/g, ' ').trim());
  return a.length > n ? a.slice(0, n - 1).join('') + '…' : a.join('');
};

// 站点定位：优先用 site.json 的 profile 拼，拼不出来再退回固定一句话
function siteDesc(site) {
  const p = (site && site.profile) || {};
  const head = String(p.headline || '').trim();
  const areas = ((site && site.workAreas) || []).map(a => a && (a.key || a.title)).filter(Boolean).slice(0, 4);
  let out = head;
  if (areas.length) out = (out ? out.replace(/[。！？!?，,]\s*$/, '') + '，' : '') + '关注：' + areas.join('、') + '。';
  if (!out.trim()) out = String(p.intro || '').trim();
  if (!out.trim()) out = FALLBACK_DESC;
  return cut(out, 60);
}

// 摘要：summary 优先；为空时把 body 去 Markdown 符号后取前 100 字
function summaryOf(post, n) {
  const s = String(post.summary || '').replace(/\s+/g, ' ').trim();
  if (s) return cut(s, n);
  const plain = String(post.body || '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/^\s{0,3}#{1,6}\s+/gm, '')
    .replace(/^\s{0,3}>\s?/gm, '')
    .replace(/[*_`~]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return cut(plain, n);
}

// 标题里的方括号会把 Markdown 链接截断，转义掉
const linkText = s => String(s || '').replace(/([\[\]\\])/g, '\\$1');
const postLine = (post, n) => '- [' + linkText(post.title) + '](' + SITE_URL + '/post/' + post.id + ') — ' +
  String(post.date || '') + ' — ' + (summaryOf(post, n) || '');

function render(root) {
  const site = loadSite(root) || {};
  const posts = loadPosts(root);
  const L = [];

  L.push('# 刘涛 Todd');
  L.push('');
  L.push(siteDesc(site));
  L.push('');
  L.push('## 站点地图');
  L.push('');
  NAV.forEach(([p, name]) => L.push('- ' + p + ' — ' + name));
  L.push('');
  L.push('## 全部文章');
  L.push('');
  // 全部列出，不截断；loadPosts 已按日期倒序
  posts.forEach(p => L.push(postLine(p, 100)));
  L.push('');
  L.push('## 阅读方式');
  L.push('');
  L.push('- 本站在任意页面 URL 后加 `?md`，或发送请求头 `Accept: text/markdown`，即可获得该页的 Markdown 版本。');
  L.push('- 文章 Markdown 版本包含标题、日期、摘要与完整正文。');
  L.push('- 内容可以引用，请保留原文链接。');

  // 末尾不留空行；整体以 \n 结尾（作为纯文本文件，最后一行有换行不算多余空行）
  return L.join('\n') + '\n';
}

module.exports = { render, NAV, summaryOf, siteDesc };
