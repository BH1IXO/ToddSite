'use strict';
// 发件箱：消息先落盘入队，再由后台页面读取展示。
// 这一版不接任何外部通道，投递失败也就不存在，消息只会停在 outbox/ 等人工处理。
const fs = require('fs'), path = require('path'), crypto = require('crypto');

const SEVERITIES = ['info', 'warn', 'alert'];

function agentDir(root) { return path.join(root, 'data', 'agent'); }
function outboxDir(root) { return path.join(agentDir(root), 'outbox'); }
function sentDir(root) { return path.join(agentDir(root), 'sent'); }

function ensure(root) {
  for (const d of [agentDir(root), outboxDir(root), sentDir(root)]) {
    try { fs.mkdirSync(d, { recursive: true }); } catch (e) {}
  }
}

function newId() { return Date.now() + '-' + crypto.randomBytes(4).toString('hex'); }

function readJson(file) {
  try { const o = JSON.parse(fs.readFileSync(file, 'utf-8')); return o && typeof o === 'object' && !Array.isArray(o) ? o : null; } catch (e) { return null; }
}

function writeJson(file, obj) {
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n');
  fs.renameSync(tmp, file);
}

// 目录里的消息，新的在前
function readDir(dir, limit) {
  limit = Math.max(1, Math.min(1000, parseInt(limit, 10) || 50));
  let files = [];
  try { files = fs.readdirSync(dir).filter(f => f.endsWith('.json')); } catch (e) { return []; }
  const rows = [];
  for (const f of files) {
    const o = readJson(path.join(dir, f));
    if (o) rows.push(o);
  }
  rows.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)) || String(b.id).localeCompare(String(a.id)));
  return rows.slice(0, limit);
}

function normalize(o) {
  return {
    id: String(o.id || ''),
    title: String(o.title || ''),
    body: String(o.body || ''),
    kind: String(o.kind || 'note'),
    severity: SEVERITIES.indexOf(o.severity) >= 0 ? o.severity : 'info',
    createdAt: o.createdAt || new Date(0).toISOString(),
    status: o.status || 'pending',
  };
}

function enqueue(root, opts) {
  opts = opts || {};
  ensure(root);
  const id = newId();
  const msg = {
    id,
    title: String(opts.title || '（无标题）'),
    body: String(opts.body || ''),
    kind: String(opts.kind || 'note'),
    severity: SEVERITIES.indexOf(opts.severity) >= 0 ? opts.severity : 'info',
    createdAt: new Date().toISOString(),
    status: 'pending',
  };
  writeJson(path.join(outboxDir(root), id + '.json'), msg);
  return id;
}

function listOutbox(root, opts) {
  ensure(root);
  return readDir(outboxDir(root), opts && opts.limit).map(normalize);
}

function listSent(root, opts) {
  ensure(root);
  return readDir(sentDir(root), opts && opts.limit).map(normalize);
}

// 标记已发送：写入 sent/ 后删除 outbox/ 里的原件。
// 先写后删，任何一步中断都还能在发件箱里看到这条消息。
function markSent(root, id) {
  id = String(id || '');
  if (!/^[0-9]+-[a-f0-9]{8}$/.test(id)) return false;
  const src = path.join(outboxDir(root), id + '.json');
  const o = readJson(src);
  if (!o) return false;
  o.status = 'sent';
  o.sentAt = new Date().toISOString();
  try {
    ensure(root);
    writeJson(path.join(sentDir(root), id + '.json'), o);
    fs.unlinkSync(src);
  } catch (e) { return false; }
  return true;
}

module.exports = { SEVERITIES, ensure, enqueue, listOutbox, markSent, listSent };
