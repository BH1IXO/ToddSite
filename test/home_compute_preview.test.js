// 首页「算力专区」卡片滚动预览回归测试：
// 算力卡要跟推理优化卡一样带一个 <div class='tk' id='cmp-tk'> 承载滚动列表，
// 两张卡各用独立 id，推理卡原有的 inf-tk / inf-desc 不能被改坏。
'use strict';
const test = require('node:test');
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const HOME = require(path.join(__dirname, '..', 'lib', 'render_home'));
const ROOT = path.join(__dirname, '..');
const site = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'site.json'), 'utf-8'));
const html = HOME.areas(site);
// 取某张卡片的 HTML 片段：从卡片标题往前找到 <article>，到下一个 </article> 结束
const cardOf = title => {
  const at = html.indexOf(title + '</h3>');
  assert.ok(at > -1, '首页 HTML 必须包含卡片「' + title + '」');
  return html.slice(html.lastIndexOf("<article class='dir'>", at), html.indexOf('</article>', at));
};

test('首页同时包含两个预览容器，且 id 不重复', () => {
  assert.ok(html.includes("id='inf-tk'"), '推理优化卡必须保留 id=\'inf-tk\'');
  assert.ok(html.includes("id='cmp-tk'"), '算力专区卡必须有 id=\'cmp-tk\'');
  assert.strictEqual(html.split("id='inf-tk'").length - 1, 1, 'inf-tk 只能出现一次');
  assert.strictEqual(html.split("id='cmp-tk'").length - 1, 1, 'cmp-tk 只能出现一次');
});

test('两个入口链接都在首页里', () => {
  assert.ok(html.includes("href='/compute'"));
  assert.ok(html.includes("href='/inference'"));
});

test('算力专区卡片带 cmp-tk / cmp-desc，不带推理的 id', () => {
  const art = cardOf('算力专区');
  assert.ok(art.includes("id='cmp-tk'"), '算力卡必须有 cmp-tk 容器');
  assert.ok(art.includes("id='cmp-desc'"), '算力卡的描述文字必须带 cmp-desc');
  assert.ok(art.includes("class='feed'"), '算力卡仍是 feed 结构，复用 .tk 样式');
  assert.ok(!art.includes("id='inf-tk'") && !art.includes("id='inf-desc'"), '算力卡里不能出现推理卡的 id');
});

test('推理优化卡片保持原样，仍带 inf-tk / inf-desc', () => {
  const art = cardOf('推理优化');
  assert.ok(art.includes("id='inf-tk'"), '推理卡必须保留 inf-tk');
  assert.ok(art.includes("id='inf-desc'"), '推理卡必须保留 inf-desc');
  assert.ok(art.includes("href='/inference'"));
  assert.ok(!art.includes("id='cmp-tk'") && !art.includes("id='cmp-desc'"), '推理卡里不能出现算力卡的 id');
});

// 首页改版后不再有独立的算力卡：六个方向收进「工作」纸片，算力 / 推理两个专区的入口由 workAreas 数据生成。
// 这条用例改为守住新结构下真正的底线——首屏仍然能点进这两个专区，且前端兜底渲染也走同一份 workAreas。
test('首页「工作」纸片里仍有算力 / 推理专区入口', () => {
  const hero = HOME.hero(site);
  assert.ok(hero.includes("href='/compute'"), '首屏必须能进算力专区');
  assert.ok(hero.includes("href='/inference'"), '首屏必须能进推理优化专区');
  // 首页由 lib/render_home.js 渲染；客户端兜底副本 index.html 是它的静态快照，
  // 断言对象改为真正取数的地方，避免快照重新生成后误报。
  const home = fs.readFileSync(path.join(ROOT, 'lib', 'render_home.js'), 'utf-8');
  assert.ok(home.includes('workAreas'), '首页渲染必须从 workAreas 取六个方向');
});

test('算力卡在推理卡之后，首页区块顺序未变', () => {
  assert.ok(html.indexOf("id='inf-tk'") < html.indexOf("id='cmp-tk'"));
});
