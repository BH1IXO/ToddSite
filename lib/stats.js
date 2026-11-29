// 访问统计：PV / UV / 分身访客 / IP 归属地 / 停留时长，零依赖。
// 事件按天追加写到 <dir>/YYYY-MM-DD.jsonl（按北京时间切天），一行一个：
//   { t: 毫秒时间戳, k: 'pv' | 'chat' | 'stay', v: 访客 id, p: 页面路径, r: 来源,
//     ip: 访客 IP, g: 归属地文本, gs: {c:城市,r:省,n:国家}, s: 停留毫秒 }
// r：'' 直接访问 / 书签，'=' 站内跳转，其余是外部来源的域名（只存域名，不存完整网址）。
// 页面访问和分身对话用同一个访客 id（cookie vid），所以 UV 是两者合起来去重，分身访客数是其中聊过天的人。
// ip/g 只在 opts.keepIp 为 true 时写；保留期由 purgeOlderThan 控制。
'use strict';
const fs = require('fs'), path = require('path'), crypto = require('crypto');

const BOT_UA = /bot|spider|crawl|slurp|curl|wget|python|java\/|go-http|okhttp|axios|node-fetch|httpclient|headless|phantom|puppeteer|playwright|selenium|lighthouse|pingdom|uptime|monitor|scan|preview|facebookexternalhit|bytespider|^$/i;
const VID_RE = /^[a-f0-9]{16}$/;
const PATH_RE = /^\/[A-Za-z0-9\-._~/%]{0,119}$/;
const MAX_STAY_MS = 4 * 3600e3; // 单次停留最多算 4 小时，防止页面挂一夜

function create(opts) {
  const dir = opts.dir;
  const tzMs = (opts.tzOffsetHours == null ? 8 : opts.tzOffsetHours) * 3600e3;
  const maxDayBytes = opts.maxDayBytes || 32 * 1024 * 1024; // 单日文件上限，防刷爆磁盘
  const now = opts.now || Date.now;
  const keepIp = opts.keepIp !== false; // 是否记录原始 IP（合规开关）
  const keepDays = opts.keepDays || 90; // 明细保留天数，超期自动删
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
      const row = { t, k: ev.k, v: ev.v, p: ev.p || '', r: ev.r || '' };
      // IP 与归属地：只在开启时写，且 IP 原文单独放，方便到期脱敏
      if (keepIp && ev.ip) {
        row.ip = String(ev.ip).slice(0, 45);
        if (ev.g) row.g = String(ev.g).slice(0, 60);
        if (ev.gs && (ev.gs.c || ev.gs.r || ev.gs.n)) {
          row.gs = { c: ev.gs.c || '', r: ev.gs.r || '', n: ev.gs.n || '' };
        }
      }
      // 停留时长：只有 stay 事件带
      if (ev.k === 'stay' && ev.s > 0) row.s = Math.min(Math.round(ev.s), MAX_STAY_MS);
      fs.appendFileSync(f, JSON.stringify(row) + '\n');
      return true;
    } catch (e) { return false; }
  }

  // 删除超过保留期的明细文件。返回删掉的文件名。
  function purgeOlderThan(days) {
    const n = Math.max(1, parseInt(days, 10) || keepDays);
    const cutoff = dayOf(now() - n * 86400e3);
    const removed = [];
    let files = [];
    try { files = fs.readdirSync(dir); } catch (e) { return removed; }
    for (const f of files) {
      const m = /^(\d{4}-\d{2}-\d{2})\.jsonl$/.exec(f);
      if (!m) continue;
      if (m[1] < cutoff) {
        try { fs.unlinkSync(path.join(dir, f)); removed.push(f); cache.delete(m[1]); } catch (e) {}
      }
    }
    return removed;
  }

  function emptyDay() {
    return {
      pv: 0, msgs: 0, uv: new Set(), chat: new Set(),
      pages: new Map(), refs: new Map(), chatFrom: new Map(),
      cities: new Map(), ips: new Map(),
      stays: [], staySum: 0, stayN: 0, stayByVid: new Map(),
    };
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
        // 城市：归属地是异步解析的，同一个访客前几次可能还没解析出来。
        // 没解析出来的不记「未知」（否则「未知」会被重复计数、虚高），
        // 该访客解析成功后自然会被算进真实城市；确实一次都没解析到的，最后补一条「未知」。
        const cityKey = e.g || (e.gs && (e.gs.c || e.gs.r)) || '';
        if (cityKey) bump(a.cities, cityKey, e.v);
        // IP 明细（后台可见，按访客去重）
        if (e.ip) {
          let x = a.ips.get(e.ip);
          if (!x) { x = { n: 0, v: new Set(), g: '', last: 0, first: e.t, stays: [] }; a.ips.set(e.ip, x); }
          x.n++; x.v.add(e.v);
          if (e.t > x.last) x.last = e.t;
          if (e.t < x.first) x.first = e.t;
          if (e.g && !x.g) x.g = e.g; // 归属地后面才解析出来的，补上
        }
      } else if (e.k === 'chat') {
        a.msgs++; a.chat.add(e.v);
        bump(a.chatFrom, e.p || '(未知)', e.v);
      } else if (e.k === 'stay') {
        const s = Number(e.s) || 0;
        if (s > 0) { a.staySum += s; a.stayN++; a.stays.push(s); }
        // stay 事件也带 IP，直接汇到该 IP 的时长列表里
        if (s > 0 && e.ip) {
          let x = a.ips.get(e.ip);
          if (!x) { x = { n: 0, v: new Set(), g: '', last: 0, first: e.t, stays: [] }; a.ips.set(e.ip, x); }
          x.stays.push(s);
          if (e.g && !x.g) x.g = e.g;
        }
      }
    }
    // 停留时长中位数：比平均数抗极端值（有人开着标签页去吃饭）
    if (a.stays.length) {
      a.stays.sort((x, y) => x - y);
      const mid = a.stays.length >> 1;
      a.stayMedian = a.stays.length % 2 ? a.stays[mid] : Math.round((a.stays[mid - 1] + a.stays[mid]) / 2);
    } else a.stayMedian = 0;
    a.stayAvg = a.stayN ? Math.round(a.staySum / a.stayN) : 0;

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
      series.push({
        d, pv: a.pv, uv: a.uv.size, chatUv: a.chat.size, chatMsgs: a.msgs,
        stayAvg: a.stayAvg || 0, stayMedian: a.stayMedian || 0, stayN: a.stayN || 0,
      });
      all.pv += a.pv; all.msgs += a.msgs;
      all.staySum += a.staySum || 0; all.stayN += a.stayN || 0;
      for (const s of (a.stays || [])) all.stays.push(s);
      for (const v of a.uv) all.uv.add(v);
      for (const v of a.chat) all.chat.add(v);
      mergeMap(all.pages, a.pages); mergeMap(all.refs, a.refs); mergeMap(all.chatFrom, a.chatFrom);
      mergeMap(all.cities, a.cities);
      // IP 跨天合并
      for (const [ip, x] of (a.ips || new Map())) {
        let y = all.ips.get(ip);
        if (!y) { y = { n: 0, v: new Set(), g: x.g || '', last: 0, first: x.first, stays: [] }; all.ips.set(ip, y); }
        y.n += x.n; for (const v of x.v) y.v.add(v);
        if (x.last > y.last) y.last = x.last;
        if (x.first && (!y.first || x.first < y.first)) y.first = x.first;
        if (!y.g && x.g) y.g = x.g;
        if (x.stays && x.stays.length) y.stays = y.stays.concat(x.stays); // 停留时长跨天合并
      }
    }
    const top = (m, key, n) => [...m].map(([k, x]) => ({ [key]: k, n: x.n, uv: x.v.size })).sort((a, b) => b.uv - a.uv || b.n - a.n).slice(0, n);

    // 停留时长：中位数 + 平均 + 分档
    let stayMedian = 0, stayAvg = 0;
    if (all.stays.length) {
      all.stays.sort((x, y) => x - y);
      const mid = all.stays.length >> 1;
      stayMedian = all.stays.length % 2 ? all.stays[mid] : Math.round((all.stays[mid - 1] + all.stays[mid]) / 2);
      stayAvg = Math.round(all.staySum / all.stays.length);
    }
    const bucket = ms => ms < 10e3 ? '10 秒以内' : ms < 30e3 ? '10-30 秒' : ms < 60e3 ? '30-60 秒' : ms < 180e3 ? '1-3 分钟' : ms < 600e3 ? '3-10 分钟' : '10 分钟以上';
    const stayBuckets = new Map();
    for (const s of all.stays) bump(stayBuckets, bucket(s), '-');

    // 没解析到城市的访客补一条「未知」，保证城市分项加起来等于 UV
    const known = new Set();
    for (const x of all.cities.values()) for (const v of x.v) known.add(v);
    let unknownN = 0;
    const unknownV = new Set();
    for (const v of all.uv) if (!known.has(v)) { unknownN++; unknownV.add(v); }
    if (unknownN) all.cities.set('未知', { n: unknownN, v: unknownV });

    // IP 明细：按访问次数排序，最多 100 条。停留时长取该 IP 所有访客时长合并后的中位数
    const med = arr => {
      if (!arr || !arr.length) return 0;
      const s = arr.slice().sort((x, y) => x - y), m = s.length >> 1;
      return s.length % 2 ? s[m] : Math.round((s[m - 1] + s[m]) / 2);
    };
    const ipList = [...all.ips].map(([ip, x]) => ({
      ip, n: x.n, uv: x.v.size, g: x.g || '',
      first: x.first || 0, last: x.last || 0,
      stay: med(x.stays || []), stayN: (x.stays || []).length,
    })).sort((a, b) => b.n - a.n || b.last - a.last).slice(0, 100);

    return {
      today, days, tz: 'UTC' + (tzMs >= 0 ? '+' : '-') + Math.abs(tzMs / 3600e3),
      series,
      total: { pv: all.pv, uv: all.uv.size, chatUv: all.chat.size, chatMsgs: all.msgs },
      stay: {
        median: stayMedian, avg: stayAvg, n: all.stays.length,
        buckets: [...stayBuckets].map(([k, x]) => ({ b: k, n: x.v.size }))
          .sort((a, b) => ['10 秒以内', '10-30 秒', '30-60 秒', '1-3 分钟', '3-10 分钟', '10 分钟以上'].indexOf(a.b) - ['10 秒以内', '10-30 秒', '30-60 秒', '1-3 分钟', '3-10 分钟', '10 分钟以上'].indexOf(b.b)),
      },
      pages: top(all.pages, 'p', 30),
      refs: top(all.refs, 'r', 30),
      chatFrom: top(all.chatFrom, 'p', 15),
      cities: top(all.cities, 'c', 40),
      ips: ipList,
      privacy: { keepIp, keepDays },
    };
  }

  return { isBot, visitorId, normPath, normRef, record, summary, dayOf, purgeOlderThan, keepIp: () => keepIp, keepDays: () => keepDays };
}

module.exports = { create, VID_RE, MAX_STAY_MS };
