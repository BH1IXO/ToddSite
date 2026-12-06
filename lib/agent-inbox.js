'use strict';
// 事件收件箱：接收事件和执行事件解耦。
// 每条事件一个 json 文件，落盘后才算收到；处理进程用 rename 抢占，
// 同一目录下 rename 只有一个能成功，单机不加锁也不会重复执行。
const fs = require('fs'), path = require('path'), crypto = require('crypto');

// 事件 id 只允许时间戳和随机 hex，防止调用方传 ../ 之类的东西
const ID_RE = /^[0-9]+-[a-f0-9]{8}$/;
const MAX_ATTEMPTS = 3;

function agentDir(root) { return path.join(root, 'data', 'agent'); }
function inboxDir(root) { return path.join(agentDir(root), 'inbox'); }
function doneDir(root) { return path.join(inboxDir(root), 'done'); }
function failedDir(root) { return path.join(inboxDir(root), 'failed'); }

// 所有要用到的目录都在这里建，进程第一次醒来就能工作
function ensure(root) {
  for (const d of [agentDir(root), inboxDir(root), doneDir(root), failedDir(root), path.join(agentDir(root), 'state')]) {
    try { fs.mkdirSync(d, { recursive: true }); } catch (e) {}
  }
}

function newId() { return Date.now() + '-' + crypto.randomBytes(4).toString('hex'); }

function readJson(file) {
  try { const o = JSON.parse(fs.readFileSync(file, 'utf-8')); return o && typeof o === 'object' && !Array.isArray(o) ? o : null; } catch (e) { return null; }
}

function writeJson(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n');
  fs.renameSync(tmp, file);
}

// 收件箱根目录下所有还没归档的事件文件（含正在处理的 .working）
function liveFiles(root) {
  ensure(root);
  try {
    return fs.readdirSync(inboxDir(root)).filter(f => f.endsWith('.json') || f.endsWith('.json.working'));
  } catch (e) { return []; }
}

function idOf(file) { return file.replace(/\.json(\.working)?$/, ''); }

function normalizeEvent(file, o) {
  return {
    id: idOf(file),
    type: String(o.type || ''),
    payload: o.payload === undefined ? null : o.payload,
    createdAt: o.createdAt || new Date(0).toISOString(),
    dedupeKey: o.dedupeKey || null,
    attempts: Number(o.attempts) || 0,
  };
}

// 投递一条事件。dedupeKey 命中未处理事件时返回 null，不重复入队。
function pushEvent(root, opts) {
  opts = opts || {};
  ensure(root);
  const type = String(opts.type || '');
  if (!type) throw new Error('事件类型不能为空');
  const dedupeKey = opts.dedupeKey == null ? null : String(opts.dedupeKey);

  if (dedupeKey) {
    for (const f of liveFiles(root)) {
      const o = readJson(path.join(inboxDir(root), f));
      if (o && o.dedupeKey && String(o.dedupeKey) === dedupeKey) return null;
    }
  }

  const id = newId();
  writeJson(path.join(inboxDir(root), id + '.json'), {
    id,
    type,
    payload: opts.payload === undefined ? null : opts.payload,
    createdAt: new Date().toISOString(),
    dedupeKey,
    attempts: 0,
  });
  return id;
}

// 待处理事件，按时间升序。读坏的文件跳过，不让一条脏数据堵住整个收件箱。
function listPending(root) {
  const out = [];
  for (const f of liveFiles(root)) {
    if (!f.endsWith('.json')) continue;
    const o = readJson(path.join(inboxDir(root), f));
    if (o) out.push(normalizeEvent(f, o));
  }
  out.sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)) || a.id.localeCompare(b.id));
  return out;
}

// 抢占：把 xxx.json 改名成 xxx.json.working。
// 第二个调用拿不到源文件，rename 抛 ENOENT，就算抢失败。
function claimEvent(root, id) {
  id = String(id || '');
  if (!ID_RE.test(id)) return null;
  const src = path.join(inboxDir(root), id + '.json');
  const dst = path.join(inboxDir(root), id + '.json.working');
  try { fs.renameSync(src, dst); } catch (e) { return null; }
  const o = readJson(dst);
  if (!o) { try { fs.renameSync(dst, src); } catch (e) {} return null; }
  return normalizeEvent(id + '.json', o);
}

// 运行流水：一行一次运行，包含成功和最终失败
function appendRun(root, row) {
  try {
    fs.mkdirSync(agentDir(root), { recursive: true });
    fs.appendFileSync(path.join(agentDir(root), 'runs.jsonl'), JSON.stringify(Object.assign({ at: new Date().toISOString() }, row)) + '\n');
  } catch (e) {}
}

// 成功：移到 done/，同时记一行流水
function finishEvent(root, id, opts) {
  opts = opts || {};
  const working = path.join(inboxDir(root), id + '.json.working');
  const o = readJson(working);
  if (!o) return false;
  const ok = opts.ok !== false;
  appendRun(root, {
    id: String(id),
    type: String(o.type || ''),
    ok,
    result: opts.result === undefined ? null : opts.result,
  });
  try { fs.renameSync(working, path.join(doneDir(root), id + '.json')); } catch (e) { return false; }
  return true;
}

// 失败：回到待处理。累计 3 次后移进 failed/，不再重试。
function failEvent(root, id, err) {
  const working = path.join(inboxDir(root), id + '.json.working');
  const o = readJson(working);
  if (!o) return null;
  const attempts = (Number(o.attempts) || 0) + 1;
  o.attempts = attempts;
  o.lastError = err instanceof Error ? err.message : String(err || '');
  o.lastErrorAt = new Date().toISOString();

  if (attempts >= MAX_ATTEMPTS) {
    try { writeJson(working, o); } catch (e) {}
    try { fs.renameSync(working, path.join(failedDir(root), id + '.json')); } catch (e) { return null; }
    appendRun(root, { id: String(id), type: String(o.type || ''), ok: false, attempts, error: o.lastError, failed: true });
    return attempts;
  }

  // 先写回待处理文件，再删掉 working，保证任何一步崩溃都还有一份能重试的副本
  try {
    writeJson(path.join(inboxDir(root), id + '.json'), o);
    fs.unlinkSync(working);
  } catch (e) { return null; }
  return attempts;
}

// 最近 limit 条运行流水，新的在前
function listRuns(root, limit) {
  limit = Math.max(1, Math.min(200, parseInt(limit, 10) || 10));
  let txt = '';
  try { txt = fs.readFileSync(path.join(agentDir(root), 'runs.jsonl'), 'utf-8'); } catch (e) { return []; }
  const rows = [];
  for (const line of txt.split('\n')) {
    if (!line.trim()) continue;
    try { const x = JSON.parse(line); if (x && typeof x === 'object') rows.push(x); } catch (e) {}
  }
  return rows.slice(-limit).reverse();
}

module.exports = {
  MAX_ATTEMPTS,
  ensure,
  pushEvent,
  listPending,
  claimEvent,
  finishEvent,
  failEvent,
  listRuns,
};
