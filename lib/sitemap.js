'use strict';
// 动态 sitemap：只从真实路由、课程讲次和已发布文章实时生成，不缓存、不手维护。
const fs = require('fs'), path = require('path');
const { abs, esc, isDate, loadPosts } = require('./seo');

const day = d => new Date(d).toISOString().slice(0, 10);
const mtime = f => { try { return day(fs.statSync(f).mtime); } catch (e) { return ''; } };
// 对外的前台页面，与 server.js 路由一一对应；/admin* 和 /api/* 不收录
const ROUTES = ['/', '/blog', '/courses', '/k12', '/music', '/inference', '/compute', '/support', '/chat'];

function sitemapEntries(root) {
  const posts = loadPosts(root), site = path.join(root, 'data', 'site.json'), pub = path.join(root, 'public');
  const last = {
    '/': mtime(site), '/courses': mtime(site), '/k12': mtime(site),
    '/blog': posts.length && isDate(posts[0].date) ? posts[0].date : '',
    '/inference': mtime(path.join(pub, 'daily', 'inference.json')),
    '/compute': mtime(path.join(pub, 'daily', 'compute.json')),
    '/support': mtime(path.join(pub, 'support.html')),
    '/chat': mtime(path.join(pub, 'chat.html')),
    '/music': mtime(path.join(pub, 'music', 'yigongli.json')),
  };
  // 只收录模板文件真实存在的页面：部署上没有的页面（访问会 404）不交给爬虫
  const FILE = { '/': 'index.html', '/blog': 'blog.html', '/courses': 'courses.html', '/k12': 'k12.html', '/music': 'music.html', '/inference': 'inference.html', '/compute': 'compute.html', '/support': 'support.html', '/chat': 'chat.html' };
  const rows = ROUTES.filter(r => fs.existsSync(path.join(pub, FILE[r]))).map(r => ({ loc: abs(r), lastmod: last[r], prio: r === '/' ? '1.0' : '0.8' }));
  // 课程讲次页：有全文数据（data/course-<id>.json）的课程，每讲一条
  try { require('./course').sitemapRows(root).forEach(r => rows.push(r)); } catch (e) { console.warn('[sitemap] 课程讲次读取失败：' + e.message); }
  posts.forEach(p => rows.push({ loc: abs('/post/' + p.id), lastmod: isDate(p.date) ? p.date : '', prio: '0.6' }));
  return rows;
}

function sitemapXml(root) {
  const body = sitemapEntries(root).map(r => '  <url><loc>' + esc(r.loc) + '</loc>' + (r.lastmod ? '<lastmod>' + r.lastmod + '</lastmod>' : '') + '<priority>' + r.prio + '</priority></url>').join('\n');
  return '<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n' + body + '\n</urlset>\n';
}

module.exports = { ROUTES, sitemapEntries, sitemapXml };
