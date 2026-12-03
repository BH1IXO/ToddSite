// 首页「算力专区」卡片回归测试：
// site.json 里这条必须有且只有一条指向 /compute 的入口，首页直出 HTML 里也要出现这个链接。
// 空 items 的兜底「具体项目整理中」仍然保留，只是不应该再出现在算力专区这张卡下面。
'use strict';
const test = require('node:test');
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const HOME = require(path.join(__dirname, '..', 'lib', 'render_home'));
const ROOT = path.join(__dirname, '..');
const site = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'site.json'), 'utf-8'));
const card = (site.workAreas || []).find(a => a.key === '算力专区');

test('site.json 可解析，算力专区有一条 item', () => {
  assert.ok(card, 'workAreas 里必须存在 key 为「算力专区」的条目');
  assert.strictEqual(card.items.length, 1);
});

test('这条 item 指向 /compute', () => {
  assert.strictEqual(card.items[0].url, '/compute');
});

test('首页渲染输出里包含 /compute 链接', () => {
  const html = HOME.areas(site);
  assert.ok(html.includes("href='/compute'"), '首页 HTML 必须包含 href=\'/compute\'');
  assert.ok(html.includes('算力专区 →'), '入口文字应为「算力专区 →」');
});

test('算力专区卡片不再显示占位文字', () => {
  const html = HOME.areas(site);
  const start = html.indexOf("算力专区</h3>");
  assert.ok(start > -1, '首页 HTML 必须包含算力专区卡片');
  const art = html.slice(html.lastIndexOf("<article class='dir'>", start), html.indexOf('</article>', start));
  assert.ok(!art.includes('具体项目整理中'), '算力专区卡片下不应再有占位文字');
});

test('空 items 的卡片仍保留「具体项目整理中」兜底', () => {
  const sample = { workAreas: [{ key: '空卡片', title: '空卡片', desc: '', items: [], points: [], kind: '工作' }] };
  assert.ok(HOME.areas(sample).includes('具体项目整理中'));
});
