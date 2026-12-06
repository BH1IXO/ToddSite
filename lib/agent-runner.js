'use strict';
// 运行器：醒来 → 到期定时器转事件 → 领事件 → 干活 → 写回状态 / 发件箱。
// 同一时刻只允许一轮 tick 在跑；第二个调用直接返回 skipped，避免同一收件箱被重复消费。
const fs = require('fs'), path = require('path');
const INBOX = require('./agent-inbox');
const TIMER = require('./agent-timer');
const OUTBOX = require('./agent-outbox');

const handlers = new Map();
let running = false;

function registerHandler(type, fn) {
  const t = String(type || '');
  if (!t) throw new Error('处理器类型不能为空');
  if (typeof fn !== 'function') throw new Error('处理器必须是函数');
  handlers.set(t, fn);
}

function toMs(now) {
  if (now instanceof Date) return now.getTime();
  if (typeof now === 'number' && Number.isFinite(now)) return now;
  const t = Date.parse(now);
  return Number.isFinite(t) ? t : Date.now();
}

const pad2 = n => String(n).padStart(2, '0');

// 按本地时区取日期，和「每天 07:00」的定时器口径一致
function dayKey(ms) {
  const d = new Date(ms);
  return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate());
}

function readJson(file, fallback) {
  try { const o = JSON.parse(fs.readFileSync(file, 'utf-8')); return o == null ? fallback : o; } catch (e) { return fallback; }
}

function writeJson(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n');
  fs.renameSync(tmp, file);
}

// 最近 24 小时直接读底层 jsonl，不绕 HTTP，也不依赖当天自然日。
// 窗口内一条事件都没有时返回 null，简报写「暂无数据」，不拿 0 冒充。
function statsLast24h(root, now) {
  const dir = path.join(root, 'data', 'stats'), cutoff = now - 24 * 3600e3;
  let files = [];
  try { files = fs.readdirSync(dir).filter(f => f.endsWith('.jsonl')); } catch (e) { return null; }
  let pv = 0, chats = 0, seen = false;
  const uv = new Set(), chatUv = new Set();
  for (const f of files) {
    let txt = '';
    try { txt = fs.readFileSync(path.join(dir, f), 'utf-8'); } catch (e) { continue; }
    for (const line of txt.split('\n')) {
      if (!line.trim()) continue;
      let e = null;
      try { e = JSON.parse(line); } catch (x) { continue; }
      if (!e || !(Number(e.t) >= cutoff)) continue;
      seen = true;
      if (e.k === 'pv') { pv++; if (e.v) uv.add(String(e.v)); }
      else if (e.k === 'chat') { chats++; if (e.v) chatUv.add(String(e.v)); }
    }
  }
  return seen ? { pv, uv: uv.size, chats, chatUv: chatUv.size } : null;
}

// 读底层数据文件数待办；文件不存在或坏了返回 null，简报写「暂无数据」。
// listKey 为 null 表示文件本身是数组。
function countPending(root, relPath, listKey, status) {
  const file = path.join(root, relPath);
  if (!fs.existsSync(file)) return null;
  const o = readJson(file, null);
  if (o == null) return null;
  const list = listKey ? (o && Array.isArray(o[listKey]) ? o[listKey] : null) : (Array.isArray(o) ? o : null);
  if (!list) return null;
  return list.filter(x => x && x.status === status).length;
}

const STATE_FILE = 'daily_brief.json';
const statePath = root => path.join(root, 'data', 'agent', 'state', STATE_FILE);

function fmtCount(v, unit) {
  if (v == null) return '暂无数据';
  return String(v) + (unit || '');
}

// 每日简报：只报事实数字，不写建议、不猜原因
async function dailyBrief(root, event, ctx) {
  const now = toMs(ctx && ctx.now);
  const today = dayKey(now);
  const state = readJson(statePath(root), {});
  // 一天只跑一次：同一本地日期已经跑过就跳过，事件仍然算处理成功
  if (state && state.lastRunAt && dayKey(Date.parse(state.lastRunAt)) === today) {
    return { ok: true, skipped: true, result: { reason: '今天已经生成过简报', lastRunAt: state.lastRunAt } };
  }

  const stats = statsLast24h(root, now);
  const comments = countPending(root, path.join('data', 'comments.json'), null, 'pending');
  const requests = countPending(root, path.join('data', 'lesson-requests.json'), 'requests', 'pending');
  const outboxBefore = OUTBOX.listOutbox(root, { limit: 1000 }).length;

  const lines = [
    '统计窗口：截至 ' + dayKey(now) + ' ' + pad2(new Date(now).getHours()) + ':' + pad2(new Date(now).getMinutes()) + ' 的最近 24 小时',
    '访问量（PV）：' + fmtCount(stats && stats.pv),
    '独立访客（UV）：' + fmtCount(stats && stats.uv),
    '聊天发起数：' + fmtCount(stats && stats.chats),
    '待审评论：' + fmtCount(comments, ' 条'),
    '待审课程申请：' + fmtCount(requests, ' 条'),
    '发件箱待发：' + outboxBefore + ' 条（不含本条）',
  ];

  const id = OUTBOX.enqueue(root, {
    title: '每日简报 · ' + today,
    body: lines.join('\n'),
    kind: 'daily_brief',
    severity: 'info',
  });

  writeJson(statePath(root), {
    lastRunAt: new Date(now).toISOString(),
    lastBriefId: id,
    lastSummary: { stats, comments, requests, outboxBefore },
  });

  return { ok: true, result: { outboxId: id, stats, comments, requests, outboxBefore } };
}

registerHandler('daily_brief', dailyBrief);

// 定时器统一以 type:'timer' 入队，这里再按 timer.id 找到真正的业务处理器
registerHandler('timer', async (root, event, ctx) => {
  const t = event && event.payload;
  const id = String((t && t.id) || '');
  if (!id || id === 'timer') throw new Error('定时器事件缺少有效的 id');
  const fn = handlers.get(id);
  if (!fn) throw new Error('没有对应定时器的处理器：' + id);
  return fn(root, event, ctx);
});

// 跑一轮。opts.now 便于测试固定时间；opts 不参与业务逻辑。
async function tick(root, opts) {
  if (running) return { skipped: true };
  running = true;
  const now = toMs(opts && opts.now);
  let claimed = 0, ok = 0, failed = 0, skipped = 0;
  const results = [];
  try {
    INBOX.ensure(root);

    // 1) 到期定时器转换成事件，再推进下一次时间
    for (const t of TIMER.dueTimers(root, now)) {
      try {
        INBOX.pushEvent(root, { type: 'timer', payload: t, dedupeKey: 'timer:' + t.id + ':' + t.runAt });
        TIMER.advanceTimer(root, t, now);
      } catch (e) {
        failed++;
        results.push({ kind: 'timer', id: t.id, ok: false, error: e.message });
      }
    }

    // 2) 逐条领事件并分派
    for (const pending of INBOX.listPending(root)) {
      const event = INBOX.claimEvent(root, pending.id);
      if (!event) continue; // 已经被别的执行体领走
      claimed++;
      const fn = handlers.get(event.type);
      if (!fn) {
        failed++;
        INBOX.failEvent(root, event.id, new Error('没有注册的事件类型：' + event.type));
        results.push({ id: event.id, type: event.type, ok: false, error: '没有注册的事件类型' });
        continue;
      }
      try {
        const r = await fn(root, event, { now });
        if (r && r.ok !== false) {
          ok++;
          if (r.skipped) skipped++;
          INBOX.finishEvent(root, event.id, { ok: true, result: r.result === undefined ? null : r.result });
          results.push({ id: event.id, type: event.type, ok: true, skipped: !!r.skipped, result: r.result === undefined ? null : r.result });
        } else {
          failed++;
          const msg = String((r && r.error) || '处理器返回失败');
          INBOX.failEvent(root, event.id, new Error(msg));
          results.push({ id: event.id, type: event.type, ok: false, error: msg });
        }
      } catch (e) {
        failed++;
        INBOX.failEvent(root, event.id, e);
        results.push({ id: event.id, type: event.type, ok: false, error: e.message });
      }
    }

    return { claimed, ok, failed, skipped, results };
  } finally {
    running = false;
  }
}

// 启动后台轮询。定时器必须 unref，否则测试进程和 Ctrl-C 都退不出去。
function start(root, opts) {
  opts = opts || {};
  const intervalMs = parseInt(opts.intervalMs, 10) > 0 ? parseInt(opts.intervalMs, 10) : 60000;
  const now = toMs(opts.now);

  // 首次启动兜底：没有 daily_brief 的周期定时器就补一条，明天 07:00 第一次到期
  const timers = TIMER.listTimers(root);
  if (!timers.some(t => t.id === 'daily_brief' && t.kind === 'cron')) {
    const repeat = { dailyAt: '07:00' };
    TIMER.addTimer(root, {
      id: 'daily_brief',
      kind: 'cron',
      repeat,
      runAt: TIMER.nextRunAt({ kind: 'cron', repeat }, now),
    });
  }

  const h = setInterval(() => {
    tick(root).catch(e => console.warn('[agent] tick 失败：' + e.message));
  }, intervalMs);
  if (h && typeof h.unref === 'function') h.unref();
  return h;
}

module.exports = {
  registerHandler,
  handlers,
  dayKey,
  statsLast24h,
  countPending,
  dailyBrief,
  tick,
  start,
};
