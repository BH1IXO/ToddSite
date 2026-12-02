'use strict';
// 全文阅读开通：作者在后台给某个人生成一个专属链接，对方打开链接、点一下按钮，这台设备就能读全文。
// - 链接 = /read/<开通id>.<签名>，签名由服务端密钥算出，不用另存；同一条开通记录随时能在后台再复制一次。
// - 每条开通记录有设备上限（默认 3 台），防止链接被转发后无限使用；换设备可在后台"清空设备"。
// - 停用后，已经打开过的设备也立刻读不了（每次请求都对照记录校验，不只看签名）。
// - 设备凭证存在 cookie ra 里：<开通id>.<设备id>.<签名>，一个浏览器可以同时带多条（用 ~ 分隔）。
const fs = require('fs'), path = require('path'), crypto = require('crypto');

const COOKIE = 'ra';
const GID_RE = /^[a-f0-9]{10}$/, DID_RE = /^[a-f0-9]{10}$/, SIG_RE = /^[A-Za-z0-9_-]{22}$/;
const MAX_ENTRIES = 8; // 一个浏览器最多同时记住几条开通

function create(opts) {
  const file = opts.file, secret = opts.secret;
  const sign = s => crypto.createHmac('sha256', secret).update('course-access:' + s).digest('base64url').slice(0, 22);
  const same = (a, b) => { a = Buffer.from(String(a)); b = Buffer.from(String(b)); return a.length === b.length && crypto.timingSafeEqual(a, b); };

  // 记录整份放内存，改动时原子写盘；单进程部署（pm2 单实例），不需要锁
  let db = null;
  const load = () => {
    if (db) return db;
    try { const o = JSON.parse(fs.readFileSync(file, 'utf-8')); db = { grants: Array.isArray(o.grants) ? o.grants : [] }; } catch (e) { db = { grants: [] }; }
    return db;
  };
  const save = () => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file + '.tmp', JSON.stringify(db, null, 2), { mode: 0o600 });
    fs.renameSync(file + '.tmp', file);
  };
  const byId = id => load().grants.find(g => g.id === id) || null;

  const linkToken = g => g.id + '.' + sign('grant:' + g.id);
  function fromLink(tok) {
    const m = /^([a-f0-9]{10})\.([A-Za-z0-9_-]{22})$/.exec(String(tok || ''));
    if (!m || !same(m[2], sign('grant:' + m[1]))) return null;
    return byId(m[1]);
  }

  // cookie 里的每一条：校验签名后返回 {gid, did}
  function entries(val) {
    return String(val || '').split('~').map(s => {
      const p = s.split('.');
      if (p.length !== 3 || !GID_RE.test(p[0]) || !DID_RE.test(p[1]) || !SIG_RE.test(p[2])) return null;
      return same(p[2], sign('device:' + p[0] + '.' + p[1])) ? { gid: p[0], did: p[1] } : null;
    }).filter(Boolean);
  }
  const live = (g, did) => g && !g.revokedAt && (g.devices || []).some(d => d.id === did);
  // 这个浏览器能不能读某门课的全文
  function canRead(cookieVal, courseId) {
    return entries(cookieVal).some(e => { const g = byId(e.gid); return live(g, e.did) && (g.course === '*' || g.course === courseId); });
  }
  // 这个浏览器是否已经用这条开通激活过
  const activeOn = (cookieVal, g) => entries(cookieVal).some(e => e.gid === g.id && live(g, e.did));

  // 在当前设备上激活：返回新的 cookie 值（保留浏览器里其他仍有效的条目）
  function activate(g, cookieVal, ua) {
    if (!g || g.revokedAt) return { ok: false, reason: 'revoked' };
    if (activeOn(cookieVal, g)) return { ok: true, cookie: String(cookieVal) };
    g.devices = g.devices || [];
    if (g.devices.length >= g.max) return { ok: false, reason: 'full' };
    const did = crypto.randomBytes(5).toString('hex');
    g.devices.push({ id: did, at: new Date().toISOString(), ua: String(ua || '').slice(0, 120) });
    save();
    const keep = entries(cookieVal).filter(e => e.gid !== g.id && live(byId(e.gid), e.did)).map(e => e.gid + '.' + e.did + '.' + sign('device:' + e.gid + '.' + e.did));
    const val = keep.concat(g.id + '.' + did + '.' + sign('device:' + g.id + '.' + did)).slice(-MAX_ENTRIES).join('~');
    return { ok: true, cookie: val };
  }

  // ---- 后台 ----
  function add(o) {
    const note = String(o.note || '').trim().slice(0, 60);
    if (!note) throw new Error('请写一下这是给谁开的（比如对方的微信昵称）');
    const max = Math.max(1, Math.min(10, parseInt(o.max, 10) || 3));
    let id; do { id = crypto.randomBytes(5).toString('hex'); } while (byId(id));
    const g = { id, note, course: String(o.course || '*'), max, createdAt: new Date().toISOString(), devices: [] };
    load().grants.push(g); save();
    return g;
  }
  function update(id, action) {
    const g = byId(id);
    if (!g) return null;
    if (action === 'revoke') g.revokedAt = new Date().toISOString();
    else if (action === 'restore') delete g.revokedAt;
    else if (action === 'reset') g.devices = [];
    else if (action === 'delete') db.grants = db.grants.filter(x => x !== g);
    else throw new Error('action 只能是 revoke、restore、reset、delete');
    save();
    return g;
  }
  const list = () => load().grants.slice().reverse();

  return { COOKIE, canRead, fromLink, linkToken, activeOn, activate, add, update, list, byId };
}

module.exports = { create, COOKIE };
