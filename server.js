const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto');
const MEM = require('./lib/memory');
const EXT = require('./lib/extract');
const CHUNKER = require('./lib/chunker');
const GUARD = require('./lib/guard-chat');
const AUTH_LIB = require('./lib/auth');
const KB = require('./lib/kb').open(process.env.KB_DIR || path.join(__dirname, 'data', 'kb'));
const STATS = require('./lib/stats').create({
  dir: process.env.STATS_DIR || path.join(__dirname, 'data', 'stats'),
  keepIp: String(process.env.STATS_KEEP_IP || '1') !== '0',
  keepDays: parseInt(process.env.STATS_KEEP_DAYS || '0', 10) || 0,
});
// 自进化只读层：判据、变更记录、文章打分。见 lib/evolution.js 顶部的边界说明。
const EVO = require('./lib/evolution');
// 分身持续运行：定时器转事件、收件箱逐步处理、结果先进发件箱。只写 data/agent，不碰站点内容。
const AGENT = require('./lib/agent-runner');
const AGENT_INBOX = require('./lib/agent-inbox');
const AGENT_TIMER = require('./lib/agent-timer');
const AGENT_OUTBOX = require('./lib/agent-outbox');
const GEOIP = require('./lib/geoip').create({});
const COURSE = require('./lib/course');
const PORT = process.env.PORT || 3000;
const PASS = process.env.ADMIN_PASSWORD; // 后台密码只从环境变量读，代码里不放任何默认值
if (!PASS) { console.error('请先设置环境变量 ADMIN_PASSWORD'); process.exit(1); }
if (PASS.length < 12) console.warn('[auth] 警告：ADMIN_PASSWORD 少于 12 位，建议换成更长的随机密码');
const ROOT = __dirname, PUB = path.join(ROOT, 'public');
// 分身的运行数据默认落在 data/agent；测试可以用 AGENT_ROOT 指到临时目录，避免污染仓库
const AGENT_ROOT = process.env.AGENT_ROOT || ROOT;
const DATA = path.join(ROOT, 'data', 'site.json');
const USERS = MEM.ensureDir(path.join(ROOT, 'data', 'users'));
const envNum = (k, d) => { const n = Number(process.env[k]); return Number.isFinite(n) && n > 0 ? n : d; };
const AUTH = AUTH_LIB.create({
  password: PASS,
  maxFails: envNum('LOGIN_MAX_FAILS', 5),
  windowMs: envNum('LOGIN_WINDOW_MINUTES', 15) * 60e3,
  lockMs: envNum('LOGIN_LOCK_MINUTES', 15) * 60e3,
  sessionTtlMs: envNum('SESSION_TTL_HOURS', 12) * 3600e3,
  logFile: process.env.LOGIN_LOG_FILE || path.join(ROOT, 'data', 'logs', 'admin-login.log'),
});
setInterval(AUTH.prune, 10 * 60e3).unref();
// 读者账号（手机号 + 密码，登录态在签名 cookie 里）：data/users.json
const USERS_LIB = require('./lib/users');
const READERS = USERS_LIB.create({
  secret: COURSE.loadSecret(ROOT),
  file: process.env.USERS_FILE || path.join(ROOT, 'data', 'users.json'),
  reviewerPhone: process.env.REVIEWER_PHONE || '',
});
const { maskPhone, maskWechat } = USERS_LIB;
// 课程全文按讲授权：读者在讲次页点申请按钮提交申请，作者在后台同意后只开这一讲。记录在 data/lesson-requests.json
const ACCESS = require('./lib/course-access').create({ file: process.env.LESSON_REQUESTS_FILE || path.join(ROOT, 'data', 'lesson-requests.json') });
const reader = req => READERS.fromCookie(cookies(req)[READERS.COOKIE]);
// 审批员：读者账号里 role 为 admin / reviewer 的人。和 ADMIN_PASSWORD 后台是两套身份，互不影响。
const REVIEW_ROLES = ['admin', 'reviewer'];
const staff = req => { const u = reader(req); return u && REVIEW_ROLES.indexOf(u.role) >= 0 ? u : null; };
// 申请列表 / 同意拒绝 / 查看完整联系方式：老的 ADMIN_PASSWORD token 或审批员读者 cookie 都行
const mayReview = req => authed(req) || !!staff(req);
// 已登录但没权限 → 403；完全没登录 → 401
const denyReview = (req, res) => {
  const loggedIn = !!reader(req) || authed(req);
  return send(res, loggedIn ? 403 : 401, { error: loggedIn ? '没有审批权限' : '未登录或登录已过期' });
};
// 列表和外部拉取接口共用：课程名 + 讲次标题（读不到就退回 id / 空串）
function lessonInfo(courseId, lessonNo) {
  let d = null; try { d = COURSE.load(ROOT, courseId); } catch (e) {}
  const l = d && COURSE.lesson(d, lessonNo);
  return { courseTitle: d ? d.course.title : courseId, lessonTitle: l ? l.title : '' };
}
// 查看完整联系方式的审计日志，格式与 data/logs/admin-login.log 一致（一行一条 JSON）
const CONTACT_LOG = process.env.CONTACT_LOG_FILE || path.join(ROOT, 'data', 'logs', 'contact-view.log');
function auditContact(ev) {
  try {
    fs.mkdirSync(path.dirname(CONTACT_LOG), { recursive: true });
    try { if (fs.statSync(CONTACT_LOG).size > 5 * 1024 * 1024) fs.renameSync(CONTACT_LOG, CONTACT_LOG + '.1'); } catch (e) {}
    fs.appendFileSync(CONTACT_LOG, JSON.stringify(Object.assign({ time: new Date().toISOString() }, ev)) + '\n', { mode: 0o600 });
  } catch (e) { console.warn('[audit] 写 contact-view.log 失败：' + e.message); }
}
const canRead = (req, courseId, no) => { const u = reader(req); return !!u && ACCESS.canRead(u.id, courseId, no); };
const userCookie = (req, val, maxAge) => READERS.COOKIE + '=' + val + '; Path=/; Max-Age=' + maxAge + '; SameSite=Lax; HttpOnly' + (isHttps(req) ? '; Secure' : '');
const isHttps = req => {
  let h = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https';
  try { h = h || new URL(require('./lib/seo').SITE_URL).host === String(req.headers.host || ''); } catch (e) {}
  return h;
};
// 旧的"留邮箱解锁"cookie（cr）和按设备开通的 cookie（ra）都已作废：带着它们来的浏览器顺手清掉
const OLD_READER_COOKIES = ['cr', 'ra'];
const MIME = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.ico': 'image/x-icon', '.mp3': 'audio/mpeg' };

// 极简单页（旧开通链接、微信登录占位等）：不进 sitemap、不让搜索引擎收录
const readPage = (title, body) => `<!doctype html><html lang='zh-CN'><head><meta charset='utf-8'><meta name='viewport' content='width=device-width,initial-scale=1'><meta name='robots' content='noindex,nofollow'><title>${title} · 刘涛 Todd</title>` +
  `<style>body{margin:0;font:17px/1.85 'PingFang SC','Noto Sans SC','Microsoft YaHei',-apple-system,sans-serif;background:#fff;color:#111}main{max-width:34rem;margin:0 auto;padding:12vh 22px}h1{font-size:1.6rem;margin:0 0 .6em}.btn{display:inline-block;font:inherit;font-size:16px;cursor:pointer;color:#fff;background:#111;border:1px solid #111;border-radius:4px;padding:10px 22px;text-decoration:none}.mute{color:#6b6b72;font-size:14px}@media (prefers-color-scheme:dark){body{background:#0b0b0d;color:#f2f2f3}.btn{color:#0b0b0d;background:#f2f2f3;border-color:#f2f2f3}}</style></head>` +
  `<body><main><h1>${title}</h1>${body}<p class='mute'><a href='/courses' style='color:inherit'>课程目录</a></p></main></body></html>`;
function send(res, code, body, type, extra) {
  res.writeHead(code, Object.assign({ 'Content-Type': type || 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' }, extra));
  res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
}
function readBody(req, limit) {
  return new Promise((ok, no) => {
    let b = '';
    req.on('data', c => { b += c; if (b.length > limit) { no(new Error('too large')); req.destroy(); } });
    req.on('end', () => ok(b));
    req.on('error', no);
  });
}
function authed(req) { return AUTH.check(req.headers['x-token']); }
// 读者接口只收 JSON：跨站表单发不出 application/json（要先过 CORS 预检），配合 SameSite=Lax 的登录 cookie 防 CSRF
const isJson = req => /^application\/json\b/i.test(String(req.headers['content-type'] || ''));
// 简单的按 key 计数限流：窗口内超过 max 次返回 true
function limited(map, key, windowMs, max, peek) {
  const now = Date.now(), h = (map.get(key) || []).filter(t => now - t < windowMs);
  if (h.length >= max) { map.set(key, h); return true; }
  if (!peek) h.push(now);
  map.set(key, h);
  if (map.size > 5000) map.clear();
  return false;
}
const regHits = new Map(), userFails = new Map(), applyHits = new Map();
function cookies(req) {
  const o = {};
  String(req.headers.cookie || '').split(';').forEach(s => { const i = s.indexOf('='); if (i > 0) o[s.slice(0, i).trim()] = s.slice(i + 1).trim(); });
  return o;
}
// 访问统计用的访客 id（与分身对话共用）；nt=1 是后台登录过的浏览器，站长自己的访问不计
const vidCookie = vid => 'vid=' + vid + '; Path=/; Max-Age=31536000; SameSite=Lax; HttpOnly';
const NT_COOKIE = 'nt=1; Path=/; Max-Age=31536000; SameSite=Lax; HttpOnly';

// ---- 分身对话的所有权签名 ----
// 光靠 Sec-Fetch-Site / Referer 挡不住伪造请求头的人（2026-12-22 实测：加一行头就能绕过）。
// 所以给 uid 配一个只有服务器能算出来的签名，history 接口只认签名对得上的。
// 密钥沿用 lib/course.js 那套：优先环境变量，否则在 data/ 下生成一份长期保留。
function loadChatSecret() {
  if (process.env.CHAT_SECRET) return process.env.CHAT_SECRET;
  const f = process.env.CHAT_SECRET_FILE || path.join(ROOT, 'data', 'chat-secret');
  try { const s = fs.readFileSync(f, 'utf-8').trim(); if (s.length >= 32) return s; } catch (e) {}
  const s = crypto.randomBytes(32).toString('hex');
  try { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, s + '\n', { mode: 0o600 }); return s; } catch (e) {
    console.warn('[chat] 写不了签名密钥文件，改用由后台密码派生的密钥：' + e.message);
    return crypto.createHash('sha256').update('chat-secret:' + String(PASS)).digest('hex');
  }
}
const CHAT_SECRET = loadChatSecret();
// 取前 32 位十六进制，够用且短，塞 cookie 不占地方
const chatSig = uid => crypto.createHmac('sha256', CHAT_SECRET).update('chat|' + String(uid)).digest('hex').slice(0, 32);
const chatSigCookie = (uid, sig) => 'csig=' + sig + '; Path=/; Max-Age=31536000; SameSite=Lax; HttpOnly';
function chatSigOk(req, uid) {
  const got = String(cookies(req).csig || '');
  if (got.length !== 32) return false;
  const want = chatSig(uid);
  // 定长比较，避免时序侧信道
  try { return crypto.timingSafeEqual(Buffer.from(got, 'utf-8'), Buffer.from(want, 'utf-8')); } catch (e) { return false; }
}


const DS_KEY = process.env.DEEPSEEK_API_KEY || '';
const DS_URL = process.env.DEEPSEEK_API_URL || 'https://api.deepseek.com/chat/completions';
const DS_MODEL = process.env.DEEPSEEK_MODEL || 'deepseek-chat';
const chatHits = new Map(), commentHits = new Map(), trackHits = new Map();
let siteDay = { d: '', n: 0 };
// 反向代理后面：可信代理把来源 IP 追加在 x-forwarded-for 末尾，取倒数第 N 段（N=TRUST_PROXY 的数值，默认 1）。
// 不取第一段：那是客户端自己带的，可以随意伪造来绕过登录锁定和限流。
// TRUST_PROXY 不设、为 0 或 false 时不信任该头。
const TP = String(process.env.TRUST_PROXY || '').trim();
const PROXY_HOPS = !TP || TP === '0' || TP.toLowerCase() === 'false' ? 0 : (parseInt(TP, 10) > 0 ? parseInt(TP, 10) : 1);
const normIp = s => String(s || '').trim().replace(/^::ffff:/, '').slice(0, 64);
let warnedProxy = false;
const isLoopback = s => /^(127\.|::1$|$)/.test(String(s || '').trim().replace(/^::ffff:/, ''));
function clientIp(req) {
  const sock = normIp(req.socket.remoteAddress);
  const xff = String(req.headers['x-forwarded-for'] || '');
  const xri = normIp(req.headers['x-real-ip']);
  // 情况一：显式配置了 TRUST_PROXY —— 按配置的跳数取
  if (PROXY_HOPS) {
    const parts = xff.split(',').map(s => s.trim()).filter(Boolean);
    return parts.length >= PROXY_HOPS ? normIp(parts[parts.length - PROXY_HOPS]) : sock;
  }
  // 情况二：没配，但请求来自本机回环（nginx / Caddy 在同一台机器上反代）——
  // 这种情况下 sock 恒为 127.0.0.1，不信任转发头就等于全站只有一个人。
  // 只信任 loopback 来源，公网直连进来的 XFF 一律不理，避免伪造。
  if (isLoopback(sock) && (xff || xri)) {
    if (!warnedProxy) {
      warnedProxy = true;
      console.warn('[ip] 检测到本机反代转发（loopback + 转发头），已自动信任。建议显式设置 TRUST_PROXY=1');
    }
    // X-Real-IP 优先：nginx 惯例是用它覆盖成真实客户端；
    // XFF 取最后一段——那是离我们最近的那层代理追加的，前面的段客户端可随意伪造。
    if (xri && !isLoopback(xri)) return xri;
    const parts = xff.split(',').map(s => s.trim()).filter(Boolean);
    const candidate = normIp(parts.length ? parts[parts.length - 1] : '');
    if (candidate && !isLoopback(candidate)) return candidate;
  }
  if (xff && !warnedProxy && isLoopback(sock)) { // 本机反代但转发头里没有可用地址
    warnedProxy = true;
    console.warn('[ip] 请求经本机反代转发但取不到真实 IP，访客会被记成 ' + sock);
  }
  return sock;
}
// 每个 uid 的「探询痕迹」时间戳，用于识别同一访客反复试探（内存态，重启清空）
const SNIFF_HITS = new Map();
function chatLimit(ip) {
  const now = Date.now(), day = new Date().toISOString().slice(0, 10);
  if (siteDay.d !== day) siteDay = { d: day, n: 0 };
  if (siteDay.n >= 500) return '今天聊得有点多了，请通过下面的联系方式留言，或明天再来。';
  const h = (chatHits.get(ip) || []).filter(t => now - t < 86400000);
  if (h.length >= 40) return '你今天问得不少了，请明天再来，或直接联系我。';
  if (h.filter(t => now - t < 60000).length >= 6) return '问得有点快，稍等一分钟再试。';
  return '';
}
function chatCount(ip) {
  const now = Date.now(), h = (chatHits.get(ip) || []).filter(t => now - t < 86400000);
  h.push(now); chatHits.set(ip, h); siteDay.n++;
  if (chatHits.size > 5000) chatHits.clear();
}
function trackLimited(ip) { // 每 IP 每分钟最多记 120 次访问，防刷
  const now = Date.now(), h = (trackHits.get(ip) || []).filter(t => now - t < 60000);
  if (h.length >= 120) return true;
  h.push(now); trackHits.set(ip, h);
  if (trackHits.size > 5000) trackHits.clear();
  return false;
}
// 人格定义放在 lib/soul.md，改语气不用动代码；文件缺失时回退到内置的简短说法
function loadSoul() {
  try { return fs.readFileSync(path.join(ROOT, 'lib', 'soul.md'), 'utf-8').trim(); } catch (e) { return ''; }
}
function persona(ud, kbBlock) {
  const soul = loadSoul();
  let d = {}; try { d = JSON.parse(fs.readFileSync(DATA, 'utf-8')); } catch (e) {}
  const p = d.profile || {};
  const areas = (d.workAreas || []).map(a => '- ' + a.title + '：' + a.desc + ((a.items || []).length ? '（项目：' + a.items.map(i => i.name + ' ' + (i.desc || '')).join('；') + '）' : '')).join('\n');
  const cg = d.courses ? (Array.isArray(d.courses.groups) ? d.courses.groups : [d.courses]) : []; // 兼容旧的单课程结构
  const course = cg.length ? '\n' + cg.map(g => '- ' + g.title + (g.status === 'wip' ? '（筹备中，还没开课）' : '') + ((g.lessons || []).length ? '：' + g.lessons.map(l => '第' + l.no + '讲 ' + l.title).join('；') : '')).join('\n') : '';
  const offers = (d.offers || []).map(o => '- ' + o.title + '：' + o.desc + (o.price ? '（' + o.price + '）' : '')).join('\n');
  // 身份要点（现任职务等）每次都带上，不靠检索碰运气："你在哪工作"这类问法的字面词和这段资料对不上，检索常常捞不到它
  const idFacts = (d.facts || []).filter(f => f && f.v).map(f => '- ' + (f.k ? f.k + '：' : '') + f.v).join('\n');
  // 课程名、工作方向名容易被模型当成职位（比如把 FDE 说成"我是 FDE"），列出来明确告诉它这些不是职位
  const labels = cg.map(g => g.title).concat((d.workAreas || []).map(a => a.title)).filter(Boolean);
  let posts = '';
  try {
    const dir = path.join(ROOT, 'data', 'posts');
    posts = fs.readdirSync(dir).filter(f => f.endsWith('.json')).map(f => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf-8'))).filter(x => x.published !== false).map(x => '- ' + x.title + '：' + (x.summary || '')).join('\n');
  } catch (e) {}
  // ---- 记忆层：把「关于对方」的东西拼进来，这是人味的来源 ----
  const facts = ud ? MEM.factsBlock(ud) : '';
  const gap = ud && ud.lastSeen ? MEM.gapText(ud.lastSeen) : '';
  const visits = ud ? (ud.visits || 0) : 0;
  const rel = [];
  if (visits > 1) rel.push('你们聊过 ' + visits + ' 次' + (gap ? '，' + gap : '') + '。');
  if (ud && ud.tone) rel.push('对方的说话风格：' + ud.tone);

  return '你是刘涛（Todd）本人，在他的个人主页上直接跟访客说话。用第一人称"我"，你就是刘涛，不是客服、不是助手。\n' +
    '说话像一个真实的、有点忙但愿意聊的人：短句子、说人话，不用"您好""很高兴为您服务"这类客套。\n' +
    '每次回答控制在 120 字以内，除非对方明确要详细展开。\n\n' +
    (soul ? '【说话方式】\n' + soul + '\n\n' : '') +
    '【态度】\n' +
    '- 有自己的判断，可以直接说"这个我不这么看""这事我踩过坑"，不要一味迎合。\n' +
    '- 对方问的东西资料里没有，就直说"这个我还没写在网站上"，然后自然把话接下去，别生硬打发人走。\n' +
    '- 对方说得含糊时追问一句，别猜。想知道对方具体在做什么，就问。\n' +
    '- 不编造经历、数据、客户、价格。不透露私人信息（住址、证件、银行卡、家人）。不替自己做商务承诺或报价，有合作意向就引导对方留联系方式。\n' +
    '- 对方问你是不是 AI，如实说这是你的数字分身。\n' +
    '- 下面「资料」是从我的知识库里按对方这个问题检索出来的，可能不完整。优先据实回答，资料没提到的细节不要编。\n' +
    (idFacts ? '- 对方问我在哪工作、什么职位、负责什么：以【我的身份】为准，先照「现任」那条原文说清单位和职位，再用一两句说手上负责的业务（从简介和工作方向里取，别编）。\n' : '') +
    (labels.length ? '- 课程名和工作方向名不是职位：' + labels.map(x => '「' + x + '」').join('') + '。' + (cg.some(g => /FDE/i.test(g.title || '')) ? 'FDE 是我开的一门课（也是我进客户现场做 AI 改造的工作方式），不是我的职位，不要说"我是 FDE""我在世纪互联做 FDE"。' : '别把它们说成我的头衔。') + '\n' : '') +
    (idFacts ? '\n【我的身份】\n' + idFacts + '\n' : '') +
    (facts ? '\n【关于对方，你记得的】\n' + facts + '\n' : '') +
    (rel.length ? '\n【你们的关系】\n' + rel.join('') + '别每次都重新自我介绍，就当熟人。\n' : '') +
    '\n【我的简介】' + (p.headline || '') + ' ' + (p.intro || '') + '\n' +
    '【工作方向与项目】\n' + areas + '\n' +
    (course ? '【课程】' + course + '\n' : '') +
    (offers ? '【合作方式】\n' + offers + '\n' : '') +
    (kbBlock ? '【资料】\n' + kbBlock + '\n' : (posts ? '【我写过的文章】\n' + posts + '\n' : ''));
}

// 以磁盘上的旧数据为底合并请求体：请求里没有的字段原样保留，有的以请求为准；workAreas / items / projects 的增删以请求为准
function mergeSite(old, cur) {
  old = old && typeof old === 'object' ? old : {};
  const obj = x => (x && typeof x === 'object' ? x : {});
  const find = (list, fn) => (Array.isArray(list) ? list : []).find(x => x && fn(x)) || null;
  const out = Object.assign({}, old, cur);
  if (Array.isArray(cur.workAreas)) out.workAreas = cur.workAreas.map(a0 => {
    const a = obj(a0), oa = find(old.workAreas, x => (a.key && x.key === a.key) || (a.title && x.title === a.title)) || {};
    const r = Object.assign({}, oa, a);
    if (Array.isArray(a.items)) r.items = a.items.map(i0 => {
      const it = obj(i0), oi = find(oa.items, x => (it.name && x.name === it.name) || (it.url && x.url === it.url)) || {};
      const m = Object.assign({}, oi, it);
      m.tags = Array.isArray(it.tags) ? it.tags : (Array.isArray(oi.tags) ? oi.tags : []);
      return m;
    });
    return r;
  });
  if (Array.isArray(cur.projects)) out.projects = cur.projects.map(p0 => {
    const p = obj(p0), op = find(old.projects, x => p.name && x.name === p.name) || {};
    return Object.assign({}, op, p);
  });
  return out;
}

async function api(req, res, url) {
  // ---- 访问统计：前台页面用 /track.js 上报 PV（进页面）和 stay（离开）----
  if (url === '/api/track' && req.method === 'POST') {
    const ip = clientIp(req), ua = String(req.headers['user-agent'] || ''), ck = cookies(req);
    if (ck.nt === '1' || STATS.isBot(ua) || trackLimited(ip)) return send(res, 204, '');
    let o = {}; try { o = JSON.parse(await readBody(req, 2000)) || {}; } catch (e) {}
    const p = STATS.normPath(o.p);
    if (!p) return send(res, 204, '');
    const { vid, fresh } = STATS.visitorId(ck.vid, ip, ua);
    const k = String(o.k || 'pv');

    // 停留时长：前端在页面隐藏/卸载时报一次，只认 1 秒到 4 小时之间的值
    if (k === 'stay') {
      const s = Math.round(Number(o.s) || 0);
      if (s >= 1000 && s <= 4 * 3600e3) {
        const geo = GEOIP.peek(ip);
        STATS.record({ k: 'stay', v: vid, p, s, ip, g: geo && geo.ok ? geo.label : '' });
        if (!geo) {
          GEOIP.lookup(ip).then(function (g) {
            if (g && g.ok) { try { STATS.record({ k: 'geofix', v: vid, ip, g: g.label, gs: { c: g.city, r: g.region, n: g.country } }); } catch (e) {} }
          }).catch(function () {});
        }
      }
      return send(res, 204, '', null, fresh ? { 'Set-Cookie': vidCookie(vid) } : undefined);
    }

    // 阅读行为：read（读到 25/50/75/100%）、leave（离开位置）、out（外链域名）。
    // 不取归属地、不记 IP——这些事件只需要路径和数值，少收一点是一点。
    if (k === 'read' || k === 'leave' || k === 'out') {
      const ev = { k, v: vid, p };
      if (k === 'out') ev.h = o.h;
      else { ev.d = o.d; if (k === 'leave') ev.s = o.s; }
      STATS.record(ev);
      return send(res, 204, '', null, fresh ? { 'Set-Cookie': vidCookie(vid) } : undefined);
    }

    // PV：归属地读缓存（同步、不阻塞请求）
    // 缓存没命中时：先落 pv（带 IP、不带归属地），再异步查，
    // 查到后追加一条 geofix 把归属地补回去——否则这批访客的归属地永远是空的。
    const geo = GEOIP.peek(ip);
    STATS.record({
      k: 'pv', v: vid, p, r: STATS.normRef(o.r, req.headers.host),
      ip,
      g: geo && geo.ok ? geo.label : '',
      gs: geo && geo.ok ? { c: geo.city, r: geo.region, n: geo.country } : null,
    });
    if (!geo) {
      GEOIP.lookup(ip).then(function (g) {
        if (!g || !g.ok) return;
        try {
          STATS.record({ k: 'geofix', v: vid, ip, g: g.label,
            gs: { c: g.city, r: g.region, n: g.country } });
        } catch (e) {}
      }).catch(function () {});
    }
    return send(res, 204, '', null, fresh ? { 'Set-Cookie': vidCookie(vid) } : undefined);
  }
  // 公开的浏览量查询：只返回一个数字，不含任何访客信息
  if (url === '/api/pv' && req.method === 'GET') {
    const p = new URL(req.url, 'http://x').searchParams.get('p') || '';
    const n = STATS.countPath(p);
    return send(res, 200, { p, n }, null, { 'Cache-Control': 'public, max-age=30' });
  }
  // 临时诊断2：看回填扫描到了什么
  if (url === '/api/admin/backfill-diag' && req.method === 'GET') {
    if (!authed(req)) return send(res, 401, { error: 'no' });
    const STATS_DIR = path.join(ROOT, 'data', 'stats');
    const net = require('net');
    const isPriv = (ip) => {
      const v = net.isIP(ip); if (v === 0) return true;
      if (v === 4) { const p = ip.split('.').map(Number);
        if (p[0]===10||p[0]===127||p[0]===0) return true;
        if (p[0]===169&&p[1]===254) return true;
        if (p[0]===172&&p[1]>=16&&p[1]<=31) return true;
        if (p[0]===192&&p[1]===168) return true;
        if (p[0]===100&&p[1]>=64&&p[1]<=127) return true; return false; }
      const l = ip.toLowerCase();
      return l==='::1'||l==='::'||/^f[cd]/.test(l)||/^fe[89ab]/.test(l);
    };
    let files = [];
    try { files = fs.readdirSync(STATS_DIR).filter(f => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(f)).sort(); } catch (e) {}
    const need = new Map(), fixed = new Map(); let pvTotal = 0, pvNoIp = 0, pvWithG = 0, privCount = 0;
    for (const f of files) {
      let txt = ''; try { txt = fs.readFileSync(path.join(STATS_DIR, f), 'utf-8'); } catch (e) { continue; }
      for (const line of txt.split('\n')) {
        if (!line) continue; let e; try { e = JSON.parse(line); } catch (x) { continue; }
        if (e.k === 'geofix' && e.ip && e.g) { if (!fixed.has(e.ip)) fixed.set(e.ip, e.g); continue; }
        if (e.k !== 'pv') continue;
        pvTotal++;
        if (!e.ip) { pvNoIp++; continue; }
        if ((e.g || '').trim()) { pvWithG++; continue; }
        if (isPriv(e.ip)) { privCount++; continue; }
        let x = need.get(e.ip); if (!x) { x = { n: 0, vids: new Set() }; need.set(e.ip, x); }
        x.n++; if (e.v) x.vids.add(e.v);
      }
    }
    const todo = [...need.keys()].filter(ip => !fixed.has(ip));
    return send(res, 200, { files: files.length, fileList: files.slice(-5), pvTotal, pvNoIp, pvWithG, privCount, needSize: need.size, fixedSize: fixed.size, todoSize: todo.length, todoSample: todo.slice(0,8) });
  }
  // 临时诊断：服务器能不能访问 ipwho.is
  if (url === '/api/admin/geo-test' && req.method === 'GET') {
    if (!authed(req)) return send(res, 401, { error: 'no' });
    const ip = new URL(req.url, 'http://x').searchParams.get('ip') || '59.82.135.197';
    const t0 = Date.now();
    GEOIP.lookup(ip).then(g => {
      send(res, 200, { ip, ms: Date.now() - t0, geo: g });
    }).catch(e => send(res, 200, { ip, err: String(e), ms: Date.now() - t0 }));
    return;
  }
  // ---- 一次性：历史 IP 归属地回填（跑完就删）----
  // 扫 data/stats/*.jsonl，把 g 为空的 pv 事件补上 geofix；不删不改原始行，只追加。
  if (url === '/api/admin/backfill-geo' && (req.method === 'POST' || req.method === 'GET')) {
    if (!authed(req)) return send(res, 401, { error: '未登录或登录已过期' });
    const q = new URL(req.url, 'http://x').searchParams;
    const write = q.get('write') === '1';
    const STATS_DIR = path.join(ROOT, 'data', 'stats');
    const net = require('net');
    // 立即返回，后台异步跑（45 个 IP 查完要一分多钟，nginx 60s 会 504）
    send(res, 200, { started: true, write, note: '后台执行中，约 60-90 秒后查 /api/admin/stats 看结果' });
    (async () => {
      const isPriv = (ip) => {
        const v = net.isIP(ip); if (v === 0) return true;
        if (v === 4) { const p = ip.split('.').map(Number);
          if (p[0]===10||p[0]===127||p[0]===0) return true;
          if (p[0]===169&&p[1]===254) return true;
          if (p[0]===172&&p[1]>=16&&p[1]<=31) return true;
          if (p[0]===192&&p[1]===168) return true;
          if (p[0]===100&&p[1]>=64&&p[1]<=127) return true; return false; }
        const l = ip.toLowerCase();
        return l==='::1'||l==='::'||/^f[cd]/.test(l)||/^fe[89ab]/.test(l);
      };
      let files = [];
      try { files = fs.readdirSync(STATS_DIR).filter(f => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(f)).sort(); } catch (e) { return send(res, 200, { error: 'no stats dir' }); }
      const need = new Map(), fixed = new Map();
      for (const f of files) {
        let txt = ''; try { txt = fs.readFileSync(path.join(STATS_DIR, f), 'utf-8'); } catch (e) { continue; }
        for (const line of txt.split('\n')) {
          if (!line) continue; let e; try { e = JSON.parse(line); } catch (x) { continue; }
          if (e.k === 'geofix' && e.ip && e.g) { if (!fixed.has(e.ip)) fixed.set(e.ip, e.g); continue; }
          if (e.k !== 'pv' || !e.ip || (e.g || '').trim()) continue;
          if (isPriv(e.ip)) continue;
          let x = need.get(e.ip);
          if (!x) { x = { vids: new Set(), files: new Set(), n: 0 }; need.set(e.ip, x); }
          x.n++; if (e.v) x.vids.add(e.v); x.files.add(f.slice(0, 10));
        }
      }
      const todo = [...need.keys()].filter(ip => !fixed.has(ip));
      console.log('[backfill] 待查 ' + todo.length + ' 个 IP, write=' + write);
      console.log('[backfill] DIAG files=' + files.length + ' need=' + need.size + ' fixed=' + fixed.size + ' todo=' + todo.length);
      console.log('[backfill] TODO_SAMPLE ' + JSON.stringify(todo.slice(0,5)));
      const out = [];
      // 并发 5 个，比串行快 5 倍，也不至于把 ipwho.is 刷爆
      for (let i = 0; i < todo.length; i += 5) {
        const batch = todo.slice(i, i + 5);
        const rs = await Promise.all(batch.map(async ip => {
          let g = null;
          try { g = await GEOIP.lookup(ip); } catch (e) {}
          if (g && g.ok) return { ip, label: g.label, day: [...need.get(ip).files].sort().pop(), vid: [...need.get(ip).vids][0] || '', gs: { c: g.city, r: g.region, n: g.country } };
          return null;
        }));
        for (const r of rs) if (r) out.push(r);
        await new Promise(r => setTimeout(r, 200));
      }
      console.log('[backfill] 查到 ' + out.length + '/' + todo.length);
      if (write) {
        for (const r of out) {
          try {
            fs.appendFileSync(path.join(STATS_DIR, r.day + '.jsonl'),
              JSON.stringify({ t: Date.now(), k: 'geofix', v: r.vid, p: '', r: '', ip: r.ip, g: r.label, gs: r.gs }) + '\n');
          } catch (e) {}
        }
      }
      console.log('[backfill] 写入 ' + (write ? out.length : 0) + ' 条 geofix');
      console.log('[backfill] SAMPLE ' + JSON.stringify(out.slice(0, 20).map(x => x.ip + '=' + x.label)));
    })().catch(e => console.error('[backfill] 出错', e));
    return;
  }
  if (url === '/api/admin/stats' && req.method === 'GET') {
    if (!authed(req)) return send(res, 401, { error: '未登录或登录已过期' });
    return send(res, 200, STATS.summary(new URL(req.url, 'http://x').searchParams.get('days')));
  }
  // ---- 自进化（第一层：只读）----
  // 站的自述：当前判据、最近变更、三个阶段开关、不可自动改的边界。
  // 只读：这里不提供任何写入 policy.json / changelog.jsonl 的入口。
  if (url === '/api/evolution' && req.method === 'GET') {
    if (!authed(req)) return send(res, 401, { error: '未登录或登录已过期' });
    return send(res, 200, {
      criteria: EVO.loadPolicy(ROOT),
      lastChanges: EVO.loadChanges(ROOT, 10),
      stages: EVO.STAGES,
      guardrails: EVO.GUARDRAILS,
    });
  }
  // 文章打分：默认 7 天，最多 60 天。样本不足的条目 score=null + insufficient=true，不硬凑。
  if (url === '/api/evolution/scores' && req.method === 'GET') {
    if (!authed(req)) return send(res, 401, { error: '未登录或登录已过期' });
    const days = Math.max(1, Math.min(60, parseInt(new URL(req.url, 'http://x').searchParams.get('days'), 10) || 7));
    const summary = STATS.summary(days);
    // 预估阅读时长来自正文本身：去掉空白按 350 字/分钟估，最少 20 秒。
    // 拿不到某篇正文时 lib/evolution.js 会用 3 分钟兜底，并在 signals 里标明。
    const postChars = {}, estReadMs = {};
    try {
      for (const post of require('./lib/seo').loadPosts(ROOT)) {
        const p = '/post/' + post.id, chars = String(post.body || '').replace(/\s+/g, '').length;
        postChars[p] = chars;
        estReadMs[p] = Math.max(20e3, Math.round(chars / 350 * 60e3));
      }
    } catch (e) { console.warn('[evolution] 读取文章长度失败，打分将使用默认预估阅读时长：' + e.message); }
    return send(res, 200, {
      days,
      generatedAt: new Date().toISOString(),
      posts: EVO.scorePosts(summary, { policy: EVO.loadPolicy(ROOT), postChars, estReadMs }),
    });
  }
  // 人的判据层：只读，不需要登录，不接受 GET 以外的方法。
  // 写稿/审稿前先拉这一层，把它当不可协商的前置条件；系统不提供任何写入口。
  if (url === '/api/judgment') {
    if (req.method !== 'GET') return send(res, 405, { error: '只读接口，不接受 GET 以外的方法' }, 'application/json; charset=utf-8', { Allow: 'GET', 'Cache-Control': 'no-store' });
    return send(res, 200, { ok: true, judgment: EVO.loadJudgment(ROOT) }, 'application/json; charset=utf-8', { 'Cache-Control': 'no-store' });
  }
  // ---- 分身持续运行：发件箱 / 手动 tick / 状态。全部要求后台令牌 ----
  // 这一版只读站点数据、只写 data/agent，不提供任何改文章、课程或首页的入口。
  if (url === '/api/admin/agent/outbox' && req.method === 'GET') {
    if (!authed(req)) return send(res, 401, { error: '未登录或登录已过期' });
    return send(res, 200, {
      ok: true,
      outbox: AGENT_OUTBOX.listOutbox(AGENT_ROOT, { limit: 100 }),
      sent: AGENT_OUTBOX.listSent(AGENT_ROOT, { limit: 20 }),
    });
  }
  // 手动跑一轮：先投一条当天的简报事件，再由处理器判断今天是否已经跑过。
  // 这样验收时不用等 07:00，第二次手动 tick 也会走到「今天已生成」的跳过分支。
  if (url === '/api/admin/agent/tick' && req.method === 'POST') {
    if (!authed(req)) return send(res, 401, { error: '未登录或登录已过期' });
    AGENT_INBOX.pushEvent(AGENT_ROOT, {
      type: 'daily_brief',
      payload: { source: 'manual' },
      dedupeKey: 'daily_brief:manual:' + Date.now() + ':' + crypto.randomBytes(3).toString('hex'),
    });
    const summary = await AGENT.tick(AGENT_ROOT, { now: Date.now() });
    return send(res, 200, Object.assign({}, summary, { requestOk: true }));
  }
  if (url === '/api/admin/agent/status' && req.method === 'GET') {
    if (!authed(req)) return send(res, 401, { error: '未登录或登录已过期' });
    return send(res, 200, {
      ok: true,
      timers: AGENT_TIMER.listTimers(AGENT_ROOT),
      pendingEvents: AGENT_INBOX.listPending(AGENT_ROOT).length,
      outboxCount: AGENT_OUTBOX.listOutbox(AGENT_ROOT, { limit: 1000 }).length,
      lastRuns: AGENT_INBOX.listRuns(AGENT_ROOT, 10),
    });
  }
  // 明细逐条接口：页面访问明细 / 访客 IP 明细。分页，流式读 jsonl。
  // days 最多 3650（约 10 年）；pageSize 默认 50、上限 200。
  if (url === '/api/admin/stats/events' && req.method === 'GET') {
    if (!authed(req)) return send(res, 401, { error: '未登录或登录已过期' });
    const q = new URL(req.url, 'http://x').searchParams;
    const r = await STATS.listEvents({
      days: q.get('days'),
      type: q.get('type'),
      path: q.get('path'),
      page: q.get('page'),
      pageSize: q.get('pageSize'),
    });
    return send(res, 200, Object.assign({ ok: true }, r));
  }
  // 明细保留期清理：后台点一下或 cron 打一次，把超期的 jsonl 删掉。
  // keepDays 为 0 / 负数表示永久保留，不做任何删除。
  if (url === '/api/admin/stats/purge' && req.method === 'POST') {
    if (!authed(req)) return send(res, 401, { error: '未登录或登录已过期' });
    const keepDays = STATS.keepDays();
    if (!(keepDays > 0)) return send(res, 200, { ok: true, keepDays, removed: [], note: '已设为永久保留，不做清理' });
    const removed = STATS.purgeOlderThan(keepDays);
    return send(res, 200, { ok: true, keepDays, removed });
  }
  if (url === '/api/chat' && req.method === 'POST') {
    if (!DS_KEY) return send(res, 503, { error: '分身暂未开放，请通过下面的联系方式找我。' });
    const tip = chatLimit(clientIp(req));
    if (tip) return send(res, 429, { error: tip });
    let body;
    try { body = JSON.parse(await readBody(req, 20000)); } catch (e) { return send(res, 400, { error: '请求格式不对' }); }

    // ---- 身份：优先用请求里带回来的 uid；没有就发一个新的（首次访问）----
    let uid = null;
    const claimed = String(body.uid || '');
    if (MEM.uidOk(claimed)) {
      const f = MEM.paths(USERS, claimed).profile;
      if (fs.existsSync(f)) uid = claimed;
    }
    let issued = false;
    if (!uid) { uid = MEM.newUid(); issued = true; }

    // 对方这次发的话（前端只发当前这句；老客户端发 messages 也兼容）
    let userText = '';
    if (typeof body.message === 'string' && body.message.trim()) userText = body.message.trim();
    else if (Array.isArray(body.messages)) {
      const lastUser = body.messages.filter(m => m && m.role === 'user' && typeof m.content === 'string').pop();
      if (lastUser) userText = lastUser.content.trim();
    }
    userText = userText.slice(0, 600);
    if (!userText) return send(res, 400, { error: '消息不能为空' });

    // ---- 输入防护：注入/套话/刷屏在进模型之前就短路 ----
    // 2026-12-21 那波 25 条提示词注入全靠模型自己顶住，代码层是空的。这里补上。
    if (!SNIFF_HITS.has(uid)) SNIFF_HITS.set(uid, []);
    const g = GUARD.inspect(userText, SNIFF_HITS.get(uid));
    if (g.sniff) {
      try { STATS.record({ k: 'guard', v: uid, p: g.reason || 'sniff' }); } catch (e) {}
    }
    if (g.block) {
      console.warn('[guard] 拦下 ' + g.reason + ' uid=' + uid.slice(0, 8) + ' ip=' + clientIp(req));
      try { STATS.record({ k: 'guard', v: uid, p: 'blocked:' + g.reason }); } catch (e) {}
      // 记一条流水，后台能看见谁在试探；但不写进模型上下文
      try { MEM.appendTurn(USERS, uid, 'user', '[已被防护层拦下:' + g.reason + ']'); } catch (e) {}
      if (SNIFF_HITS.size > 5000) SNIFF_HITS.clear();
      const setCk0 = issued ? ['tid=' + uid + '; Path=/; Max-Age=31536000; SameSite=Lax', chatSigCookie(uid, chatSig(uid))] : [];
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff', 'X-UID': uid,
        ...(setCk0.length ? { 'Set-Cookie': setCk0 } : {}),
      });
      res.write('data: ' + JSON.stringify({ uid, ...(issued ? { first: true } : {}) }) + '\n\n');
      res.write('data: ' + JSON.stringify({ content: GUARD.REPLY }) + '\n\n');
      res.write('data: [DONE]\n\n'); res.end();
      try { MEM.touch(USERS, uid); } catch (e) {}
      return;
    }

    // ---- 知识库检索：只把相关的几段资料拼进提示词，不再整份倒给模型 ----
    let kbCtx = { block: '', hits: 0 };
    try { kbCtx = KB.context(userText, 6); } catch (e) { console.warn('[kb] 检索失败：' + e.message); }

    // ---- 记忆：读档、记到访、把这句话写进流水 ----
    let ud = {};
    try { ud = MEM.touch(USERS, uid); } catch (e) { ud = MEM.loadProfile(USERS, uid); }
    const past = MEM.recentTurns(USERS, uid, MEM.CTX_TURNS);
    try { MEM.appendTurn(USERS, uid, 'user', userText); } catch (e) {}
    ud.turns = (ud.turns || 0) + 1;

    // 上下文 = 历史 + 这一句（历史里已含更早的 user 消息，避免重复最后一句）
    const hist = past.filter(m => m.content !== userText).slice(-MEM.CTX_TURNS);
    const messages = [{ role: 'system', content: persona(ud, kbCtx.block) }]
      .concat(hist.length ? hist : [{ role: 'user', content: '你好' }].slice(0, 0))
      .concat([{ role: 'user', content: userText }]);

    let up;
    try {
      up = await fetch(DS_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + DS_KEY },
        body: JSON.stringify({ model: DS_MODEL, stream: true, max_tokens: 500, temperature: 0.75, messages }),
        signal: AbortSignal.timeout(60000)
      });
    } catch (e) { return send(res, 502, { error: '分身这会儿没响应，稍后再试。' }); }
    if (!up.ok || !up.body) return send(res, 502, { error: '分身这会儿没响应，稍后再试。' });
    chatCount(clientIp(req));
    // 分身对话并进访问统计：和页面访问用同一个访客 id，页面路径取发起对话的页面
    const setCk = issued ? ['tid=' + uid + '; Path=/; Max-Age=31536000; SameSite=Lax', chatSigCookie(uid, chatSig(uid))] : [];
    const ck = cookies(req);
    if (ck.nt !== '1') {
      const sv = STATS.visitorId(ck.vid, clientIp(req), String(req.headers['user-agent'] || ''));
      let from = ''; try { from = STATS.normPath(new URL(String(req.headers.referer || '')).pathname); } catch (e) {}
      STATS.record({ k: 'chat', v: sv.vid, p: from });
      if (sv.fresh) setCk.push(vidCookie(sv.vid));
    }
    // 首帧先把 uid 告诉前端，让它存下来（刷新后认得出同一个人）
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff', 'X-UID': uid,
      ...(setCk.length ? { 'Set-Cookie': setCk } : {}),
    });
    res.write('data: ' + JSON.stringify({ uid, ...(issued ? { first: true } : {}) }) + '\n\n');
    const dec = new TextDecoder(); let buf = '', reply = '';
    // 上游按 token 吐字，攒成整句/整短语再发（切点只落在标点上，不劈开单词和联系方式），每块出口再过一遍脱敏
    const chunks = CHUNKER.create({
      redact: KB.redact,
      emit: out => { reply += out; res.write('data: ' + JSON.stringify({ content: out }) + '\n\n'); },
    });
    try {
      for await (const chunk of up.body) {
        buf += dec.decode(chunk, { stream: true });
        let i;
        while ((i = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
          if (!line.startsWith('data:')) continue;
          const data = line.slice(5).trim();
          if (data === '[DONE]') continue;
          try {
            const t = JSON.parse(data).choices[0].delta.content;
            if (t) chunks.push(t);
          } catch (e) {}
        }
      }
    } catch (e) {}
    chunks.end();
    res.write('data: [DONE]\n\n'); res.end();

    // ---- 收尾：记回复、提炼事实（异步，不阻塞用户）----
    try {
      if (reply) MEM.appendTurn(USERS, uid, 'assistant', reply);
      MEM.trimLog(USERS, uid);
      // 重新读档再存，避免覆盖上一轮异步提炼刚写入的 facts
      const cur0 = MEM.loadProfile(USERS, uid);
      cur0.visits = ud.visits; cur0.turns = ud.turns; cur0.lastSeen = new Date().toISOString();
      MEM.saveProfile(USERS, uid, cur0);
    } catch (e) {}
    if (ud.turns % MEM.EXTRACT_EVERY === 0) {
      // 用最近 12 条流水做一次提炼，失败静默
      (async () => {
        try {
          const recent = MEM.recentTurns(USERS, uid, 12);
          if (recent.length < 4) return;
          const got = await EXT.extractFacts({ url: DS_URL, key: DS_KEY, model: DS_MODEL, turns: recent });
          if (!got.length) return;
          const cur = MEM.loadProfile(USERS, uid);
          cur.facts = MEM.mergeFacts(cur.facts, got);
          MEM.saveProfile(USERS, uid, cur);
        } catch (e) {}
      })();
    }
    return;
  }
  // 拉回这个人的对话历史（刷新页面后前端用它恢复）
  // 鉴权：uid 会落进 localStorage / 日志 / 分享链接，绝不能只凭 uid 就给内容。
  // 只认两种身份：(a) csig cookie 的 HMAC 签名对得上（浏览器自己，伪造不了）；
  //              (b) 管理 token。
  // 老访客的 csig 可能还没有（这次上线之前来的），所以签名缺失时不直接拒，
  // 而是补发一个——但前提是请求来自同源页面。这样老访客无缝过渡，脚本仍然拿不到。
  if (url === '/api/chat/history' && req.method === 'GET') {
    const q = new URL(req.url, 'http://x').searchParams;
    const uid = String(q.get('uid') || '');
    if (!MEM.uidOk(uid) || !fs.existsSync(MEM.paths(USERS, uid).profile)) {
      return send(res, 200, { uid: '', messages: [], visits: 0 });
    }
    const ck = cookies(req);
    const host = String(req.headers.host || '');
    const ref = String(req.headers.referer || '');
    const fromPage = req.headers['sec-fetch-site'] === 'same-origin'
      || (!!host && !!ref && (ref.startsWith('https://' + host + '/') || ref.startsWith('http://' + host + '/')));
    const signed = chatSigOk(req, uid);
    const tidOk = String(ck.tid || '') === uid;
    // 已经签过名的老访客→直接放行；还没签名的→只有同源页面才补发签名（迁移期用）
    const needIssue = !signed && !String(ck.csig || '').length;
    const allow = signed || authed(req) || (needIssue && fromPage && tidOk);
    if (!allow) return send(res, 404, { error: '对话不存在' });
    const extra = needIssue && allow ? { 'Set-Cookie': chatSigCookie(uid, chatSig(uid)) } : undefined;
    const n = Math.max(1, Math.min(40, parseInt(q.get('n'), 10) || 20));
    const ud = MEM.loadProfile(USERS, uid);
    const msgs = MEM.recentTurns(USERS, uid, n).map(m => ({ role: m.role, content: m.content }));
    return send(res, 200, {
      uid, messages: msgs, visits: ud.visits || 0,
      lastSeen: ud.lastSeen || '', facts: (ud.facts || []).length,
    }, 'application/json; charset=utf-8', extra);
  }
  // 忘掉我：清掉这个 uid 的全部记忆（给访客的退出权利，也方便自己测）
  if (url === '/api/chat/reset' && req.method === 'POST') {
    let o = {};
    try { o = JSON.parse(await readBody(req, 2000)); } catch (e) {}
    const uid = String(o.uid || '');
    if (!MEM.uidOk(uid)) return send(res, 400, { error: 'uid 不对' });
    for (const k of ['profile', 'log', 'meta', 'chat']) {
      const f = MEM.paths(USERS, uid)[k];
      try { if (fs.existsSync(f)) fs.unlinkSync(f); } catch (e) {}
    }
    return send(res, 200, { ok: true }, 'application/json; charset=utf-8');
  }
  // ---- 后台：访客对话记录 ----
  if (url === '/api/admin/chats' && req.method === 'GET') {
    if (!authed(req)) return send(res, 401, { error: '未登录或登录已过期' });
    const list = MEM.listUsers(USERS), today = new Date().toISOString().slice(0, 10);
    return send(res, 200, { visitors: list.length, messages: list.reduce((s, x) => s + x.turns, 0), activeToday: list.filter(x => String(x.lastSeen).slice(0, 10) === today).length, list });
  }
  const chatM = url.match(/^\/api\/admin\/chats\/([a-f0-9]{24,48})$/);
  if (chatM && req.method === 'GET') {
    if (!authed(req)) return send(res, 401, { error: '未登录或登录已过期' });
    const d = MEM.loadProfile(USERS, chatM[1]);
    return send(res, 200, { uid: chatM[1], firstSeen: d.firstSeen || '', lastSeen: d.lastSeen || '', visits: d.visits || 0, messages: MEM.readChat(USERS, chatM[1]) });
  }
  // ---- 知识库：后台只读查看 + 命令行写入 ----
  if (url === '/api/admin/kb' && req.method === 'GET') {
    if (!authed(req)) return send(res, 401, { error: '未登录或登录已过期' });
    return send(res, 200, { stats: KB.stats(), docs: KB.list(), quarantine: KB.quarantined().length });
  }
  if (url === '/api/admin/kb/search' && req.method === 'GET') {
    if (!authed(req)) return send(res, 401, { error: '未登录或登录已过期' });
    const q = new URL(req.url, 'http://x').searchParams;
    const query = String(q.get('q') || '').slice(0, 200);
    const k = Math.max(1, Math.min(20, parseInt(q.get('k'), 10) || 6));
    if (!query.trim()) return send(res, 400, { error: '请给出 q' });
    const t0 = Date.now();
    return send(res, 200, { query, ms: Date.now() - t0, hits: KB.search(query, k) });
  }
  if (url === '/api/admin/kb/quarantine' && req.method === 'GET') {
    if (!authed(req)) return send(res, 401, { error: '未登录或登录已过期' });
    return send(res, 200, { list: KB.quarantined().slice(-100) });
  }
  if (url === '/api/kb/ingest' && req.method === 'POST') {
    if (!authed(req)) return send(res, 401, { error: '未登录或登录已过期' });
    let o;
    try { o = JSON.parse(await readBody(req, 9 * 1024 * 1024)); } catch (e) { return send(res, 400, { error: '内容太大或不是合法 JSON' }); }
    const items = Array.isArray(o && o.items) ? o.items : [o];
    if (items.length > 2000) return send(res, 413, { error: '单次最多 2000 篇，请分批' });
    let results;
    try { results = KB.addMany(items); } catch (e) { return send(res, 500, { error: '入库失败：' + e.message }); }
    return send(res, results.some(x => x.ok) ? 200 : 422, { results });
  }
  const kbDel = url.match(/^\/api\/kb\/doc\/([a-z0-9一-龥-]{1,64})$/);
  if (kbDel && req.method === 'DELETE') {
    if (!authed(req)) return send(res, 401, { error: '未登录或登录已过期' });
    return send(res, 200, KB.remove(kbDel[1]));
  }
  if (url === '/api/kb/compact' && req.method === 'POST') {
    if (!authed(req)) return send(res, 401, { error: '未登录或登录已过期' });
    return send(res, 200, { ok: true, stats: KB.compact() });
  }
  // ---- 读者账号：注册、登录、退出、当前登录状态 ----
  if (url === '/api/user/register' && req.method === 'POST') {
    if (!isJson(req)) return send(res, 415, { error: '请求格式不对' });
    const ip = clientIp(req);
    if (limited(regHits, ip, 3600e3, 5, true)) return send(res, 429, { error: '注册太频繁了，请稍后再试' });
    let o = {}; try { o = JSON.parse(await readBody(req, 2000)) || {}; } catch (e) { return send(res, 400, { error: '请求格式不对' }); }
    const r = await READERS.register({ phone: o.phone, wechat: o.wechat, password: o.password });
    if (!r.ok) return send(res, r.code === 'exists' ? 409 : 400, { error: r.error });
    limited(regHits, ip, 3600e3, 5);
    return send(res, 200, { ok: true, user: READERS.pub(r.user, true) }, null, { 'Set-Cookie': userCookie(req, READERS.issue(r.user), READERS.TTL_MS / 1000) });
  }
  if (url === '/api/user/login' && req.method === 'POST') {
    if (!isJson(req)) return send(res, 415, { error: '请求格式不对' });
    const ip = clientIp(req);
    let o = {}; try { o = JSON.parse(await readBody(req, 2000)) || {}; } catch (e) { return send(res, 400, { error: '请求格式不对' }); }
    const pk = 'p:' + require('./lib/users').normPhone(o.phone).slice(0, 20);
    // 同一 IP 或同一手机号 15 分钟内输错 10 次，先歇一会儿
    if (limited(userFails, ip, 15 * 60e3, 10, true) || limited(userFails, pk, 15 * 60e3, 10, true)) return send(res, 429, { error: '尝试次数过多，请 15 分钟后再试' });
    const r = await READERS.login(o.phone, o.password);
    if (!r.ok) { limited(userFails, ip, 15 * 60e3, 10); limited(userFails, pk, 15 * 60e3, 10); return send(res, 401, { error: '手机号或密码不对' }); }
    return send(res, 200, { ok: true, user: READERS.pub(r.user, true) }, null, { 'Set-Cookie': userCookie(req, READERS.issue(r.user), READERS.TTL_MS / 1000) });
  }
  if (url === '/api/user/logout' && req.method === 'POST') {
    return send(res, 200, { ok: true }, null, { 'Set-Cookie': userCookie(req, '', 0) });
  }
  if (url === '/api/user/me' && req.method === 'GET') {
    return send(res, 200, { user: READERS.pub(reader(req), true) }, null, { 'Cache-Control': 'private, no-store' });
  }
  // ---- 讲次阅读申请：读者在锁住的讲次底部点申请按钮 = 提交申请（暂不真付款）----
  if (url === '/api/lesson-requests' && req.method === 'POST') {
    if (!isJson(req)) return send(res, 415, { error: '请求格式不对' });
    const u = reader(req);
    if (!u) return send(res, 401, { error: '请先登录', login: true });
    let o = {}; try { o = JSON.parse(await readBody(req, 1000)) || {}; } catch (e) { return send(res, 400, { error: '请求格式不对' }); }
    const course = String(o.course || ''), no = parseInt(o.lesson, 10);
    let data = null; try { data = COURSE.load(ROOT, course); } catch (e) {}
    if (!data || !COURSE.lesson(data, no)) return send(res, 400, { error: '没有这一讲' });
    if (ACCESS.canRead(u.id, course, no)) return send(res, 200, { ok: true, status: 'approved' });
    if (limited(applyHits, u.id, 3600e3, 30)) return send(res, 429, { error: '申请太频繁了，请稍后再试' });
    const r = ACCESS.apply(u.id, course, no);
    return send(res, 200, { ok: true, status: r.req.status, fresh: r.fresh, at: r.req.at });
  }
  // ---- 审批：申请列表（脱敏），同意 / 拒绝，按条查看完整联系方式 ----
  // 老后台（ADMIN_PASSWORD token）和 /review 审批员（读者 cookie 里的 role）共用这套接口。
  if (url === '/api/admin/lesson-requests' && req.method === 'GET') {
    if (!mayReview(req)) return denyReview(req, res);
    // 手机号、微信号服务端直接脱敏下发，页面上拿不到明文；要看完整得单独调 contact 接口（会写审计日志）
    const list = ACCESS.list().map(r => {
      const u = READERS.byId(r.uid);
      return Object.assign({
        id: r.id,
        phone: u ? maskPhone(u.phone) : '（账号已删除）',
        wechat: u ? maskWechat(u.wechat) : '',
        course: r.course, lesson: r.lesson, at: r.at, status: r.status, decidedAt: r.decidedAt || null,
        href: COURSE.lessonUrl(r.course, r.lesson),
      }, lessonInfo(r.course, r.lesson));
    });
    const n = k => list.filter(r => r.status === k).length;
    return send(res, 200, { list, pending: n('pending'), approved: n('approved'), rejected: n('rejected'), users: READERS.list().length });
  }
  const lrm = url.match(/^\/api\/admin\/lesson-requests\/([a-f0-9]{10})$/);
  if (lrm && req.method === 'POST') {
    if (!mayReview(req)) return denyReview(req, res);
    let o = {}; try { o = JSON.parse(await readBody(req, 1000)) || {}; } catch (e) { return send(res, 400, { error: '请求格式不对' }); }
    try { const r = ACCESS.decide(lrm[1], String(o.action || '')); return r ? send(res, 200, { ok: true, status: r.status }) : send(res, 404, { error: '没有这条申请' }); } catch (e) { return send(res, 400, { error: e.message }); }
  }
  // 单条完整联系方式：一次只给一条，且每次查看都记审计日志（谁、什么时候、从哪个 IP 看的）
  const lrc = url.match(/^\/api\/admin\/lesson-requests\/([a-f0-9]{10})\/contact$/);
  if (lrc && req.method === 'GET') {
    if (!mayReview(req)) return denyReview(req, res);
    const r = ACCESS.byId(lrc[1]);
    if (!r) return send(res, 404, { error: '没有这条申请' });
    const u = READERS.byId(r.uid);
    const viewer = staff(req) || null, tokenOk = !viewer && authed(req);
    auditContact({
      requestId: r.id,
      uid: viewer ? viewer.id : null,
      role: viewer ? viewer.role : 'password',
      ip: clientIp(req),
      ua: String(req.headers['user-agent'] || ''),
      via: tokenOk ? 'ADMIN_PASSWORD' : 'reader-cookie',
    });
    return send(res, 200, { id: r.id, phone: u ? u.phone : '', wechat: u ? u.wechat : '' }, null, { 'Cache-Control': 'private, no-store' });
  }
  // ---- 给外部定时任务拉取新申请（站上不做任何推送）。只认 REVIEW_FEED_TOKEN，不认读者/后台登录态 ----
  if (url === '/api/review/pending' && req.method === 'GET') {
    const want = String(process.env.REVIEW_FEED_TOKEN || '');
    if (!want) return send(res, 503, { error: '服务未配置' }); // 没配 token 时宁可不服务，也不裸奔；不透露配置细节
    const qs = new URL(req.url, 'http://x').searchParams;
    const got = String(req.headers['x-review-token'] || qs.get('token') || '');
    if (!got || got.length !== want.length || !crypto.timingSafeEqual(Buffer.from(got), Buffer.from(want))) return send(res, 401, { error: 'token 不对' });
    const sinceRaw = qs.get('since') || '';
    let since = 0;
    if (sinceRaw) { const t = Date.parse(sinceRaw); if (!Number.isFinite(t)) return send(res, 400, { error: 'since 要是 ISO 时间戳' }); since = t; }
    const items = ACCESS.list()
      .filter(r => r.status === 'pending' && (!since || Date.parse(r.at) > since))
      .map(r => {
        const u = READERS.byId(r.uid), info = lessonInfo(r.course, r.lesson);
        // 严格只给脱敏值：不带 uid、不带明文手机号/微信号
        return {
          id: r.id, phoneMasked: u ? maskPhone(u.phone) : '', wechatMasked: u ? maskWechat(u.wechat) : '',
          course: r.course, courseTitle: info.courseTitle, lesson: r.lesson, lessonTitle: info.lessonTitle,
          at: r.at, href: COURSE.lessonUrl(r.course, r.lesson),
        };
      });
    return send(res, 200, { pending: items.length, items }, null, { 'Cache-Control': 'no-store' });
  }
  // ---- 评论：访客提交先进待审，审核通过才对外显示 ----
  const CF = path.join(ROOT, 'data', 'comments.json');
  const loadC = () => { try { const a = JSON.parse(fs.readFileSync(CF, 'utf-8')); return Array.isArray(a) ? a : []; } catch (e) { return []; } };
  const saveC = a => { fs.mkdirSync(path.dirname(CF), { recursive: true }); fs.writeFileSync(CF + '.tmp', JSON.stringify(a, null, 2)); fs.renameSync(CF + '.tmp', CF); };
  const cmP = url.match(/^\/api\/posts\/([a-z0-9][a-z0-9-]{0,63})\/comments$/);
  if (cmP) {
    const pid = cmP[1];
    let post = null; try { post = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'posts', pid + '.json'), 'utf-8')); } catch (e) {}
    if (!post || post.published === false) return send(res, 404, { error: '文章不存在' });
    if (req.method === 'GET') return send(res, 200, loadC().filter(c => c.postId === pid && c.status === 'approved').sort((a, b) => String(a.at).localeCompare(String(b.at))).map(c => ({ id: c.id, name: c.name, content: c.content, at: c.at })));
    if (req.method === 'POST') {
      const ip = clientIp(req), now = Date.now(), h = (commentHits.get(ip) || []).filter(t => now - t < 3600000);
      if (h.length >= 5) return send(res, 429, { error: '留言太频繁了，请稍后再试。' });
      let o; try { o = JSON.parse(await readBody(req, 5000)); } catch (e) { return send(res, 400, { error: '请求格式不对' }); }
      if (o && o.website) return send(res, 200, { ok: true, pending: true }); // 蜜罐字段，真人不会填
      const name = String((o && o.name) || '').trim().slice(0, 30), content = String((o && o.content) || '').trim().slice(0, 1000);
      if (!name || content.length < 2) return send(res, 400, { error: '请填写昵称和留言内容' });
      const all = loadC();
      if (all.filter(c => c.status === 'pending').length >= 200) return send(res, 503, { error: '待审留言太多，请稍后再来。' });
      all.push({ id: crypto.randomBytes(6).toString('hex'), postId: pid, postTitle: String(post.title || ''), name, content, status: 'pending', at: new Date().toISOString() });
      saveC(all); h.push(now); commentHits.set(ip, h); if (commentHits.size > 5000) commentHits.clear();
      return send(res, 200, { ok: true, pending: true });
    }
  }
  if (url === '/api/admin/comments' && req.method === 'GET') {
    if (!authed(req)) return send(res, 401, { error: '未登录或登录已过期' });
    const st = new URL(req.url, 'http://x').searchParams.get('status') || 'pending', all = loadC();
    return send(res, 200, { pending: all.filter(c => c.status === 'pending').length, list: all.filter(c => st === 'all' || c.status === st).sort((a, b) => String(b.at).localeCompare(String(a.at))) });
  }
  const cmA = url.match(/^\/api\/admin\/comments\/([a-f0-9]{12})$/);
  if (cmA && (req.method === 'POST' || req.method === 'DELETE')) {
    if (!authed(req)) return send(res, 401, { error: '未登录或登录已过期' });
    const all = loadC(), i = all.findIndex(c => c.id === cmA[1]);
    if (i < 0) return send(res, 404, { error: '留言不存在' });
    if (req.method === 'DELETE') all.splice(i, 1);
    else {
      let o = {}; try { o = JSON.parse(await readBody(req, 1000)); } catch (e) {}
      if (!['approved', 'rejected', 'pending'].includes(o.status)) return send(res, 400, { error: 'status 只能是 approved、rejected、pending' });
      all[i].status = o.status;
    }
    saveC(all);
    return send(res, 200, { ok: true });
  }
  if (url === '/api/upload' && req.method === 'POST') {
    if (!authed(req)) return send(res, 401, { error: '未登录或登录已过期' });
    let o;
    try { o = JSON.parse(await readBody(req, 14000000)); } catch (e) { return send(res, 400, { error: '图片太大或格式不对（上限约 10MB）' }); }
    const ext = String(o.name || '').toLowerCase().match(/\.(png|jpe?g|gif|webp)$/);
    if (!ext || typeof o.data !== 'string') return send(res, 400, { error: '只支持 png、jpg、gif、webp 图片' });
    const buf = Buffer.from(o.data, 'base64');
    if (!buf.length || buf.length > 10485760) return send(res, 400, { error: '图片不能超过 10MB' });
    const dir = path.join(PUB, 'posts-img', 'uploads');
    fs.mkdirSync(dir, { recursive: true });
    const fn = Date.now().toString(36) + crypto.randomBytes(3).toString('hex') + '.' + ext[1];
    fs.writeFileSync(path.join(dir, fn), buf);
    return send(res, 200, { url: '/posts-img/uploads/' + fn });
  }
  if (url === '/api/site' && req.method === 'GET') {
    return send(res, 200, fs.readFileSync(DATA, 'utf-8'));
  }
  if (url === '/api/fde' && req.method === 'GET') {
    try { return send(res, 200, fs.readFileSync(path.join(ROOT, 'data', 'fde.json'), 'utf-8')); }
    catch (e) { return send(res, 500, { error: 'FDE 数据读取失败：' + e.message }); }
  }
  if (url === '/api/login' && req.method === 'POST') {
    const ip = clientIp(req), ua = req.headers['user-agent'] || '';
    let pw = '';
    try { const b = JSON.parse(await readBody(req, 2000)); pw = b && typeof b.password === 'string' ? b.password : ''; } catch (e) {} // 格式不对也按一次失败记
    const r = AUTH.login(pw, ip, ua); // 锁定判断、失败计数、写日志、签发带有效期的 token 都在 lib/auth.js 里
    if (r.ok) return send(res, 200, { token: r.token, expiresAt: r.expiresAt, expiresIn: Math.floor((r.expiresAt - Date.now()) / 1000) }, null, { 'Set-Cookie': NT_COOKIE }); // 标记站长浏览器，访问统计不计自己
    if (r.locked) return send(res, 429, { error: '尝试次数过多，该 IP 已被临时锁定，请 ' + Math.ceil(r.retryAfterSec / 60) + ' 分钟后再试' }, null, { 'Retry-After': String(r.retryAfterSec) });
    return send(res, 401, { error: '密码不对' + (r.remaining <= 2 ? '，再错 ' + r.remaining + ' 次将临时锁定' : '') });
  }
  if (url === '/api/logout' && req.method === 'POST') {
    AUTH.logout(req.headers['x-token'], clientIp(req), req.headers['user-agent'] || '');
    return send(res, 200, { ok: true });
  }
  if (url === '/api/site' && req.method === 'PUT') {
    if (!authed(req)) return send(res, 401, { error: '未登录或登录已过期' });
    let obj;
    try { obj = JSON.parse(await readBody(req, 300000)); } catch (e) { return send(res, 400, { error: '内容不是合法 JSON' }); }
    if (!obj || typeof obj !== 'object' || !obj.profile || !Array.isArray(obj.projects)) return send(res, 400, { error: '缺少 profile 或 projects' });
    fs.mkdirSync(path.join(ROOT, 'data', 'backup'), { recursive: true });
    fs.copyFileSync(DATA, path.join(ROOT, 'data', 'backup', 'site-' + Date.now() + '.json'));
    const old = fs.readdirSync(path.join(ROOT, 'data', 'backup')).sort().slice(0, -30);
    old.forEach(f => fs.unlinkSync(path.join(ROOT, 'data', 'backup', f)));
    let disk = {}; try { disk = JSON.parse(fs.readFileSync(DATA, 'utf-8')); } catch (e) {} // 磁盘旧数据作为底，缺失字段原样保留
    const merged = mergeSite(disk, obj);
    fs.writeFileSync(DATA + '.tmp', JSON.stringify(merged, null, 2));
    fs.renameSync(DATA + '.tmp', DATA);
    return send(res, 200, { ok: true });
  }
  const POSTS = path.join(ROOT, 'data', 'posts');
  const idOk = id => /^[a-z0-9][a-z0-9-]{0,63}$/.test(id || '');
  const readPost = id => JSON.parse(fs.readFileSync(path.join(POSTS, id + '.json'), 'utf-8'));
  const TAGS = ['original', 'paper', 'news'], tagOf = p => TAGS.includes(p.tag) ? p.tag : 'original'; // 缺省或未知标签一律视为原创
  const listPosts = () => { // 读取全部文章（含草稿），列表和标签计数共用
    fs.mkdirSync(POSTS, { recursive: true });
    return fs.readdirSync(POSTS).filter(f => f.endsWith('.json')).map(f => {
      try { const p = readPost(f.slice(0, -5)); return { id: p.id, title: p.title, date: p.date, summary: p.summary, shortTitle: p.shortTitle || '', tag: tagOf(p), createdAt: p.createdAt || '', published: p.published !== false }; } catch (e) { return null; }
    }).filter(Boolean);
  };
  if (url === '/api/posts' && req.method === 'GET') {
    const tag = new URL(req.url, 'http://x').searchParams.get('tag') || 'all'; // url 已去掉 query，这里单独解析
    if (tag !== 'all' && !TAGS.includes(tag)) return send(res, 400, { error: '标签只能是 all、original、paper、news' });
    const list = listPosts().filter(p => p.published || authed(req)).filter(p => tag === 'all' || p.tag === tag).sort((a, b) => String(b.date).localeCompare(String(a.date)));
    return send(res, 200, list);
  }
  if (url === '/api/tags' && req.method === 'GET') { // 各标签计数，只统计已发布
    const c = { original: 0, paper: 0, news: 0 };
    listPosts().filter(p => p.published).forEach(p => c[p.tag]++);
    return send(res, 200, c);
  }
  const m = url.match(/^\/api\/posts\/([^/]+)$/);
  if (m) {
    const id = m[1];
    if (!idOk(id)) return send(res, 400, { error: '文章 ID 只能用小写字母、数字和短横线' });
    const file = path.join(POSTS, id + '.json');
    if (req.method === 'GET') {
      if (!fs.existsSync(file)) return send(res, 404, { error: '文章不存在' });
      const p = readPost(id);
      if (p.published === false && !authed(req)) return send(res, 404, { error: '文章不存在' });
      return send(res, 200, p);
    }
    if (!authed(req)) return send(res, 401, { error: '未登录或登录已过期' });
    if (req.method === 'PUT') {
      let o;
      try { o = JSON.parse(await readBody(req, 600000)); } catch (e) { return send(res, 400, { error: '内容不是合法 JSON' }); }
      if (!o || !String(o.title || '').trim()) return send(res, 400, { error: '标题不能为空' });
      fs.mkdirSync(POSTS, { recursive: true });
      const prev = (() => { try { return readPost(id); } catch (e) { return {}; } })(); // 原文件（不存在或损坏则为空），用于保留 tag/link/source/createdAt
      if (o.tag != null && !TAGS.includes(o.tag)) return send(res, 400, { error: '标签只能是 original、paper、news' }); // 传了非法值不静默降级
      const post = { id, title: String(o.title).trim(), date: String(o.date || '').trim(), tag: o.tag != null ? o.tag : tagOf(prev), summary: String(o.summary || '').trim(), body: String(o.body || '') }; // tag 缺失则沿用原文件，新建默认 original
      const isNew = !fs.existsSync(file), str = v => (typeof v === 'string' ? v.trim() : ''), okTime = v => typeof v === 'string' && v && !isNaN(Date.parse(v)); // 非字符串的 link/source 当没传
      const shortTitle = Array.from(str(o.shortTitle)).slice(0, 8).join(''); // shortTitle：分享卡片主词（2~4 汉字），可选；传空字符串表示清除，超长截到 8 字
      const link = str(o.link) || str(prev.link), source = str(o.source) || str(prev.source); // 请求体优先，其次原文件
      if (shortTitle) post.shortTitle = shortTitle;
      if (link) post.link = link;
      if (source) post.source = source;
      post.published = o.published !== false;
      const createdAt = prev.createdAt || (okTime(o.createdAt) ? o.createdAt : (isNew ? new Date().toISOString() : '')); // 已有文章保留原值不刷新；新建取请求体，没传则当前时间
      if (createdAt) post.createdAt = createdAt;
      fs.writeFileSync(file + '.tmp', JSON.stringify(post, null, 2));
      fs.renameSync(file + '.tmp', file);
      return send(res, 200, { ok: true });
    }
    if (req.method === 'DELETE') {
      if (fs.existsSync(file)) fs.unlinkSync(file);
      return send(res, 200, { ok: true });
    }
  }
  return send(res, 404, { error: 'not found' });
}

const PAGES = require('./lib/pages'), SITEMAP = require('./lib/sitemap'), GEO = require('./lib/geo'), CARD = require('./lib/card');
const LLMS = require('./lib/llms'), MDVIEW = require('./lib/mdview');
http.createServer(async (req, res) => {
  try {
    let url = decodeURIComponent(req.url.split('?')[0]);
    // GEO 自检：需要后台登录；默认审本机，?target=live 审正式地址
    if (url === '/api/admin/geo-audit' && req.method === 'GET') {
      if (!authed(req)) return send(res, 401, { error: '未登录或登录已过期' });
      const r = await GEO.run(ROOT, PORT, new URL(req.url, 'http://x').searchParams.get('target'));
      return send(res, r.status, r.body);
    }
    // SSR 自检：三个数据直出页各渲染一次，统计字节数 / <article 个数 / 「加载中」残留；部署后的健康检查靠它判断直出是否真的生效。
    // 不需要登录，内容只有页面统计和直出失败的报错
    if (url === '/api/ssr-health' && req.method === 'GET') {
      const checks = {};
      for (const p of ['/fde', '/inference', '/compute']) {
        try {
          const r = PAGES.build(ROOT, p), h = r && r.html ? String(r.html) : '';
          checks[p] = { bytes: Buffer.byteLength(h), articles: (h.match(/<article/g) || []).length, loading: h.split('加载中').length - 1 };
        } catch (e) {
          checks[p] = { bytes: 0, articles: 0, loading: 0, error: e.message };
        }
      }
      const ok = Object.values(checks).every(c => !c.error && c.bytes > 20000 && c.loading === 0);
      return send(res, ok ? 200 : 503, { ok, errors: PAGES.ssrErrors, checks });
    }
    if (url.startsWith('/api/')) return await api(req, res, url);
    // /llms.txt：给 AI 读的站点索引，每次现生成。.txt 不在 MIME 表里，静态分支会当成 octet-stream，所以这里显式指定类型
    if (url === '/llms.txt') return send(res, 200, LLMS.render(ROOT), 'text/plain; charset=utf-8');
    // 任意页面的 Markdown 版本：?md 或 Accept: text/markdown。拿不到内容时静默退回下面的普通 HTML 渲染
    // 注意 url 在上面已经去掉 query，判断 ?md 要回到原始 req.url
    if (req.method === 'GET') {
      const wantsMd = /[?&]md(=|&|$)/.test(String(req.url || '')) || /text\/markdown/i.test(String(req.headers.accept || ''));
      if (wantsMd) {
        const r = MDVIEW.render(ROOT, url);
        if (r && r.ok) return send(res, 200, r.markdown, 'text/markdown; charset=utf-8', { 'Cache-Control': 'no-store' });
      }
    }
    // 动态 sitemap：每次请求都从真实路由和已发布文章现生成
    if (url === '/sitemap.xml') return send(res, 200, SITEMAP.sitemapXml(ROOT), 'application/xml; charset=utf-8');
    // 每篇文章的分享卡片：/og/post/ID.png，服务端实时渲染，渲染失败退回全站默认图
    const ogm = url.match(/^\/og\/post\/([a-z0-9][a-z0-9-]{0,63})\.png$/);
    if (ogm) { const r = CARD.serve(ROOT, ogm[1]); return send(res, r.status, r.body, r.type, { 'Cache-Control': r.cache }); }
    // 旧的全文开通链接（/read/...）：按设备开通的机制已停用，改成登录后在讲次页申请
    if (url.startsWith('/read/')) {
      return send(res, 410, readPage('链接已停用', `<p>全文阅读改成了按讲申请：登录后，在想读的那一讲底部点“申请”提交申请，作者同意后就能读这一讲的全文。</p><p><a class='btn' href='/login'>登录 / 注册</a></p>`), 'text/html; charset=utf-8', { 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' });
    }
    // 微信网页授权登录：先占好位置，还没开通。以后在环境变量里配 WECHAT_APPID / WECHAT_SECRET 后在这里实现：
    //   /auth/wechat           → 302 到 open.weixin.qq.com/connect/oauth2/authorize（scope=snsapi_userinfo，state 防 CSRF）
    //   /auth/wechat/callback  → 用 code 换 access_token + openid，按 openid 找账号（users.json 里的 wechatOpenId），
    //                            找不到就引导绑定手机号；然后照常发登录 cookie（READERS.issue）
    if (url === '/auth/wechat' || url === '/auth/wechat/callback') {
      return send(res, 200, readPage('微信登录暂未开通', `<p>微信登录暂未开通，请先用手机号登录。</p><p><a class='btn' href='/login'>手机号登录</a></p>`), 'text/html; charset=utf-8', { 'Cache-Control': 'no-store' });
    }
    // 插图：不在开头三成里的图，只有开通了全文的设备才能取到
    const fgm = url.match(/^\/([a-z0-9][a-z0-9-]{0,47})\/([0-9]{1,3}_[0-9]{1,3})\.png$/);
    if (fgm) {
      const fi = COURSE.figInfo(ROOT, fgm[1], fgm[2]);
      if (fi && !fi.open && !canRead(req, fi.course, fi.no)) return send(res, 404, 'Not found', 'text/plain; charset=utf-8', { 'Cache-Control': 'private, no-store' });
    }
    // 前台页面：把正文和 meta 直出到 HTML；渲染失败返回 null，继续走下面的静态文件
    // 讲次页按读者登录状态和这一讲的授权决定下发多少正文，所以标 private + Vary: Cookie，任何共享缓存都不能把全文版给别人
    const u = /^\/courses\//.test(url) ? reader(req) : null;
    const pg = PAGES.render(ROOT, url, {
      canRead: (id, no) => !!u && ACCESS.canRead(u.id, id, no),
      gate: (id, no) => ({ user: READERS.pub(u), status: u ? ACCESS.statusOf(u.id, id, no) : null }),
    });
    if (pg) {
      const ck = cookies(req), old = pg.private ? OLD_READER_COOKIES.filter(k => ck[k] !== undefined) : [];
      const oldCk = old.length ? { 'Set-Cookie': old.map(k => k + '=; Path=/; Max-Age=0; SameSite=Lax; HttpOnly') } : {}; // 作废的旧 cookie 顺手清掉
      res.writeHead(pg.status, Object.assign({ 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache', 'X-Content-Type-Options': 'nosniff' }, pg.private ? { 'Cache-Control': 'private, no-cache', Vary: 'Cookie' } : {}, oldCk));
      return res.end(pg.html);
    }
    // /courses/<课程id> 没有单独页面，跳到课程目录里这门课的位置
    const cgm = url.match(/^\/courses\/([a-z0-9][a-z0-9-]{0,47})\/?$/);
    if (cgm && COURSE.load(ROOT, cgm[1])) { res.writeHead(301, { Location: '/courses#c-' + cgm[1] }); return res.end(); }
    if (url === '/') url = '/index.html';
    // 审批页 /review：读者账号登录（不是 ADMIN_PASSWORD）。没登录先去登录页，登录了但没有审批员角色返回 403 页面。
    // /review.html 也走同一道门，避免绕过 /review 直接拿静态页。
    if (url === '/review' || url === '/review/' || url === '/review.html') {
      const ru = reader(req);
      if (!ru) { res.writeHead(302, { Location: '/login?next=/review', 'Cache-Control': 'no-store' }); return res.end(); }
      if (REVIEW_ROLES.indexOf(ru.role) < 0) return send(res, 403, readPage('无权访问', '<p>这个页面只对审批员开放。当前账号 ' + maskPhone(ru.phone) + ' 还没有审批权限。</p><p>如果是作者本人，请确认注册手机号与环境变量 <code>REVIEWER_PHONE</code> 一致。</p>'), 'text/html; charset=utf-8');
      url = '/review.html';
    }
    if (url === '/admin') url = '/admin.html';
    if (url === '/admin/kb') url = '/kb.html';
    if (url === '/admin/stats') url = '/stats.html';
    if (url === '/posts') { res.writeHead(301, { Location: '/blog' }); return res.end(); }
    if (url === '/blog') url = '/blog.html';
    if (url === '/courses') url = '/courses.html';
    if (url === '/compute') url = '/compute.html';
    if (url === '/inference') url = '/inference.html';
    if (url === '/fde') url = '/fde.html';
    if (url === '/k12') url = '/k12.html';
    if (url === '/music') url = '/music.html';
    if (url === '/support') url = '/support.html';
    if (url === '/chat') url = '/chat.html';
    if (url === '/login') url = '/login.html';
    if (/^\/post\/[a-z0-9-]+$/.test(url)) url = '/post.html';
    const file = path.normalize(path.join(PUB, url));
    if (!file.startsWith(PUB + path.sep) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) return send(res, 404, 'Not found', 'text/plain; charset=utf-8');
    const ext = path.extname(file).toLowerCase();
    const hdr = { 'Content-Type': MIME[ext] || 'application/octet-stream', 'Cache-Control': 'no-cache', 'X-Content-Type-Options': 'nosniff' };
    // 音频需要 Range：iOS Safari 拿不到 206 就不播放、也不能拖进度条。只对 mp3 生效，其他静态文件行为不变
    if (ext === '.mp3') {
      const size = fs.statSync(file).size;
      hdr['Accept-Ranges'] = 'bytes';
      const m = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range || ''));
      if (m && (m[1] || m[2])) {
        let a = m[1] ? parseInt(m[1], 10) : size - parseInt(m[2], 10), b = m[1] && m[2] ? parseInt(m[2], 10) : size - 1;
        if (a < 0) a = 0;
        if (b >= size) b = size - 1;
        if (a > b) { res.writeHead(416, { 'Content-Range': 'bytes */' + size }); return res.end(); }
        res.writeHead(206, Object.assign(hdr, { 'Content-Range': 'bytes ' + a + '-' + b + '/' + size, 'Content-Length': b - a + 1 }));
        return fs.createReadStream(file, { start: a, end: b }).pipe(res);
      }
      hdr['Content-Length'] = size;
    }
    res.writeHead(200, hdr);
    fs.createReadStream(file).pipe(res);
  } catch (e) {
    send(res, 500, { error: '服务器出错' });
  }
}).listen(PORT, () => console.log('http://localhost:' + PORT));

// 分身后台轮询：每 60 秒醒一次。首次启动会自动补 daily_brief 的 07:00 周期定时器；
// 内部 setInterval 已 unref，不会拖住进程退出。
try {
  AGENT.start(AGENT_ROOT, { intervalMs: 60000 });
  console.log('[agent] 已启动，数据目录：' + path.join(AGENT_ROOT, 'data', 'agent'));
} catch (e) {
  console.warn('[agent] 启动失败：' + e.message);
}

// 知识库空的时候，用网站已公开的内容自动灌一次种子；已有内容就跳过，不覆盖命令行写入的东西
setImmediate(() => {
  try {
    if (KB.stats().docs > 0) return;
    const docs = require('./lib/kb/seed').fromSite(ROOT);
    let n = 0; for (const d of docs) { const r = KB.add(d); if (r.ok) n++; }
    console.log('[kb] 空库初始化：灌入 ' + n + ' 篇网站内容');
  } catch (e) { console.warn('[kb] 初始化失败：' + e.message); }
});
