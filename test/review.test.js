'use strict';
// 审批页 /review + 服务端脱敏 + 外部拉取接口的端到端测试：起真实 server.js（临时账号/申请/日志文件），走 HTTP 验证。
// 覆盖：
//   1) 普通读者访问 /review 是 403 页面，未登录跳登录；审批员访问 200；
//   2) 列表里手机号、微信号都是脱敏值，响应体任何位置都没有原始手机号/微信号；
//   3) “查看完整”接口返回完整值，并写 data/logs/contact-view.log 审计日志；
//   4) /api/review/pending 只认 REVIEW_FEED_TOKEN，返回脱敏数据，不带 uid/明文；没配 token 时 503；
//   5) /api/user/me 仍然返回本人完整微信号；
//   6) 老的 ADMIN_PASSWORD 后台仍然可用，同意后只开这一讲。
// 用法：node test/review.test.js
const assert = require('assert'), fs = require('fs'), os = require('os'), path = require('path'), crypto = require('crypto'), net = require('net');
const { spawn } = require('child_process');
const ROOT = path.join(__dirname, '..'), SERVER = path.join(ROOT, 'server.js');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const freePort = () => new Promise(ok => { const s = net.createServer().listen(0, () => { const p = s.address().port; s.close(() => ok(p)); }); });

const REVIEWER_PHONE = '13900001111', REVIEWER_WX = 'reviewer_wx_1';
const READER_PHONE = '13800138000', READER_WX = 'reader_wx_abcdef';
const FEED_TOKEN = 'feed-' + crypto.randomBytes(12).toString('hex');
const ADMIN_PASS = crypto.randomBytes(16).toString('hex');
const maskWechat = s => (s.length < 6 ? '*'.repeat(s.length) : s.slice(0, 2) + '*'.repeat(s.length - 4) + s.slice(-2));

async function startServer(extraEnv) {
  const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'review-e2e-')), PORT = await freePort();
  const env = Object.assign({}, process.env, {
    ADMIN_PASSWORD: ADMIN_PASS,
    PORT: String(PORT),
    USERS_FILE: path.join(TMP, 'users.json'),
    LESSON_REQUESTS_FILE: path.join(TMP, 'requests.json'),
    COURSE_SECRET_FILE: path.join(TMP, 'secret'),
    LOGIN_LOG_FILE: path.join(TMP, 'login.log'),
    CONTACT_LOG_FILE: path.join(TMP, 'contact-view.log'),
    REVIEWER_PHONE,
    REVIEW_FEED_TOKEN: FEED_TOKEN,
  }, extraEnv || {});
  const srv = spawn(process.execPath, [SERVER], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = ''; srv.stdout.on('data', d => out += d); srv.stderr.on('data', d => out += d);
  for (let i = 0; i < 80 && !out.includes('localhost:' + PORT); i++) await sleep(100);
  assert(out.includes('localhost:' + PORT), '服务没有启动：' + out.slice(-800));
  const B = 'http://127.0.0.1:' + PORT;
  const req = async (p, o) => {
    o = o || {};
    const h = {};
    if (o.cookie) h.Cookie = o.cookie;
    if (o.token) h['X-Token'] = o.token;
    if (o.feedToken) h['X-Review-Token'] = o.feedToken;
    if (o.body !== undefined) h['Content-Type'] = 'application/json';
    const r = await fetch(B + p, { method: o.method || 'GET', headers: h, body: o.body !== undefined ? JSON.stringify(o.body) : undefined, redirect: 'manual' });
    return { status: r.status, headers: r.headers, body: await r.text() };
  };
  const close = () => { try { srv.kill('SIGTERM'); } catch (e) {} };
  return { TMP, B, req, close };
}

const ckOf = r => String(r.headers.get('set-cookie') || '').split(';')[0];
const json = r => JSON.parse(r.body);

(async () => {
  const main = await startServer();
  let second = null;
  try {
    const { req, TMP } = main;

    // ---- 注册审批员和普通读者（REVIEWER_PHONE 命中即自动 role=admin）----
    const reg = (phone, wechat, password) => req('/api/user/register', { method: 'POST', body: { phone, wechat, password } });
    const rr = await reg(REVIEWER_PHONE, REVIEWER_WX, 'reviewer-pass-123');
    assert.strictEqual(rr.status, 200, rr.body);
    const reviewer = ckOf(rr);
    const ro = await reg(READER_PHONE, READER_WX, 'reader-pass-1234');
    assert.strictEqual(ro.status, 200, ro.body);
    const readerCookie = ckOf(ro);
    assert(reviewer && readerCookie, '注册应发登录 cookie');

    const users = JSON.parse(fs.readFileSync(path.join(TMP, 'users.json'), 'utf-8')).users;
    const reviewerUser = users.find(u => u.phone === REVIEWER_PHONE);
    const readerUser = users.find(u => u.phone === READER_PHONE);
    assert.strictEqual(reviewerUser.role, 'admin', 'REVIEWER_PHONE 注册后应是 admin');
    assert.strictEqual(readerUser.role, undefined, '普通读者没有 role 字段');

    // 读者提交一条阅读申请
    const ap = await req('/api/lesson-requests', { method: 'POST', cookie: readerCookie, body: { course: 'web3-pm', lesson: 3 } });
    assert.strictEqual(ap.status, 200, ap.body);
    assert.strictEqual(json(ap).status, 'pending');
    const requestId = (() => {
      const all = JSON.parse(fs.readFileSync(path.join(TMP, 'requests.json'), 'utf-8')).requests;
      assert.strictEqual(all.length, 1);
      return all[0].id;
    })();

    // ① 普通读者访问 /review → 403 页面；未登录 → 跳登录；直接摸静态页也拦
    let r = await req('/review', { cookie: readerCookie });
    assert.strictEqual(r.status, 403, '普通读者 /review 应 403');
    assert(r.body.includes('无权访问'), '应是页面级 403，不只是接口');
    r = await req('/review.html', { cookie: readerCookie });
    assert.strictEqual(r.status, 403, '直接访问 /review.html 也应 403');
    r = await req('/review');
    assert.strictEqual(r.status, 302, '未登录应跳登录');
    assert.strictEqual(r.headers.get('location'), '/login?next=/review');

    // ② 审批员访问 → 200
    r = await req('/review', { cookie: reviewer });
    assert.strictEqual(r.status, 200, r.body);
    assert(r.body.includes('阅读申请审批') && r.body.includes('查看完整'), '审批页内容');

    // ③ 列表脱敏：接口响应里不能出现原始手机号/微信号
    r = await req('/api/admin/lesson-requests', { cookie: reviewer });
    assert.strictEqual(r.status, 200, r.body);
    const lr = json(r);
    assert.strictEqual(lr.list.length, 1);
    const item = lr.list[0];
    assert.strictEqual(item.id, requestId);
    assert.strictEqual(item.phone, '138****8000');
    assert.strictEqual(item.wechat, maskWechat(READER_WX), '微信号应保留前2后2');
    assert(!r.body.includes(READER_PHONE), '响应体不能出现原始手机号');
    assert(!r.body.includes(READER_WX), '响应体不能出现原始微信号');
    assert(!('uid' in item), '列表不应下发 uid');
    // 普通读者不能调审批接口
    assert.strictEqual((await req('/api/admin/lesson-requests', { cookie: readerCookie })).status, 403, '普通读者不能看列表');
    assert.strictEqual((await req('/api/admin/lesson-requests')).status, 401, '未登录不能看列表');

    // ④ 查看完整：普通读者 403；审批员拿到完整值，并写审计日志
    const logFile = path.join(TMP, 'contact-view.log');
    assert.strictEqual((await req('/api/admin/lesson-requests/' + requestId + '/contact', { cookie: readerCookie })).status, 403);
    assert(!fs.existsSync(logFile) || fs.readFileSync(logFile, 'utf-8').trim() === '', '无权的人不应产生审计日志');
    r = await req('/api/admin/lesson-requests/' + requestId + '/contact', { cookie: reviewer });
    assert.strictEqual(r.status, 200, r.body);
    const ct = json(r);
    assert.strictEqual(ct.phone, READER_PHONE, 'contact 应返回完整手机号');
    assert.strictEqual(ct.wechat, READER_WX, 'contact 应返回完整微信号');
    const logLines = fs.readFileSync(logFile, 'utf-8').trim().split('\n');
    assert.strictEqual(logLines.length, 1, '每次查看写一条审计日志');
    const ev = JSON.parse(logLines[0]);
    assert.strictEqual(ev.requestId, requestId);
    assert.strictEqual(ev.uid, reviewerUser.id);
    assert.strictEqual(ev.role, 'admin');
    assert(ev.ip && !isNaN(Date.parse(ev.time)), '日志要有时刻和 IP');
    assert(!JSON.stringify(ev).includes(READER_PHONE) && !JSON.stringify(ev).includes(READER_WX), '审计日志不记明文联系方式');
    // 老的 ADMIN_PASSWORD 后台也能查看完整（仍然可用）
    const adminToken = json(await req('/api/login', { method: 'POST', body: { password: ADMIN_PASS } })).token;
    assert(adminToken, 'ADMIN_PASSWORD 仍能登录');
    r = await req('/api/admin/lesson-requests/' + requestId + '/contact', { token: adminToken });
    assert.strictEqual(r.status, 200);
    assert.strictEqual(json(r).phone, READER_PHONE);
    const ev2 = JSON.parse(fs.readFileSync(logFile, 'utf-8').trim().split('\n')[1]);
    assert.strictEqual(ev2.role, 'password');
    assert.strictEqual(ev2.uid, null);

    // ⑤ 外部拉取接口：错 token 401，对 token 返回脱敏数据
    let pf = await req('/api/review/pending');
    assert([401, 403].includes(pf.status), '没带 token 应 401/403，实际 ' + pf.status);
    pf = await req('/api/review/pending?token=wrong-token');
    assert([401, 403].includes(pf.status), '错 token 应 401/403');
    pf = await req('/api/review/pending?token=' + encodeURIComponent(FEED_TOKEN));
    assert.strictEqual(pf.status, 200, pf.body);
    const feed = json(pf);
    assert.strictEqual(feed.pending, 1);
    const fi = feed.items[0];
    assert.strictEqual(fi.id, requestId);
    assert.strictEqual(fi.phoneMasked, '138****8000');
    assert.strictEqual(fi.wechatMasked, maskWechat(READER_WX));
    assert(!('uid' in fi) && fi.phone === undefined && fi.wechat === undefined, '不得下发明文或 uid');
    assert(!pf.body.includes(READER_PHONE) && !pf.body.includes(READER_WX), '响应体无明文手机号/微信号');
    assert(fi.course === 'web3-pm' && fi.lesson === 3 && fi.courseTitle && fi.lessonTitle && fi.href, '字段齐全');
    // 头里带 token 也行；since 过滤是严格大于
    pf = await req('/api/review/pending', { feedToken: FEED_TOKEN });
    assert.strictEqual(pf.status, 200);
    assert.strictEqual(json(pf).pending, 1);
    const at = fi.at;
    assert.strictEqual(json(await req('/api/review/pending?token=' + encodeURIComponent(FEED_TOKEN) + '&since=' + encodeURIComponent(at))).pending, 0, 'since 等于 at 时不含该条');
    assert.strictEqual(json(await req('/api/review/pending?token=' + encodeURIComponent(FEED_TOKEN) + '&since=' + encodeURIComponent(new Date(Date.parse(at) - 1000).toISOString()))).pending, 1);

    // ⑥ 没配 REVIEW_FEED_TOKEN → 503（带不带 token 都一样，不泄漏信息）
    second = await startServer({ REVIEW_FEED_TOKEN: '' });
    for (const p of ['/api/review/pending', '/api/review/pending?token=anything']) {
      const x = await second.req(p);
      assert.strictEqual(x.status, 503, p + ' 应 503，实际 ' + x.status);
    }

    // ⑦ /api/user/me 仍是本人完整微信号
    const me = json(await req('/api/user/me', { cookie: readerCookie }));
    assert.strictEqual(me.user.wechat, READER_WX, '本人应看到完整微信号');
    assert.strictEqual(me.user.phone, '138****8000');
    const meR = json(await req('/api/user/me', { cookie: reviewer }));
    assert.strictEqual(meR.user.wechat, REVIEWER_WX, '审批员本人也看完整微信号');

    // 授权语义不变：同意后只开这一讲，其他讲仍锁
    const decide = action => req('/api/admin/lesson-requests/' + requestId, { method: 'POST', cookie: reviewer, body: { action } });
    assert.strictEqual((await decide('approve')).status, 200);
    let page = await req('/courses/web3-pm/3', { cookie: readerCookie });
    assert(page.body.includes('已开通全文') && !page.body.includes('想读全文'), '同意后第 3 讲应开通');
    page = await req('/courses/web3-pm/4', { cookie: readerCookie });
    assert(page.body.includes('想读全文'), '同课其他讲仍应锁着');
    assert.strictEqual((await decide('reject')).status, 200);
    page = await req('/courses/web3-pm/3', { cookie: readerCookie });
    assert(page.body.includes('想读全文'), '拒绝后应收回');
    // 处理完的申请不再出现在 pending feed
    pf = await req('/api/review/pending?token=' + encodeURIComponent(FEED_TOKEN));
    assert.strictEqual(json(pf).pending, 0);

    console.log('✅ review tests passed（7 项全覆盖）');
  } finally {
    main.close();
    if (second) second.close();
  }
})().catch(e => { console.error(e); process.exit(1); });
