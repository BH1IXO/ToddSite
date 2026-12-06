// 分身持续运行（第一版）测试：node test/agent.test.js
// 覆盖：定时推进、事件去重、抢占、失败重试、每日简报一天一次、反重入、定时器转事件。
'use strict';
const assert = require('assert'), fs = require('fs'), os = require('os'), path = require('path'), crypto = require('crypto'), net = require('net');
const { spawn } = require('child_process');
const INBOX = require(path.join(__dirname, '..', 'lib', 'agent-inbox'));
const TIMER = require(path.join(__dirname, '..', 'lib', 'agent-timer'));
const OUTBOX = require(path.join(__dirname, '..', 'lib', 'agent-outbox'));
const AGENT = require(path.join(__dirname, '..', 'lib', 'agent-runner'));
const ROOT = path.join(__dirname, '..'), SERVER = path.join(ROOT, 'server.js');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const freePort = () => new Promise(ok => { const s = net.createServer().listen(0, () => { const p = s.address().port; s.close(() => ok(p)); }); });

function tmpRoot(tag) { return fs.mkdtempSync(path.join(os.tmpdir(), 'agent-' + tag + '-')); }
function writeJson(file, obj) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(obj, null, 2)); }
function readJson(file) { return JSON.parse(fs.readFileSync(file, 'utf-8')); }

(async () => {
  // ---- 1) nextRunAt 纯函数 ----
  // dailyAt：当天还没到点 → 当天；已经过点 → 次日
  let now = new Date(2026, 4, 20, 6, 0, 0).getTime();
  assert.strictEqual(TIMER.nextRunAt({ repeat: { dailyAt: '07:00' } }, now), new Date(2026, 4, 20, 7, 0, 0).toISOString(), '06:00 应推进到当天 07:00');
  now = new Date(2026, 4, 20, 8, 0, 0).getTime();
  assert.strictEqual(TIMER.nextRunAt({ repeat: { dailyAt: '07:00' } }, now), new Date(2026, 4, 21, 7, 0, 0).toISOString(), '08:00 应跨到次日 07:00');
  now = new Date(2026, 4, 20, 7, 0, 0).getTime();
  assert.strictEqual(TIMER.nextRunAt({ repeat: { dailyAt: '07:00' } }, now), new Date(2026, 4, 21, 7, 0, 0).toISOString(), '正好到点也要严格推到下一次');

  // everyMinutes：从 runAt 累加，错过多次只推进到未来最近一次
  const base = '2026-05-20T10:00:00.000Z';
  assert.strictEqual(TIMER.nextRunAt({ repeat: { everyMinutes: 30 }, runAt: base }, Date.parse('2026-05-20T10:00:00Z')), '2026-05-20T10:30:00.000Z');
  assert.strictEqual(TIMER.nextRunAt({ repeat: { everyMinutes: 30 }, runAt: base }, Date.parse('2026-05-20T10:10:00Z')), '2026-05-20T10:30:00.000Z');
  assert.strictEqual(TIMER.nextRunAt({ repeat: { everyMinutes: 30 }, runAt: base }, Date.parse('2026-05-20T12:05:00Z')), '2026-05-20T12:30:00.000Z');
  assert.strictEqual(TIMER.nextRunAt({ repeat: { everyMinutes: 30 }, runAt: '2026-05-20T13:00:00.000Z' }, Date.parse('2026-05-20T10:00:00Z')), '2026-05-20T13:00:00.000Z', 'runAt 在未来时直接返回 runAt');

  // ---- 2) 事件去重 ----
  const r1 = tmpRoot('dedupe');
  const e1 = INBOX.pushEvent(r1, { type: 'ping', payload: { n: 1 }, dedupeKey: 'same-key' });
  assert(e1, '第一次应返回事件 id');
  assert.strictEqual(INBOX.pushEvent(r1, { type: 'ping', payload: { n: 2 }, dedupeKey: 'same-key' }), null, '同 dedupeKey 未处理时不应重复入队');
  assert.strictEqual(INBOX.listPending(r1).length, 1);
  assert.notStrictEqual(INBOX.pushEvent(r1, { type: 'ping', dedupeKey: 'other-key' }), null, '不同 dedupeKey 应正常入队');

  // ---- 3) claimEvent 抢占 ----
  const r2 = tmpRoot('claim');
  const e2 = INBOX.pushEvent(r2, { type: 'work', payload: { x: 1 } });
  const c1 = INBOX.claimEvent(r2, e2);
  assert(c1 && c1.type === 'work' && c1.payload.x === 1);
  assert.strictEqual(INBOX.claimEvent(r2, e2), null, '同一事件第二次 claim 必须失败');
  assert.strictEqual(INBOX.listPending(r2).length, 0, '被领走的事件不再出现在待处理列表');

  // ---- 4) 失败重试：三次后进 failed/ ----
  const r3 = tmpRoot('fail');
  const e3 = INBOX.pushEvent(r3, { type: 'flaky', payload: {} });
  for (let i = 1; i <= 3; i++) {
    assert(INBOX.claimEvent(r3, e3), '第 ' + i + ' 次应能领到');
    assert.strictEqual(INBOX.failEvent(r3, e3, new Error('boom ' + i)), i);
    assert.strictEqual(INBOX.listPending(r3).length, i < INBOX.MAX_ATTEMPTS ? 1 : 0, '前两次回到待处理，第三次归档');
  }
  assert(fs.existsSync(path.join(r3, 'data', 'agent', 'inbox', 'failed', e3 + '.json')), '三次失败后应进入 failed/');
  const failedEvent = readJson(path.join(r3, 'data', 'agent', 'inbox', 'failed', e3 + '.json'));
  assert.strictEqual(failedEvent.attempts, 3);

  // ---- 5) daily_brief：一天只跑一次 ----
  const r4 = tmpRoot('brief');
  const NOW = new Date(2026, 4, 20, 9, 30, 0).getTime();
  // 造最近 24 小时的两条 PV（同一访客）和一条 chat
  const statsDir = path.join(r4, 'data', 'stats');
  fs.mkdirSync(statsDir, { recursive: true });
  fs.writeFileSync(path.join(statsDir, '2026-05-20.jsonl'), [
    { t: NOW - 3600e3, k: 'pv', v: 'aaaaaaaaaaaaaaaa', p: '/', r: '' },
    { t: NOW - 1800e3, k: 'pv', v: 'aaaaaaaaaaaaaaaa', p: '/post/x', r: '' },
    { t: NOW - 900e3, k: 'chat', v: 'aaaaaaaaaaaaaaaa', p: '/chat', r: '' },
  ].map(x => JSON.stringify(x)).join('\n') + '\n');
  writeJson(path.join(r4, 'data', 'comments.json'), [{ id: 'c1', status: 'pending' }, { id: 'c2', status: 'pending' }, { id: 'c3', status: 'approved' }]);
  writeJson(path.join(r4, 'data', 'lesson-requests.json'), { requests: [{ id: 'l1', status: 'pending' }, { id: 'l2', status: 'approved' }] });

  INBOX.pushEvent(r4, { type: 'daily_brief', dedupeKey: 'brief:1' });
  let sum = await AGENT.tick(r4, { now: NOW });
  assert.strictEqual(sum.claimed, 1);
  assert.strictEqual(sum.ok, 1);
  assert.strictEqual(sum.failed, 0);
  assert.strictEqual(sum.skipped, 0);
  let box = OUTBOX.listOutbox(r4, { limit: 10 });
  assert.strictEqual(box.length, 1, '第一轮应生成一条简报');
  assert(/^每日简报 · 2026-05-20$/.test(box[0].title), box[0].title);
  assert(box[0].body.includes('访问量（PV）：2'), box[0].body);
  assert(box[0].body.includes('独立访客（UV）：1'), box[0].body);
  assert(box[0].body.includes('聊天发起数：1'), box[0].body);
  assert(box[0].body.includes('待审评论：2 条'), box[0].body);
  assert(box[0].body.includes('待审课程申请：1 条'), box[0].body);
  const state1 = readJson(path.join(r4, 'data', 'agent', 'state', 'daily_brief.json'));
  assert.strictEqual(state1.lastBriefId, box[0].id);

  // 同一天再投一次事件：处理器跳过，不重复写发件箱
  INBOX.pushEvent(r4, { type: 'daily_brief', dedupeKey: 'brief:2' });
  sum = await AGENT.tick(r4, { now: NOW + 60e3 });
  assert.strictEqual(sum.claimed, 1);
  assert.strictEqual(sum.skipped, 1, '同一天第二次应 skipped');
  assert.strictEqual(OUTBOX.listOutbox(r4, { limit: 10 }).length, 1, '简报不能重复生成');
  assert.strictEqual(readJson(path.join(r4, 'data', 'agent', 'state', 'daily_brief.json')).lastBriefId, box[0].id);

  // ---- 6) 反重入 ----
  const r5 = tmpRoot('reentry');
  let release = null, entered = null;
  const gate = new Promise(r => { release = r; });
  const started = new Promise(r => { entered = r; });
  AGENT.registerHandler('slow_test', async () => { entered(); await gate; return { ok: true, result: { done: true } }; });
  INBOX.pushEvent(r5, { type: 'slow_test' });
  const p = AGENT.tick(r5);
  await started;
  const second = await AGENT.tick(r5);
  assert.deepStrictEqual(second, { skipped: true }, 'tick 执行中再次调用应直接跳过');
  release();
  const first = await p;
  assert.strictEqual(first.ok, 1);
  assert.strictEqual(first.skipped, 0);

  // ---- 7) 定时器到期转事件 ----
  const r6 = tmpRoot('timer');
  let seenType = null, seenId = null;
  AGENT.registerHandler('timer_unit', async (root, event) => { seenType = event.type; seenId = event.payload && event.payload.id; return { ok: true }; });
  const T0 = Date.now();
  TIMER.addTimer(r6, { id: 'timer_unit', kind: 'once', runAt: new Date(T0 + 1000).toISOString() });
  sum = await AGENT.tick(r6, { now: T0 + 2000 });
  assert.strictEqual(sum.ok, 1, '定时器事件应被处理：' + JSON.stringify(sum));
  assert.strictEqual(seenType, 'timer', '入队类型必须是 timer');
  assert.strictEqual(seenId, 'timer_unit');
  const doneFiles = fs.readdirSync(path.join(r6, 'data', 'agent', 'inbox', 'done'));
  assert.strictEqual(doneFiles.length, 1);
  assert.strictEqual(readJson(path.join(r6, 'data', 'agent', 'inbox', 'done', doneFiles[0])).type, 'timer');
  assert.strictEqual(TIMER.listTimers(r6)[0].done, true, '一次性定时器处理完应标记完成');

  // 启动轮询必须 unref，否则测试和 Ctrl-C 都退不出去
  const r7 = tmpRoot('start');
  const handle = AGENT.start(r7, { intervalMs: 60000 });
  assert.strictEqual(handle.hasRef(), false, '后台轮询定时器必须 unref');
  const bootTimer = TIMER.listTimers(r7).find(t => t.id === 'daily_brief');
  assert(bootTimer && bootTimer.kind === 'cron', '启动时没有 daily_brief 周期定时器');
  assert.deepStrictEqual(bootTimer.repeat, { dailyAt: '07:00' });
  clearInterval(handle);

  // ---- 端到端：三条管理员路由 + 手动 tick 的验收口径 ----
  const TMP = tmpRoot('e2e'), PORT = await freePort(), PASS = crypto.randomBytes(16).toString('hex');
  fs.mkdirSync(path.join(TMP, 'data', 'stats'), { recursive: true });
  const srv = spawn(process.execPath, [SERVER], {
    env: Object.assign({}, process.env, {
      ADMIN_PASSWORD: PASS, PORT: String(PORT),
      AGENT_ROOT: TMP, STATS_DIR: path.join(TMP, 'data', 'stats'),
      USERS_FILE: path.join(TMP, 'users.json'), LESSON_REQUESTS_FILE: path.join(TMP, 'lesson-requests.json'),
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

    assert.strictEqual((await req('/api/admin/agent/outbox')).status, 401);
    assert.strictEqual((await req('/api/admin/agent/status')).status, 401);
    assert.strictEqual((await req('/api/admin/agent/tick', { method: 'POST' })).status, 401);

    const login = await req('/api/login', { method: 'POST', body: { password: PASS } });
    assert.strictEqual(login.status, 200, '登录失败：' + JSON.stringify(login.body));
    const token = login.body.token;

    let r = await req('/api/admin/agent/status', { token });
    assert.strictEqual(r.status, 200);
    const daily = r.body.timers.find(t => t.id === 'daily_brief');
    assert(daily, '启动后必须有 daily_brief 定时器：' + JSON.stringify(r.body.timers));
    assert.strictEqual(daily.kind, 'cron');
    assert.deepStrictEqual(daily.repeat, { dailyAt: '07:00' });
    assert.strictEqual(r.body.outboxCount, 0);

    r = await req('/api/admin/agent/tick', { method: 'POST', token });
    assert.strictEqual(r.status, 200);
    assert(r.body.claimed >= 1, '第一次 tick 应领到简报事件：' + JSON.stringify(r.body));
    assert.strictEqual(r.body.ok, 1);
    assert.strictEqual(r.body.failed, 0);

    r = await req('/api/admin/agent/outbox', { token });
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.body.outbox.length, 1, '发件箱应有一条每日简报');
    assert(/^每日简报 · \d{4}-\d{2}-\d{2}$/.test(r.body.outbox[0].title), r.body.outbox[0].title);

    r = await req('/api/admin/agent/tick', { method: 'POST', token });
    assert.strictEqual(r.body.skipped, 1, '第二次 tick 应跳过简报：' + JSON.stringify(r.body));
    r = await req('/api/admin/agent/outbox', { token });
    assert.strictEqual(r.body.outbox.length, 1, '第二次 tick 不许重复生成简报');

    r = await req('/api/admin/agent/status', { token });
    assert.strictEqual(r.body.outboxCount, 1);
    assert(r.body.lastRuns.length >= 2, 'runs.jsonl 应至少有两行流水');

    console.log('ALL AGENT TESTS PASSED');
  } finally {
    srv.kill();
  }
})().catch(e => { console.error(e); process.exit(1); });
