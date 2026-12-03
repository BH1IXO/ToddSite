// lib/stats.js 阅读行为测试：node test/stats.test.js
// 覆盖 read / out / leave 的落盘与汇总，并确认 summary() 原有字段一个没少。
'use strict';
const assert = require('assert'), fs = require('fs'), os = require('os'), path = require('path');
const { create } = require(path.join(__dirname, '..', 'lib', 'stats'));

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stats-read-'));
const now = Date.UTC(2026, 11, 3, 4, 0, 0); // 固定时间，北京时间为 2026-12-03
const S = create({ dir, now: () => now, keepIp: false });
const vid = n => n.toString(16).padStart(16, '0');

// ---- 造数据 ----
// /post/a：12 次 PV，10 个阅读会话（25% 10 次、50% 8 次、75% 6 次、读完 5 次）
for (let i = 1; i <= 12; i++) {
  const ref = i <= 4 ? '' : i <= 6 ? '=' : i <= 8 ? 'google.com' : 'github.com';
  assert(S.record({ k: 'pv', v: vid(i), p: '/post/a', r: ref }));
}
for (let i = 1; i <= 10; i++) assert(S.record({ k: 'read', v: vid(i), p: '/post/a', d: 25 }));
for (let i = 1; i <= 8; i++) assert(S.record({ k: 'read', v: vid(i), p: '/post/a', d: 50 }));
for (let i = 1; i <= 6; i++) assert(S.record({ k: 'read', v: vid(i), p: '/post/a', d: 75 }));
for (let i = 1; i <= 5; i++) assert(S.record({ k: 'read', v: vid(i), p: '/post/a', d: 100 }));

// /post/b：样本很少，用来检查不会把一到两次阅读当成结论
for (let i = 21; i <= 25; i++) assert(S.record({ k: 'pv', v: vid(i), p: '/post/b', r: '' }));
for (let i = 21; i <= 23; i++) assert(S.record({ k: 'read', v: vid(i), p: '/post/b', d: 25 }));

// 停留：只用来确认旧统计仍在
for (let i = 1; i <= 10; i++) assert(S.record({ k: 'stay', v: vid(i), p: '/post/a', s: 90000 }));

// 外链：大小写和 www. 应合并到同一个域名
assert(S.record({ k: 'out', v: vid(1), p: '/post/a', h: 'Example.com' }));
assert(S.record({ k: 'out', v: vid(2), p: '/post/a', h: 'example.com' }));
assert(S.record({ k: 'out', v: vid(3), p: '/post/b', h: 'www.example.com' }));
assert(S.record({ k: 'out', v: vid(4), p: '/', h: 'news.example.org' }));

// 离开位置：a 页 60/80/100，b 页 20
assert(S.record({ k: 'leave', v: vid(1), p: '/post/a', d: 60, s: 60000 }));
assert(S.record({ k: 'leave', v: vid(2), p: '/post/a', d: 80, s: 80000 }));
assert(S.record({ k: 'leave', v: vid(3), p: '/post/a', d: 100, s: 100000 }));
assert(S.record({ k: 'leave', v: vid(21), p: '/post/b', d: 19.6, s: 20000 }));

// ---- 白名单与非法值 ----
assert.strictEqual(S.record({ k: 'read', v: vid(1), p: '/post/a', d: 30 }), false, '非四档的 read 不收');
assert.strictEqual(S.record({ k: 'read', v: vid(1), p: '/about', d: 25 }), false, '非文章页的 read 不收');
assert.strictEqual(S.record({ k: 'leave', v: vid(1), p: '/', d: 50, s: 1000 }), false, '非文章页的 leave 不收');
assert.strictEqual(S.record({ k: 'out', v: vid(1), p: '/post/a', h: 'bad host!' }), false, '非法域名不收');
assert.strictEqual(S.record({ k: 'weird', v: vid(1), p: '/post/a' }), false, '未知事件不收');
// 超长域名截到 80 字符，不会把整串写进磁盘（放在另一路径，避免影响 /post/a 的外链计数）
assert(S.record({ k: 'out', v: vid(5), p: '/post/longtest', h: 'a'.repeat(195) + '.com' }));
const lines = fs.readFileSync(path.join(dir, '2026-12-03.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
const longOut = lines.find(x => x.k === 'out' && x.h && x.h[0] === 'a');
assert(longOut && longOut.h.length === 80, '超长域名应截断到 80');

const s = S.summary(7);

// ---- 旧字段向后兼容 ----
for (const k of ['today', 'days', 'tz', 'series', 'total', 'stay', 'pages', 'refs', 'chatFrom', 'cities', 'ips', 'privacy']) {
  assert(k in s, 'summary 旧字段缺失：' + k);
}
for (const k of ['pv', 'uv', 'chatUv', 'chatMsgs']) assert(k in s.total, 'total 旧字段缺失：' + k);
for (const k of ['median', 'avg', 'n', 'buckets']) assert(k in s.stay, 'stay 旧字段缺失：' + k);
assert.strictEqual(s.total.pv, 17, 'PV 合计');
assert.strictEqual(s.stay.n, 10, '停留样本数');
assert(s.pages.some(x => x.p === '/post/a' && x.n === 12), 'pages 仍按 pv 汇总');

// ---- 阅读深度 ----
const a = s.reading.pages.find(x => x.p === '/post/a');
assert(a, 'reading 应包含 /post/a');
assert.strictEqual(a.sessions, 10, '会话数取最高档次数');
assert.strictEqual(a.d25, 10);
assert.strictEqual(a.d50, 8);
assert.strictEqual(a.d75, 6);
assert.strictEqual(a.d100, 5);
assert.strictEqual(a.finishRate, 0.5, '读完率 = 100 档次数 / 会话数');
assert.strictEqual(a.pv, 12);
assert.strictEqual(a.out, 2, 'a 页外链点击次数（另一次在 b 页）');
assert.strictEqual(a.stayN, 10);
assert.strictEqual(a.stayAvg, 90000);
assert.strictEqual(a.leaveN, 3);
assert.strictEqual(a.leaveAvg, 80);
assert(Array.isArray(a.refs) && a.refs.length, '每页来源应保留');

const b = s.reading.pages.find(x => x.p === '/post/b');
assert(b, '没有读完的文章也应出现在 reading 里');
assert.strictEqual(b.sessions, 3);
assert.strictEqual(b.d100, 0);
assert.strictEqual(b.finishRate, 0);
assert.strictEqual(b.leaveAvg, 20, '离开位置应四舍五入为整数');
assert.strictEqual(b.out, 1, '外链应按页面归属，不能算到别的文章头上');

assert.strictEqual(s.reading.leaveN, 4);
assert.strictEqual(s.reading.avgLeave, 65, '全站平均离开位置 (60+80+100+20)/4');

// ---- 外链 ----
assert(Array.isArray(s.outlinks));
assert.strictEqual(s.outlinks[0].h, 'example.com', 'www. 应合并');
assert.strictEqual(s.outlinks[0].n, 3, 'example.com 点击 3 次');
assert.strictEqual(s.outlinks[0].uv, 3);
assert(s.outlinks.some(x => x.h === 'news.example.org' && x.n === 1));

console.log('ALL STATS TESTS PASSED');
