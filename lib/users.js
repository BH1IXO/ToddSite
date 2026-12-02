'use strict';
// 读者账号：手机号 + 密码注册登录，注册时手机号和微信号都必填。数据在 data/users.json（不进仓库、不随部署覆盖）。
// - 密码用 scrypt 加盐存：scrypt$N$r$p$<盐>$<哈希>，盐每人随机 16 字节。
// - 登录状态放在 HttpOnly cookie（us）里：<用户id>.<到期时间>.<签名>，签名由服务端密钥算出，不用另存会话表，
//   服务重启、重新部署后登录状态还在。签名里带用户的 sv（会话版本号），改密码等场合把 sv 加一就能让旧 cookie 全部失效。
// - 预留 wechatOpenId 字段：以后接微信网页授权登录时，用 openid 找到/绑定账号。
const fs = require('fs'), path = require('path'), crypto = require('crypto');

const COOKIE = 'us';
const TTL_MS = 30 * 86400e3;
const SCRYPT = { N: 16384, r: 8, p: 1, len: 64 };
const PHONE_RE = /^1[3-9][0-9]{9}$/;
const UID_RE = /^[a-f0-9]{12}$/;

const scrypt = (pw, salt, o) => new Promise((ok, no) => crypto.scrypt(pw, salt, o.len, { N: o.N, r: o.r, p: o.p, maxmem: 64 * 1024 * 1024 }, (e, k) => (e ? no(e) : ok(k))));
async function hashPassword(pw) {
  const salt = crypto.randomBytes(16), k = await scrypt(String(pw), salt, SCRYPT);
  return ['scrypt', SCRYPT.N, SCRYPT.r, SCRYPT.p, salt.toString('base64'), k.toString('base64')].join('$');
}
async function verifyPassword(pw, stored) {
  const p = String(stored || '').split('$');
  if (p.length !== 6 || p[0] !== 'scrypt') return false;
  const want = Buffer.from(p[5], 'base64');
  const got = await scrypt(String(pw), Buffer.from(p[4], 'base64'), { N: +p[1], r: +p[2], p: +p[3], len: want.length });
  return got.length === want.length && crypto.timingSafeEqual(got, want);
}

// 手机号：去掉空格、短横线和 +86 前缀
const normPhone = s => String(s || '').replace(/[\s-]/g, '').replace(/^(\+?86)(?=1\d{10}$)/, '');
const maskPhone = s => (PHONE_RE.test(s) ? s.slice(0, 3) + '****' + s.slice(7) : String(s || ''));
// 微信号：保留前 2 后 2，中间用 * 补齐（总长度不变）；不足 6 位的整串打 *。
// 不按固定位数打码，否则不同长度会撞成同一个显示值，反而看不出是哪一条。
const maskWechat = s => {
  s = String(s || '');
  if (!s) return '';
  return s.length < 6 ? '*'.repeat(s.length) : s.slice(0, 2) + '*'.repeat(s.length - 4) + s.slice(-2);
};

function create(opts) {
  const file = opts.file, secret = opts.secret, now = opts.now || (() => Date.now());
  // REVIEWER_PHONE 指定的人自动成为审批员（role='admin'）：已注册的在启动时补上，还没注册的等注册那一刻带上。
  // 角色只有 'admin' | 'reviewer'，普通读者没有 role 字段。
  const reviewerPhone = opts.reviewerPhone ? normPhone(opts.reviewerPhone) : '';
  if (reviewerPhone && !PHONE_RE.test(reviewerPhone)) console.warn('[users] REVIEWER_PHONE 不是 11 位手机号，已忽略');
  const grantReviewer = () => {
    if (!reviewerPhone || !PHONE_RE.test(reviewerPhone)) return;
    const u = load().users.find(x => x.phone === reviewerPhone);
    if (u && u.role !== 'admin') { u.role = 'admin'; save(); }
  };

  const sign = s => crypto.createHmac('sha256', secret).update('user-session:' + s).digest('base64url').slice(0, 22);
  const same = (a, b) => { a = Buffer.from(String(a)); b = Buffer.from(String(b)); return a.length === b.length && crypto.timingSafeEqual(a, b); };

  // 整份放内存，改动时原子写盘；单进程部署（pm2 单实例），不需要锁
  let db = null;
  const load = () => {
    if (db) return db;
    try { const o = JSON.parse(fs.readFileSync(file, 'utf-8')); db = { users: Array.isArray(o.users) ? o.users : [] }; } catch (e) { db = { users: [] }; }
    return db;
  };
  const save = () => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file + '.tmp', JSON.stringify(db, null, 2), { mode: 0o600 });
    fs.renameSync(file + '.tmp', file);
  };
  const byId = id => load().users.find(u => u.id === id) || null;
  const byPhone = phone => load().users.find(u => u.phone === phone) || null;
  // 手机号不存在时也跑一遍 scrypt，响应时间不泄露"这个号注册过没有"
  let dummy = null;
  const dummyHash = async () => dummy || (dummy = await hashPassword(crypto.randomBytes(16).toString('hex')));

  function check(o) {
    const phone = normPhone(o.phone), wechat = String(o.wechat || '').trim(), pw = typeof o.password === 'string' ? o.password : '';
    if (!PHONE_RE.test(phone)) return { error: '请填写 11 位手机号' };
    if (!wechat) return { error: '请填写微信号，方便作者联系你' };
    if (wechat.length > 40 || /[\s<>"'`]/.test(wechat)) return { error: '微信号格式不对' };
    if (pw.length < 8) return { error: '密码至少 8 位' };
    if (pw.length > 128) return { error: '密码太长了' };
    return { phone, wechat, pw };
  }

  async function register(o) {
    const c = check(o || {});
    if (c.error) return { ok: false, error: c.error };
    if (byPhone(c.phone)) return { ok: false, error: '这个手机号已经注册过，请直接登录', code: 'exists' };
    const pw = await hashPassword(c.pw);
    if (byPhone(c.phone)) return { ok: false, error: '这个手机号已经注册过，请直接登录', code: 'exists' }; // 哈希期间可能被并发注册
    let id; do { id = crypto.randomBytes(6).toString('hex'); } while (byId(id));
    const u = { id, phone: c.phone, wechat: c.wechat, pw, sv: 0, createdAt: new Date(now()).toISOString(), lastLoginAt: new Date(now()).toISOString() };
    if (reviewerPhone && c.phone === reviewerPhone) u.role = 'admin';
    load().users.push(u); save();
    return { ok: true, user: u };
  }

  async function login(phone, password) {
    const u = byPhone(normPhone(phone)), pw = typeof password === 'string' ? password : '';
    const good = await verifyPassword(pw, u ? u.pw : await dummyHash());
    if (!u || !good || !pw) return { ok: false };
    u.lastLoginAt = new Date(now()).toISOString(); save();
    return { ok: true, user: u };
  }

  // ---- 登录 cookie ----
  function issue(u) {
    const exp = Math.floor((now() + TTL_MS) / 1000).toString(36);
    return u.id + '.' + exp + '.' + sign(u.id + '.' + exp + '.' + (u.sv || 0));
  }
  function fromCookie(val) {
    const p = String(val || '').split('.');
    if (p.length !== 3 || !UID_RE.test(p[0]) || !/^[a-z0-9]{1,10}$/.test(p[1])) return null;
    if (parseInt(p[1], 36) * 1000 <= now()) return null;
    const u = byId(p[0]);
    return u && same(p[2], sign(p[0] + '.' + p[1] + '.' + (u.sv || 0))) ? u : null;
  }

  // 对外展示的用户信息。第二个参数 self=true 表示"本人看自己的账号"（/api/user/me、登录/注册响应），
  // 这时微信号返回完整值；别人看一律脱敏。手机号不区分，任何场合都只给脱敏值。
  // 任何新增的对外接口都必须走 pub()，不要在别处直接拼 u.wechat，否则容易漏出明文。
  const pub = (u, self) => (u ? { id: u.id, phone: maskPhone(u.phone), wechat: self ? u.wechat : maskWechat(u.wechat) } : null);
  const list = () => load().users.slice();

  grantReviewer();

  return { COOKIE, TTL_MS, register, login, issue, fromCookie, byId, pub, list };
}

module.exports = { create, COOKIE, hashPassword, verifyPassword, normPhone, maskPhone, maskWechat, PHONE_RE };
