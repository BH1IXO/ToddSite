// 分享卡片测试：node test/card.test.js
// 渲染出的是 1200x1200 的合法 PNG；中文长标题、纯英文标题、空日期都能出图；
// og:image 地址带内容哈希（标题一改就变）；/og/post/ID.png 对不存在的文章返回 404。
'use strict';
const assert = require('assert'), fs = require('fs'), os = require('os'), path = require('path'), zlib = require('zlib');
const C = require('../lib/card');
let n = 0; const ok = (c, m) => { assert(c, m); n++; };

const post = (o) => Object.assign({ id: 't1', title: '测试标题', date: '2026-11-19', tag: 'original' }, o);
const dims = b => ({ w: b.readUInt32BE(16), h: b.readUInt32BE(20), depth: b[24], type: b[25] });

{
  const b = C.render(post());
  ok(b.slice(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])), 'PNG 文件头');
  const d = dims(b);
  ok(d.w === 1200 && d.h === 1200, '尺寸应为 1200x1200：' + d.w + 'x' + d.h);
  ok(b.length > 5000 && b.length < 400000, '大小应合理：' + b.length);
  // 解开 IDAT，确认不是空白图（有深色像素）
  let o = 8, idat = [];
  while (o < b.length) { const len = b.readUInt32BE(o), t = b.toString('ascii', o + 4, o + 8); if (t === 'IDAT') idat.push(b.slice(o + 8, o + 8 + len)); o += 12 + len; }
  const raw = zlib.inflateSync(Buffer.concat(idat));
  ok(raw.length === (1200 + 1) * 1200, '像素数据长度');
  let dark = 0; for (let i = 0; i < raw.length; i++) if (raw[i] < 60) dark++;
  ok(dark > 2000, '应有标题文字的深色像素：' + dark);
}
{
  const long = '一个非常非常长的中文标题，'.repeat(12) + 'Forward Deployed Engineering 101 knowing when not to use AI';
  const b = C.render(post({ title: long, tag: 'news' }));
  ok(dims(b).w === 1200 && dims(b).h === 1200, '超长标题也应出图且尺寸不变');
  ok(C.render(post({ title: 'Forward Deployed Engineering 101: knowing when not to use AI', tag: 'paper' })).length > 5000, '纯英文标题');
  ok(C.render(post({ date: '' })).length > 5000, '缺日期也应出图');
  ok(C.render(post({ tag: undefined })).length > 5000, '缺分类按原创处理');
}
{
  const a = C.cardUrl(post()), b = C.cardUrl(post({ title: '另一个标题' })), c = C.cardUrl(post());
  ok(/^https?:\/\/[^/]+\/og\/post\/t1\.png\?v=[0-9a-f]{8}$/.test(a), '地址格式：' + a);
  ok(a === c, '同一内容地址应稳定');
  ok(a !== b, '标题变了地址要变，社交平台才会重新抓取');
}
{
  // serve：已发布的出图，不存在或未发布的 404
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'card-test-'));
  fs.mkdirSync(path.join(root, 'data', 'posts'), { recursive: true });
  fs.writeFileSync(path.join(root, 'data', 'posts', 'p1.json'), JSON.stringify({ id: 'p1', title: '已发布', date: '2026-11-19', tag: 'original', body: 'x', published: true }));
  fs.writeFileSync(path.join(root, 'data', 'posts', 'p2.json'), JSON.stringify({ id: 'p2', title: '草稿', date: '2026-11-19', tag: 'original', body: 'x', published: false }));
  const r1 = C.serve(root, 'p1'), r2 = C.serve(root, 'p2'), r3 = C.serve(root, 'nope');
  ok(r1.status === 200 && r1.type === 'image/png' && Buffer.isBuffer(r1.body), '已发布文章出图');
  ok(r2.status === 404, '草稿不出图');
  ok(r3.status === 404, '不存在的文章 404');
  fs.rmSync(root, { recursive: true, force: true });
}
console.log('card tests passed (' + n + ' assertions)');
