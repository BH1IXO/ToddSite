// 首页「FDE」卡片回归测试：
// 右侧不再只有一个链接 + 说明，而是直出全部案例（国内 + 海外，条数随每日采集增长），
// 供爬虫和首屏直接看到内容；前端再用 /api/fde 重建成滚动列表。
'use strict';
const test = require('node:test');
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const HOME = require(path.join(__dirname, '..', 'lib', 'render_home'));
const ROOT = path.join(__dirname, '..');
const site = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'site.json'), 'utf-8'));
const fde = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'fde.json'), 'utf-8'));

// 取 01/FDE 这张卡的右栏 HTML
function fdeCard() {
  const html = HOME.areas(site);
  const start = html.indexOf("01 / FDE</span>");
  assert.ok(start > -1, '首页 HTML 必须包含 FDE 卡片');
  const open = html.lastIndexOf("<article class='dir'>", start);
  return html.slice(open, html.indexOf('</article>', start));
}

test('fde.json 国内与海外条数都不少于基线，且国内条数持续增长不影响测试', () => {
  // 条数会随每日采集增长，写死具体数字会让每次新增都误报。
  // 这里只守住「不低于最初上线时的基线」和「两类都有内容」。
  assert.ok(fde.domestic.length >= 10, '国内案例不应少于 10 条');
  assert.ok(fde.overseas.length >= 9, '海外案例不应少于 9 条');
});

test('FDE 卡片保留原链接和说明文字', () => {
  const card = fdeCard();
  assert.ok(card.includes("href='/fde'"), '必须保留 /fde 链接');
  assert.ok(card.includes('FDE 专区 →'), '入口文字应为「FDE 专区 →」');
  assert.ok(card.includes("id='fde-tk'"), '必须有 fde-tk 容器');
});

test('fde-tk 直出全部静态 li，先国内后海外', () => {
  const card = fdeCard();
  const box = card.slice(card.indexOf("id='fde-tk'"));
  const lis = box.match(/<li>/g) || [];
  // 条数随每日采集增长，只校验「等于国内+海外总条数」，不写死具体数字
  assert.strictEqual(lis.length, fde.domestic.length + fde.overseas.length, '首屏必须直出全部条目，不能是空容器');
  assert.ok(!box.includes("id='fde-tk' hidden"), '有内容时容器不能是 hidden');
  const first = box.indexOf("<span class='k'>国内</span>");
  const firstOverseas = box.indexOf("<span class='k'>海外</span>");
  assert.ok(first > -1 && firstOverseas > -1, '标签应为「国内」「海外」');
  assert.ok(first < firstOverseas, '国内条目必须排在海外条目前面');
  assert.strictEqual((box.match(/<span class='k'>国内<\/span>/g) || []).length, fde.domestic.length);
  assert.strictEqual((box.match(/<span class='k'>海外<\/span>/g) || []).length, fde.overseas.length);
});

test('每条是 机构名 · 结果摘要，结果超过 40 字截断加省略号', () => {
  const card = fdeCard();
  const box = card.slice(card.indexOf("id='fde-tk'"));
  const items = [...box.matchAll(/<span class='t'>([^<]*)<\/span>/g)].map(m => m[1]);
  assert.strictEqual(items.length, fde.domestic.length + fde.overseas.length);
  // 条目顺序会随每日采集变化（新案例插在最前），只校验关键案例仍在、格式仍对
  assert.ok(items.some(t => t.startsWith('东北证券 · ')), '应包含东北证券案例');
  // 毕马威的结果有 37 字，不截断
  assert.ok(items.some(t => t.includes('其中约 11 小时是重复的查询检索')), '毕马威的完整结果不应被截断');
  assert.ok(items.some(t => t.includes('…')), '超长结果必须带省略号');
  items.forEach(t => {
    const result = t.slice(t.indexOf(' · ') + 3);
    assert.ok([...result].length <= 41, '摘要（含省略号）不应超过 41 个字符');
  });
});

test('普通卡片（02-06）不受影响', () => {
  const html = HOME.areas(site);
  assert.strictEqual((html.match(/id='inf-tk'/g) || []).length, 1);
  assert.strictEqual((html.match(/id='cmp-tk'/g) || []).length, 1);
  assert.strictEqual((html.match(/id='fde-tk'/g) || []).length, 1);
});
