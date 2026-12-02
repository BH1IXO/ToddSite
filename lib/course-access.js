'use strict';
// 全文阅读授权，按"讲"开：读者登录后在锁住的讲次底部点申请按钮，就提交一条阅读申请（用户 + 课程 + 第几讲 + 申请时间）；
// 作者在后台 /admin 的申请列表里同意或拒绝。同意后这位读者只能读这一讲的全文，同一门课的其他讲仍然锁着。
// - 授权跟着账号走（登录 cookie 见 lib/users.js），不再跟设备走，换手机登录同一个账号照样能读。
// - 每次请求都对照记录现查（course + lesson 两个字段都要对上），后台改成拒绝后立刻读不了。
// - 记录在 data/lesson-requests.json（不进仓库、不随部署覆盖）。同一人同一讲只有一条记录，被拒后可以再申请（回到待处理）。
const fs = require('fs'), path = require('path'), crypto = require('crypto');

const STATUS = ['pending', 'approved', 'rejected'];
const ID_RE = /^[a-f0-9]{10}$/;

function create(opts) {
  const file = opts.file, now = opts.now || (() => Date.now());

  let db = null;
  const load = () => {
    if (db) return db;
    try { const o = JSON.parse(fs.readFileSync(file, 'utf-8')); db = { requests: Array.isArray(o.requests) ? o.requests : [] }; } catch (e) { db = { requests: [] }; }
    return db;
  };
  const save = () => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file + '.tmp', JSON.stringify(db, null, 2), { mode: 0o600 });
    fs.renameSync(file + '.tmp', file);
  };
  const lessonNo = n => parseInt(n, 10) || 0;
  const find = (uid, course, lesson) => load().requests.find(r => r.uid === uid && r.course === String(course) && r.lesson === lessonNo(lesson)) || null;
  const byId = id => (ID_RE.test(String(id)) ? load().requests.find(r => r.id === id) || null : null);

  // 这个用户能不能读某门课的某一讲（课程和讲次都要对上）
  function canRead(uid, course, lesson) {
    if (!uid) return false;
    const r = find(uid, course, lesson);
    return !!(r && r.status === 'approved');
  }
  // 讲次页底部显示用：这个用户对这一讲的申请状态（没申请过返回 null）
  function statusOf(uid, course, lesson) {
    const r = uid ? find(uid, course, lesson) : null;
    return r ? r.status : null;
  }

  // 提交申请：已在待处理/已同意的不重复建；被拒绝的重新回到待处理，申请时间更新为这次
  function apply(uid, course, lesson) {
    if (!uid || !course || !(lessonNo(lesson) > 0)) throw new Error('申请参数不全');
    const at = new Date(now()).toISOString();
    let r = find(uid, course, lesson);
    if (r) {
      if (r.status === 'rejected') { r.status = 'pending'; r.at = at; delete r.decidedAt; save(); return { req: r, fresh: true }; }
      return { req: r, fresh: false };
    }
    let id; do { id = crypto.randomBytes(5).toString('hex'); } while (byId(id));
    r = { id, uid, course: String(course), lesson: lessonNo(lesson), at, status: 'pending' };
    load().requests.push(r); save();
    return { req: r, fresh: true };
  }

  // ---- 后台 ----
  // action: approve（同意）| reject（拒绝）。已处理过的也能改判，比如同意后再拒绝 = 收回这一讲的阅读权
  function decide(id, action) {
    const r = byId(id);
    if (!r) return null;
    const st = { approve: 'approved', reject: 'rejected' }[action];
    if (!st) throw new Error('action 只能是 approve 或 reject');
    r.status = st; r.decidedAt = new Date(now()).toISOString();
    save();
    return r;
  }
  // 最新申请排最前
  const list = () => load().requests.slice().sort((a, b) => String(b.at).localeCompare(String(a.at)));

  return { canRead, statusOf, apply, decide, list, byId };
}

module.exports = { create, STATUS };
