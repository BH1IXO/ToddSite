// lib/evolution.js + 只读端点测试：node test/evolution.test.js
// 1) 样本不足时明确 insufficient，不硬凑分数；
// 2) 样本充足时分数在 0-100，signals 完整；
// 3) policy/changelog 缺失时自动创建，已有文件绝不改写；
// 4) /api/evolution 和 /api/evolution/scores 未登录 401。
'use strict';
const assert = require('assert'), fs = require('fs'), os = require('os'), path = require('path'), crypto = require('crypto'), net = require('net');
const { spawn } = require('child_process');
const E = require(path.join(__dirname, '..', 'lib', 'evolution'));
const ROOT = path.join(__dirname, '..'), SERVER = path.join(ROOT, 'server.js');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const freePort = () => new Promise(ok => { const s = net.createServer().listen(0, () => { const p = s.address().port; s.close(() => ok(p)); }); });

// ---- 单元：样本不足 ----
const shortSummary = {
  pages: [{ p: '/post/short', n: 5, uv: 4 }],
  reading: { pages: [{ p: '/post/short', sessions: 3, d25: 3, d50: 2, d75: 1, d100: 0, finishRate: 0, pv: 5, uv: 4, stayN: 3, stayAvg: 40000, out: 0, outUv: 0, refs: [{ r: '', n: 5 }] }] }
};
let rows = E.scorePosts(shortSummary, { estReadMs: { '/post/short': 120000 } });
assert.strictEqual(rows.length, 1);
assert.strictEqual(rows[0].p, '/post/short');
assert.strictEqual(rows[0].insufficient, true, '3 条 read 必须判样本不足');
assert.strictEqual(rows[0].score, null, '样本不足不许给分数');
assert(/read 会话 3 < 10/.test(rows[0].reason), rows[0].reason);
assert(/pv 5 < 10/.test(rows[0].reason), rows[0].reason);
assert.strictEqual(rows[0].signals.readSessions, 3);

// 只有 PV、没有 read 的文章也应出现，并且 insufficient
rows = E.scorePosts({ pages: [{ p: '/post/quiet', n: 30, uv: 20 }], reading: { pages: [] } });
assert.strictEqual(rows[0].p, '/post/quiet');
assert.strictEqual(rows[0].insufficient, true);
assert(/read 会话 0 < 10/.test(rows[0].reason));

// ---- 单元：样本充足 ----
const goodSummary = {
  pages: [{ p: '/post/good', n: 20, uv: 15 }],
  reading: {
    pages: [{
      p: '/post/good', sessions: 12, d25: 12, d50: 10, d75: 8, d100: 6, finishRate: 0.5,
      pv: 20, uv: 15, stayN: 12, stayAvg: 90000, out: 4, outUv: 3,
      refs: [{ r: '', n: 10 }, { r: 'google.com', n: 5 }, { r: '=', n: 5 }, { r: 'github.com', n: 5 }]
    }]
  }
};
rows = E.scorePosts(goodSummary, { estReadMs: { '/post/good': 180000 } });
assert.strictEqual(rows.length, 1);
const g = rows[0];
assert.strictEqual(g.insufficient, false);
assert(g.score >= 0 && g.score <= 100, '分数应在 0-100：' + g.score);
assert.strictEqual(g.score, 59, '按 50/50/100/60 加权应得 59');

const sig = g.signals;
for (const k of ['pv', 'uv', 'readSessions', 'readUv', 'd25', 'd50', 'd75', 'd100', 'finishRate',
  'stayN', 'stayAvgMs', 'estReadMs', 'stayRatio', 'outClicks', 'outRate', 'sourceScore',
  'sourceCounts', 'chars', 'weights', 'parts']) {
  assert(k in sig, 'signals 缺少 ' + k);
}
assert.deepStrictEqual(sig.sourceCounts, { direct: 10, search: 5, internal: 5, external: 5 });
assert.strictEqual(sig.sourceScore, 60, '直访/搜索中性 0.5，github 0.9，站内跳转不计');
assert.strictEqual(sig.parts.finishRate, 50);
assert.strictEqual(sig.parts.stayRatio, 50);
assert.strictEqual(sig.parts.outlink, 100);
const wsum = sig.weights.finishRate + sig.weights.stayRatio + sig.weights.outlink + sig.weights.source;
assert(Math.abs(wsum - 1) < 1e-9, '权重应归一');

// 权重被手改成百分数也能按比例工作
const scaled = E.scorePosts(goodSummary, { estReadMs: { '/post/good': 180000 }, policy: { weights: { finishRate: 45, stayRatio: 25, outlink: 15, source: 15 } } });
assert.strictEqual(scaled[0].score, 59);

// ---- 单元：文件缺失时创建、已有文件不改 ----
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'evo-root-'));
const p1 = E.loadPolicy(tmpRoot);
assert.strictEqual(p1.weights.finishRate, 0.45);
assert(fs.existsSync(path.join(tmpRoot, 'data', 'evolution', 'policy.json')), '首次读取应创建 policy.json');
assert(fs.existsSync(path.join(tmpRoot, 'data', 'evolution', 'changelog.jsonl')), '首次读取应创建 changelog.jsonl');

const pf = path.join(tmpRoot, 'data', 'evolution', 'policy.json');
const custom = '{"version":9,"weights":{"finishRate":1},"notes":"人工写的"}';
fs.writeFileSync(pf, custom);
const p2 = E.loadPolicy(tmpRoot);
assert.strictEqual(p2.version, 9);
assert.strictEqual(fs.readFileSync(pf, 'utf8'), custom, '已有 policy.json 不能被自动改写');

const cf = path.join(tmpRoot, 'data', 'evolution', 'changelog.jsonl');
fs.writeFileSync(cf, Array.from({ length: 12 }, (_, i) => JSON.stringify({ n: i + 1 })).join('\n') + '\n');
const changes = E.loadChanges(tmpRoot, 10);
assert.strictEqual(changes.length, 10);
assert.strictEqual(changes[0].n, 12, '最近一条在前');
assert.strictEqual(changes[9].n, 3);

(async () => {
  // ---- 端点：未登录 401 ----
  const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'evo-e2e-')), PORT = await freePort(), PASS = crypto.randomBytes(16).toString('hex');
  const STATS_DIR = path.join(TMP, 'stats');
  fs.mkdirSync(STATS_DIR, { recursive: true });
  // 造一篇样本不足的文章，验证接口层也不硬凑
  const day = new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10);
  const ev = [];
  for (let i = 1; i <= 5; i++) ev.push({ t: Date.now(), k: 'pv', v: i.toString(16).padStart(16, '0'), p: '/post/thin', r: '' });
  for (let i = 1; i <= 3; i++) ev.push({ t: Date.now(), k: 'read', v: i.toString(16).padStart(16, '0'), p: '/post/thin', d: 25 });
  fs.writeFileSync(path.join(STATS_DIR, day + '.jsonl'), ev.map(x => JSON.stringify(x)).join('\n') + '\n');

  const srv = spawn(process.execPath, [SERVER], {
    env: Object.assign({}, process.env, {
      ADMIN_PASSWORD: PASS, PORT: String(PORT), STATS_DIR,
      USERS_FILE: path.join(TMP, 'users.json'), LESSON_REQUESTS_FILE: path.join(TMP, 'requests.json'),
      COURSE_SECRET_FILE: path.join(TMP, 'secret'), LOGIN_LOG_FILE: path.join(TMP, 'login.log'),
      CONTACT_LOG_FILE: path.join(TMP, 'contact.log'),
    }),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = ''; srv.stdout.on('data', d => out += d); srv.stderr.on('data', d => out += d);
  const B = 'http://127.0.0.1:' + PORT;
  const req = async (p, o) => {
    o = o || {};
    const r = await fetch(B + p, {
      method: o.method || 'GET',
      headers: Object.assign({}, o.token ? { 'X-Token': o.token } : {}, o.body ? { 'Content-Type': 'application/json' } : {}),
      body: o.body ? JSON.stringify(o.body) : undefined,
    });
    return { status: r.status, body: await r.json().catch(() => null) };
  };
  try {
    for (let i = 0; i < 50 && !out.includes('localhost:' + PORT); i++) await sleep(100);
    assert(out.includes('localhost:' + PORT), 'server 未启动：' + out);

    let r = await req('/api/evolution');
    assert.strictEqual(r.status, 401, '/api/evolution 未登录应 401');
    r = await req('/api/evolution/scores?days=7');
    assert.strictEqual(r.status, 401, '/api/evolution/scores 未登录应 401');

    const login = await req('/api/login', { method: 'POST', body: { password: PASS } });
    assert.strictEqual(login.status, 200, '登录失败：' + JSON.stringify(login.body));
    const token = login.body.token;

    r = await req('/api/evolution', { token });
    assert.strictEqual(r.status, 200);
    for (const k of ['criteria', 'lastChanges', 'stages', 'guardrails']) assert(k in r.body, 'evolution 缺少 ' + k);
    assert.strictEqual(r.body.stages.observe.enabled, true);
    assert.strictEqual(r.body.stages.score.enabled, true);
    assert.strictEqual(r.body.stages.evolve.enabled, false, 'evolve 本期必须关闭');
    assert.strictEqual(r.body.guardrails.length, 3);
    assert(r.body.criteria.weights && typeof r.body.criteria.weights.finishRate === 'number');

    r = await req('/api/evolution/scores?days=999', { token });
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.body.days, 60, 'days 最大 60');
    const thin = r.body.posts.find(x => x.p === '/post/thin');
    assert(thin, '样本不足的文章也应返回');
    assert.strictEqual(thin.insufficient, true);
    assert.strictEqual(thin.score, null);
    assert(thin.reason.includes('read 会话 3 < 10'));
    assert(thin.signals && thin.signals.readSessions === 3);

    console.log('ALL EVOLUTION TESTS PASSED');
  } finally {
    srv.kill();
  }
})().catch(e => { console.error(e); process.exit(1); });
