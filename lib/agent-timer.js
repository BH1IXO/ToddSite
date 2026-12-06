'use strict';
// 定时器表：定时器到期不直接跑任务，而是转成一条收件箱事件。
// 这样定时任务和外部事件走同一条执行链路，只需要维护一套启动逻辑。
const fs = require('fs'), path = require('path');

const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const DAILY_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

function fileOf(root) { return path.join(root, 'data', 'agent', 'timers.json'); }

function ensure(root) {
  try { fs.mkdirSync(path.join(root, 'data', 'agent'), { recursive: true }); } catch (e) {}
}

function nowMs(now) {
  if (now instanceof Date) return now.getTime();
  if (typeof now === 'number' && Number.isFinite(now)) return now;
  const t = Date.parse(now);
  return Number.isFinite(t) ? t : Date.now();
}

function load(root) {
  ensure(root);
  let o = null;
  try { o = JSON.parse(fs.readFileSync(fileOf(root), 'utf-8')); } catch (e) {}
  if (!o || typeof o !== 'object' || Array.isArray(o)) o = {};
  return { timers: Array.isArray(o.timers) ? o.timers : [] };
}

function save(root, db) {
  ensure(root);
  const f = fileOf(root), tmp = f + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify({ timers: db.timers }, null, 2) + '\n');
  fs.renameSync(tmp, f);
}

// 校验重复规则：只支持简单的按分钟间隔或每天固定时刻，不实现完整 cron 解析
function normRepeat(repeat) {
  if (!repeat || typeof repeat !== 'object' || Array.isArray(repeat)) return null;
  if (repeat.everyMinutes != null) {
    const n = Number(repeat.everyMinutes);
    if (!Number.isFinite(n) || n <= 0) throw new Error('repeat.everyMinutes 必须是正数');
    return { everyMinutes: Math.round(n) };
  }
  if (repeat.dailyAt != null) {
    const s = String(repeat.dailyAt);
    if (!DAILY_RE.test(s)) throw new Error('repeat.dailyAt 必须是 HH:MM');
    return { dailyAt: s };
  }
  return null;
}

// 纯函数：给定时器和当前时间，算出下一次到期时间（严格晚于 now）。
// cron 用天重复时跨日期推进；按分钟重复时从 runAt 起累加，错过多次也只推进到一个未来时刻。
function nextRunAt(timer, now) {
  timer = timer || {};
  const t = nowMs(now), repeat = timer.repeat || {};

  if (repeat.everyMinutes != null) {
    const mins = Math.round(Number(repeat.everyMinutes));
    if (!(mins > 0)) return null;
    const iv = mins * 60e3;
    let base = Date.parse(timer.runAt);
    if (!Number.isFinite(base)) base = t;
    if (base > t) return new Date(base).toISOString();
    const steps = Math.floor((t - base) / iv) + 1;
    return new Date(base + steps * iv).toISOString();
  }

  if (repeat.dailyAt != null && DAILY_RE.test(String(repeat.dailyAt))) {
    const m = DAILY_RE.exec(String(repeat.dailyAt));
    // 按本地时区算「每天 HH:MM」，部署在哪个时区就按哪个时区醒
    const d = new Date(t);
    d.setHours(parseInt(m[1], 10), parseInt(m[2], 10), 0, 0);
    if (d.getTime() <= t) d.setDate(d.getDate() + 1);
    return d.toISOString();
  }

  if (timer.kind === 'once') {
    const at = Date.parse(timer.runAt);
    return Number.isFinite(at) ? new Date(at).toISOString() : null;
  }
  return null;
}

// 新增或按 id 更新一条定时器。同一个 id 重复调用是幂等的，方便启动时兜底。
function addTimer(root, opts) {
  opts = opts || {};
  const id = String(opts.id || '');
  if (!ID_RE.test(id)) throw new Error('定时器 id 只能包含字母、数字、下划线和连字符');
  const kind = opts.kind === 'cron' ? 'cron' : 'once';
  const repeat = kind === 'cron' ? normRepeat(opts.repeat) : null;
  if (kind === 'cron' && !repeat) throw new Error('cron 定时器必须给 repeat.everyMinutes 或 repeat.dailyAt');

  let runAt = opts.runAt ? new Date(opts.runAt).toISOString() : null;
  if (!runAt) runAt = nextRunAt({ kind, repeat, runAt: null }, Date.now());
  if (!runAt) throw new Error('无法确定 runAt');

  const timer = {
    id, kind, runAt, repeat,
    payload: opts.payload === undefined ? null : opts.payload,
    done: false,
    createdAt: new Date().toISOString(),
  };

  const db = load(root), i = db.timers.findIndex(x => x.id === id);
  if (i >= 0) db.timers[i] = Object.assign({}, db.timers[i], timer); else db.timers.push(timer);
  save(root, db);
  return timer;
}

function listTimers(root) {
  return load(root).timers.map(x => Object.assign({}, x));
}

// 到期且未完成的定时器
function dueTimers(root, now) {
  const t = nowMs(now);
  return listTimers(root).filter(x => !x.done && Number.isFinite(Date.parse(x.runAt)) && Date.parse(x.runAt) <= t);
}

// 推进：一次性定时器标记完成；cron 把 runAt 推到下一次到期时间
function advanceTimer(root, timer, now) {
  const db = load(root), i = db.timers.findIndex(x => x.id === timer.id);
  if (i < 0) return null;
  const cur = db.timers[i], t = nowMs(now);
  if (cur.kind === 'once') {
    cur.done = true;
    cur.finishedAt = new Date(t).toISOString();
  } else {
    const next = nextRunAt(cur, t);
    if (!next) throw new Error('定时器 ' + cur.id + ' 无法计算下一次时间');
    cur.runAt = next;
    cur.lastRunAt = new Date(t).toISOString();
  }
  db.timers[i] = cur;
  save(root, db);
  return Object.assign({}, cur);
}

module.exports = { ID_RE, addTimer, listTimers, dueTimers, advanceTimer, nextRunAt };
