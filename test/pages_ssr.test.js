// 算力 / 推理专区的服务端直出回归测试：
// /compute 与 /compute.html、/inference 与 /inference.html 都必须由 PAGES.render 吐完整 HTML，
// 且带后缀和不带后缀的路径内容一致（canonical 统一到不带后缀的那条）。
'use strict';
const assert = require('assert'), fs = require('fs'), path = require('path');
const PAGES = require(path.join(__dirname, '..', 'lib', 'pages'));
const ROOT = path.join(__dirname, '..');
const count = (s, needle) => s.split(needle).length - 1;
const daily = f => JSON.parse(fs.readFileSync(path.join(ROOT, 'public', 'daily', f), 'utf-8'));

// ---- compute ----
const cData = daily('compute.json');
const cVendors = Object.keys(cData.models_grouped || {}).length + ((cData.token_factory || {}).platforms || []).length;
const c = PAGES.render(ROOT, '/compute');
assert.ok(c && c.status === 200 && c.html, '/compute 必须直出');
assert.strictEqual(count(c.html, "<div class='vendor'>"), cVendors, '/compute 的厂商卡片必须全部在 HTML 里');

const ch = PAGES.render(ROOT, '/compute.html');
assert.ok(ch && ch.html, '/compute.html 必须直出，不能回退成静态空壳');
assert.strictEqual(ch.html, c.html, '/compute.html 与 /compute 直出结果应一致');
assert.ok(ch.html.includes("<link rel='canonical' href='https://aiucc.cn/compute'>"), 'canonical 统一到 /compute');
assert.ok(!ch.html.includes("id='stamp'>加载中"), '更新时间要被替换掉');

// ---- inference ----
const iData = daily('inference.json');
const iPapers = (iData.papers || []).length;
const i = PAGES.render(ROOT, '/inference');
assert.ok(i && i.status === 200 && i.html, '/inference 必须直出');
assert.strictEqual(count(i.html, "class='pt'"), iPapers, '/inference 的论文卡片必须全部在 HTML 里');

const ih = PAGES.render(ROOT, '/inference.html');
assert.ok(ih && ih.html, '/inference.html 必须直出，不能回退成静态空壳');
assert.strictEqual(ih.html, i.html, '/inference.html 与 /inference 直出结果应一致');
assert.ok(ih.html.includes("<link rel='canonical' href='https://aiucc.cn/inference'>"), 'canonical 统一到 /inference');

// ---- 不认识的路径仍然返回 null，交给静态文件 ----
assert.strictEqual(PAGES.render(ROOT, '/compute2'), null);

console.log('pages_ssr: ok（compute ' + cVendors + ' 张厂商卡，inference ' + iPapers + ' 篇论文）');
