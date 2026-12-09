'use strict';
// 任意页面的 Markdown 只读版本：/path?md 或 Accept: text/markdown。
// 只读 data/site.json 与 data/posts，不碰任何现有渲染逻辑；拿不到内容就返回 { ok:false }，
// 由 server.js 退回普通 HTML 渲染（不报 404，避免影响正常访问）。
const { SITE_URL, loadPosts } = require('./seo');
// 摘要口径与 /llms.txt 保持一致，直接复用同一份实现
const { summaryOf } = require('./llms');

// 一级页面的固定说明。这里不解析 build() 产出的 HTML，也不抓前端 JS 渲染的卡片，
// 那些是客户端渲染，服务端拿不到，硬抓反而容易碎。
const PAGES = {
  '/': {
    title: '刘涛 Todd',
    desc: '个人主页：简介、工作方向与项目、课程、合作方式。',
  },
  '/courses': {
    title: '课程目录',
    desc: '课程目录，含 Vibe Coding 与 Web3 产品经理两门课的讲次列表。',
  },
  '/inference': {
    title: '推理专区',
    desc: '推理相关的文章与资料，聚焦模型推理的成本、速度与工程实践。',
  },
  '/compute': {
    title: '算力专区',
    desc: '算力相关的文章与资料，聚焦 GPU、集群与算力供给的判断。',
  },
  '/fde': {
    title: '前置部署工程师专区',
    desc: 'FDE（前置部署工程师）专区：进客户现场做 AI 改造的工作方式与案例。',
  },
  '/k12': {
    title: '中小学专区',
    desc: '中小学场景的 AI 与教育相关内容。',
  },
  '/music': {
    title: '音乐 / 工作之外',
    desc: '工作之外的东西：音乐与生活。',
  },
  '/support': {
    title: '支持',
    desc: '支持与联系方式：合作、咨询、反馈都可以从这里开始。',
  },
  '/chat': {
    title: '与站主 AI 分身对话',
    desc: '和站主的 AI 分身直接对话，问经历、项目、课程与合作。',
  },
};

const HINT = '本站全部页面与文章的索引见 ' + SITE_URL + '/llms.txt，任意页面加 `?md` 可获得 Markdown 版本。';

const linkText = s => String(s || '').replace(/([\[\]\\])/g, '\\$1');
const postLine = (post, n) => '- [' + linkText(post.title) + '](' + SITE_URL + '/post/' + post.id + ') — ' +
  String(post.date || '') + ' — ' + (summaryOf(post, n) || '');

// 只留 path：query、hash、末尾多余的斜杠都去掉
function toPath(url) {
  let p = String(url || '/');
  const i = p.indexOf('?');
  if (i >= 0) p = p.slice(0, i);
  const h = p.indexOf('#');
  if (h >= 0) p = p.slice(0, h);
  try { p = decodeURIComponent(p); } catch (e) {}
  if (p.length > 1) p = p.replace(/\/+$/, '') || '/';
  return p || '/';
}

function article(root, id) {
  const post = loadPosts(root).find(p => p.id === id);
  if (!post) return { ok: false };
  const url = SITE_URL + '/post/' + post.id;
  const out = [
    '# ' + post.title,
    '',
    '> 日期：' + String(post.date || '') + '　｜　原文：' + url,
    '',
    summaryOf(post, 200),
    '',
    String(post.body || '').replace(/\s+$/, ''),
    '',
  ];
  return { ok: true, title: post.title, markdown: out.join('\n').replace(/\n+$/, '\n') };
}

function blog(root) {
  const posts = loadPosts(root);
  const L = ['# 文章列表', '', '共 ' + posts.length + ' 篇，按日期倒序。完整索引见 ' + SITE_URL + '/llms.txt。'];
  let year = '';
  posts.forEach(p => {
    const y = String(p.date || '').slice(0, 4) || '未标日期';
    if (y !== year) { year = y; L.push('', '## ' + y, ''); }
    L.push(postLine(p, 120));
  });
  return { ok: true, title: '文章列表', markdown: L.join('\n') + '\n' };
}

function render(root, url) {
  const p = toPath(url);

  const pm = p.match(/^\/post\/([a-z0-9][a-z0-9-]{0,63})$/);
  if (pm) return article(root, pm[1]);

  if (p === '/blog') return blog(root);

  const page = PAGES[p];
  if (page) {
    return {
      ok: true,
      title: page.title,
      markdown: ['# ' + page.title, '', page.desc, '', HINT, ''].join('\n'),
    };
  }

  return { ok: false };
}

module.exports = { render, toPath };
