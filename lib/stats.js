// 访问统计：PV / UV / 分身访客，零依赖。
// 事件按天追加写到 <dir>/YYYY-MM-DD.jsonl（按北京时间切天），一行一个：
//   { t: 毫秒时间戳, k: 'pv' | 'chat', v: 访客 id, p: 页面路径, r: 来源 }
// r：'' 直接访问 / 书签，'=' 站内跳转，其余是外部来源的域名（只存域名，不存完整网址）。
// 页面访问和分身对话用同一个访客 id（cookie vid），所以 UV 是两者合起来去重，分身访客数是其中聊过天的人。
'use strict';
const fs = require('fs'), path = require('path'), crypto = require('crypto');

const BOT_UA = /bot|spider|crawl|slurp|curl|wget|python|java\/|go-http|okhttp|axios|node-fetch|httpclient|headless|phantom|puppeteer|playwright|selenium|lighthouse|pingdom|uptime|monitor|scan|preview|facebookexternalhit|bytespider|^$/i;
const VID_RE = /^[a-f0-9]{16}$/;
const PATH_RE = /^\/[A-Za-z0-9\-._~/%]{0,119}$/;

function create(opts) {
  const dir = opts.dir;
  const tzMs = (opts.tzOffsetHours == null ? 8 : opts.tzOffsetHours) * 3600e3;
  const maxDayBytes = opts.maxDayBytes || 32 * 1024 * 1024; // 单日文件上限，防刷爆磁盘
  const now = opts.now || Date.now;
  const salt = crypto.randomBytes(16).toString('hex'); // 只在内存里，不落盘：没 cookie 的访客当天按 IP+UA 哈希归并
  const cache = new Map(); // 已过去的日子不会再变，聚合结果缓存起来
  fs.mkdirSync(dir, { recursive: true });

  const dayOf = t => new Date(t + tzMs).toISOString().slice(0, 10);
  const fileOf = d => path.join(dir, d + '.jsonl');

  const isBot = ua => BOT_UA.test(String(ua || ''));

  // 访客 id：有合法 cookie 就用；没有就按「当天 + IP + UA」算一个稳定的，调用方再把它写回 cookie
  function visitorId(cookieVid, ip, ua) {
    if (VID_RE.test(String(cookieVid || ''))) return { vid: cookieVid, fresh: false };
    const h = crypto.createHash('sha256').update(salt + '|' + dayOf(now()) + '|' + ip + '|' + ua).digest('hex').slice(0, 16);
    return { vid: h, fresh: true };
  }

  function normPath(p) {
    p = String(p || '').split(/[?#]/)[0];
    if (p === '/index.html') p = '/';
    if (p.endsWith('.html')) p = p.slice(0, -5);
    if (!PATH_RE.test(p) || /^\/admin(\/|$)|^\/(kb|stats)$/.test(p)) return ''; // 后台页面不计
    return p;
  }

  // ref：track.js 报上来的来源——'=' 表示站内（浏览器自己比对过域名），否则是来源域名或完整网址；
  // selfHost：请求的 Host 头，再兜底比一次
  function normRef(ref, selfHost) {
    ref = String(ref || '').trim().slice(0, 500);
    if (!ref) return '';
    if (ref === '=') return '=';
    let host = ref;
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(ref)) { try { host = new URL(ref).hostname; } catch (e) { return ''; } }
    host = host.toLowerCase();
    if (!/^[a-z0-9.-]{1,253}$/.test(host)) return '';
    const bare = h => h.replace(/^(www|m)\./, '');
    const self = String(selfHost || '').toLowerCase().replace(/:\d+$/, '');
    if (self && bare(host) === bare(self)) return '=';
    return bare(host).slice(0, 80);
  }

  function record(ev) {
    const t = now(), d = dayOf(t), f = fileOf(d);
    try {
      if (fs.existsSync(f) && fs.statSync(f).size > maxDayBytes) return false;
      fs.appendFileSync(f, JSON.stringify({ t, k: ev.k, v: ev.v, p: ev.p || '', r: ev.r || '' }) + '\n');
      return true;
    } catch (e) { return false; }
  }

  function emptyDay() {
    return { pv: 0, msgs: 0, uv: new Set(), chat: new Set(), pages: new Map(), refs: new Map(), chatFrom: new Map() };
  }
  const bump = (m, key, vid) => {
    let x = m.get(key); if (!x) { x = { n: 0, v: new Set() }; m.set(key, x); }
    x.n++; x.v.add(vid);
  };

  function aggDay(d) {
    if (cache.has(d)) return cache.get(d);
    const a = emptyDay();
    let txt = '';
    try { txt = fs.readFileSync(fileOf(d), 'utf-8'); } catch (e) {}
    for (const line of txt.split('\n')) {
      if (!line) continue;
      let e; try { e = JSON.parse(line); } catch (x) { continue; }
      if (!e || !VID_RE.test(e.v)) continue;
      a.uv.add(e.v);
      if (e.k === 'pv') {
        a.pv++;
        bump(a.pages, e.p || '/', e.v);
        if (e.r !== '=') bump(a.refs, e.r || '', e.v); // 站内跳转不算来源
      } else if (e.k === 'chat') {
        a.msgs++; a.chat.add(e.v);
        bump(a.chatFrom, e.p || '(未知)', e.v);
      }
    }
    if (d < dayOf(now())) { cache.set(d, a); if (cache.size > 400) cache.delete(cache.keys().next().value); }
    return a;
  }

  // 最近 days 天（含今天）的汇总
  function summary(days) {
    days = Math.max(1, Math.min(365, parseInt(days, 10) || 30));
    const today = dayOf(now()), series = [];
    const all = emptyDay();
    const mergeMap = (dst, src) => { for (const [k, x] of src) { let y = dst.get(k); if (!y) { y = { n: 0, v: new Set() }; dst.set(k, y); } y.n += x.n; for (const v of x.v) y.v.add(v); } };
    for (let i = days - 1; i >= 0; i--) {
      const d = dayOf(now() - i * 86400e3), a = aggDay(d);
      series.push({ d, pv: a.pv, uv: a.uv.size, chatUv: a.chat.size, chatMsgs: a.msgs });
      all.pv += a.pv; all.msgs += a.msgs;
      for (const v of a.uv) all.uv.add(v);
      for (const v of a.chat) all.chat.add(v);
      mergeMap(all.pages, a.pages); mergeMap(all.refs, a.refs); mergeMap(all.chatFrom, a.chatFrom);
    }
    const top = (m, key, n) => [...m].map(([k, x]) => ({ [key]: k, n: x.n, uv: x.v.size })).sort((a, b) => b.uv - a.uv || b.n - a.n).slice(0, n);
    return {
      today, days, tz: 'UTC' + (tzMs >= 0 ? '+' : '-') + Math.abs(tzMs / 3600e3),
      series,
      total: { pv: all.pv, uv: all.uv.size, chatUv: all.chat.size, chatMsgs: all.msgs },
      pages: top(all.pages, 'p', 30),
      refs: top(all.refs, 'r', 30),
      chatFrom: top(all.chatFrom, 'p', 15),
    };
  }

  return { isBot, visitorId, normPath, normRef, record, summary, dayOf };
}

module.exports = { create, VID_RE };
