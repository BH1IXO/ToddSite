// 访问统计：PV / UV / 分身访客 / IP 归属地 / 停留时长 / 阅读深度 / 外链 / 离开位置，零依赖。
// 事件按天追加写到 <dir>/YYYY-MM-DD.jsonl（按北京时间切天），一行一个：
//   { t: 毫秒时间戳, k: 'pv' | 'chat' | 'stay' | 'read' | 'out' | 'leave',
//     v: 访客 id, p: 页面路径, r: 来源,
//     ip: 访客 IP, g: 归属地文本, gs: {c:城市,r:省,n:国家}, s: 停留毫秒,
//     d: 阅读/离开深度(0-100), h: 外链目标域名 }
// r：'' 直接访问 / 书签，'=' 站内跳转，其余是外部来源的域名（只存域名，不存完整网址）。
// 页面访问和分身对话用同一个访客 id（cookie vid），所以 UV 是两者合起来去重，分身访客数是其中聊过天的人。
// ip/g 只在 opts.keepIp 为 true 时写；保留期由 purgeOlderThan 控制。
'use strict';
const fs = require('fs'), path = require('path'), crypto = require('crypto'), readline = require('readline');

const BOT_UA = /bot|spider|crawl|slurp|curl|wget|python|java\/|go-http|okhttp|axios|node-fetch|httpclient|headless|phantom|puppeteer|playwright|selenium|lighthouse|pingdom|uptime|monitor|scan|preview|facebookexternalhit|bytespider|^$/i;
const VID_RE = /^[a-f0-9]{16}$/;
const PATH_RE = /^\/[A-Za-z0-9\-._~/%]{0,119}$/;
const MAX_STAY_MS = 4 * 3600e3; // 单次停留最多算 4 小时，防止页面挂一夜
const READ_LEVELS = [25, 50, 75, 100]; // 前端只在读完这四档时上报
const HOST_RE = /^[a-z0-9.-]{1,253}$/;

function create(opts) {
  const dir = opts.dir;
  const tzMs = (opts.tzOffsetHours == null ? 8 : opts.tzOffsetHours) * 3600e3;
  const maxDayBytes = opts.maxDayBytes || 32 * 1024 * 1024; // 单日文件上限，防刷爆磁盘
  const now = opts.now || Date.now;
  const keepIp = opts.keepIp !== false; // 是否记录原始 IP（合规开关）
  // 明细保留天数：0（或负数）= 永久保留，不自动删。没传这个参数也按永久保留（0）处理，和 server.js 口径一致。
  const keepDays = (opts.keepDays == null) ? 0 : opts.keepDays;
  const salt = crypto.randomBytes(16).toString('hex'); // 只在内存里，不落盘：没 cookie 的访客当天按 IP+UA 哈希归并
  const cache = new Map(); // 已过去的日子不会再变，聚合结果缓存起来
  const pathCountCache = new Map(); // p -> { n, at }，60 秒路径级缓存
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
      const k = String(ev.k || '');
      // 只认已知事件：磁盘里不落来路不明的 k
      // geofix：归属地后补修正事件。geo 是异步查的，写 pv 那一刻还查不到，
      //         查回来之后追加一条 geofix（只有 ip + g），聚合时会把 g 补到该 IP 上。
      // guard：防护层拦截流水，只计数，不算 PV/UV。
      if (!/^(pv|chat|stay|read|out|leave|geofix|guard)$/.test(k)) return false;
      const p = String(ev.p || '').slice(0, 120); // 前端路径上限 120，这里再兜一层
      // read / leave 只对文章详情页有意义；别让其他页面把阅读统计冲稀
      if ((k === 'read' || k === 'leave') && p.indexOf('/post/') !== 0) return false;
      if (fs.existsSync(f) && fs.statSync(f).size > maxDayBytes) return false;
      // geofix：只记 ip + 归属地，不参与 PV/UV 计数
      if (k === 'geofix') {
        if (!keepIp || !ev.ip) return false;
        const row = { t, k, v: ev.v || '', p: '', r: '' };
        row.ip = String(ev.ip).slice(0, 45);
        if (ev.g) row.g = String(ev.g).slice(0, 60);
        if (ev.gs && (ev.gs.c || ev.gs.r || ev.gs.n)) row.gs = { c: ev.gs.c || '', r: ev.gs.r || '', n: ev.gs.n || '' };
        fs.appendFileSync(f, JSON.stringify(row) + '\n');
        cache.delete(d); // 当天聚合缓存作废，下次重算才能看到新城市
        return true;
      }
      // guard：防护流水，只记原因，不算访问
      if (k === 'guard') {
        const row = { t, k, v: ev.v || '', p: String(ev.p || '').slice(0, 60), r: '' };
        fs.appendFileSync(f, JSON.stringify(row) + '\n');
        cache.delete(d);
        return true;
      }
      const row = { t, k, v: ev.v, p, r: ev.r || '' };
      // IP 与归属地：只在开启时写，且 IP 原文单独放，方便到期脱敏
      if (keepIp && ev.ip) {
        row.ip = String(ev.ip).slice(0, 45);
        if (ev.g) row.g = String(ev.g).slice(0, 60);
        if (ev.gs && (ev.gs.c || ev.gs.r || ev.gs.n)) {
          row.gs = { c: ev.gs.c || '', r: ev.gs.r || '', n: ev.gs.n || '' };
        }
      }
      if (k === 'stay') {
        // 停留时长：只有 stay 事件带
        if (!(ev.s > 0)) return false;
        row.s = Math.min(Math.round(ev.s), MAX_STAY_MS);
      } else if (k === 'read') {
        // 阅读深度只收四个固定档位，前端算出的其他值一律不要
        const lv = Number(ev.d);
        if (READ_LEVELS.indexOf(lv) < 0) return false;
        row.d = lv;
      } else if (k === 'leave') {
        // 离开位置：滚动百分比可能有浮点/越界，取整后 clamp 到 0-100
        row.d = Math.max(0, Math.min(100, Math.round(Number(ev.d) || 0)));
        row.s = Math.min(Math.max(0, Math.round(Number(ev.s) || 0)), MAX_STAY_MS);
      } else if (k === 'out') {
        // 外链只存域名：统一小写、去掉 www. 前缀，长度封顶，防止长串塞满磁盘
        let h = String(ev.h || '').trim().toLowerCase().replace(/^www\./, '');
        if (!HOST_RE.test(h)) return false;
        row.h = h.slice(0, 80);
      }
      fs.appendFileSync(f, JSON.stringify(row) + '\n');
      if (pathCountCache.size) pathCountCache.clear();
      return true;
    } catch (e) { return false; }
  }

  // 删除超过保留期的明细文件。返回删掉的文件名。
  // 0 或负数表示永久保留：一个文件都不删，直接返回空数组。
  // 不传 days 时用创建时配置的 keepDays。
  function purgeOlderThan(days) {
    const raw = (days == null || days === '') ? keepDays : parseInt(days, 10);
    const n = Number.isFinite(raw) ? raw : keepDays;
    if (!(n > 0)) return []; // 0 / 负数 = 永久保留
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
      cities: new Map(), ips: new Map(), citiesFix: new Map(), guard: 0,
      stays: [], staySum: 0, stayN: 0, stayByVid: new Map(),
      // 阅读行为：按文章路径分组，后面打分和后台都从这里取
      read: new Map(),        // p -> { d: {25,50,75,100}, sessions, v:Set }
      leaves: [],             // { p, d, s } 原始离开记录，量很小，直接存
      outHosts: new Map(),    // h -> { n, v:Set }
      outByPage: new Map(),   // p -> { n, v:Set }
      stayByPage: new Map(),  // p -> { sum, n }
      refByPage: new Map(),   // p -> Map(r -> { n, v:Set })
    };
  }
  const bump = (m, key, vid) => {
    let x = m.get(key); if (!x) { x = { n: 0, v: new Set() }; m.set(key, x); }
    x.n++; x.v.add(vid);
  };

  function aggDay(d) {
    if (cache.has(d)) return cache.get(d);
    const a = emptyDay();
    a.ipToVids = new Map(); // ip -> Set(vid)，geofix 后补归属地时反查是哪些访客
    let txt = '';
    try { txt = fs.readFileSync(fileOf(d), 'utf-8'); } catch (e) {}
    for (const line of txt.split('\n')) {
      if (!line) continue;
      let e; try { e = JSON.parse(line); } catch (x) { continue; }
      if (!e) continue;
      // geofix / guard 是辅助事件：不进 UV 去重，只补归属地 / 数拦截次数
      if (e.k === 'geofix') {
        if (e.ip && e.g) {
          let x = a.ips.get(e.ip);
          if (!x) { x = { n: 0, v: new Set(), g: '', last: 0, first: e.t, stays: [] }; a.ips.set(e.ip, x); }
          if (!x.g) x.g = e.g;
          x.last = Math.max(x.last, e.t);
          // 归属地后补：把这个 IP 名下真实访客记进城市分布
          const vs = a.ipToVids.get(e.ip);
          if (vs) for (const vid of vs) bump(a.cities, e.g, vid);
        }
        continue;
      }
      if (e.k === 'guard') { a.guard = (a.guard || 0) + 1; continue; }
      if (!VID_RE.test(e.v)) continue;
      a.uv.add(e.v);
      if (e.k === 'pv') {
        a.pv++;
        bump(a.pages, e.p || '/', e.v);
        if (e.r !== '=') bump(a.refs, e.r || '', e.v); // 站内跳转不算来源
        // 每篇文章的来源单独留一份：打分时「来源质量」按文章算，不能拿全站来源凑
        let rp = a.refByPage.get(e.p || '/');
        if (!rp) { rp = new Map(); a.refByPage.set(e.p || '/', rp); }
        bump(rp, e.r || '', e.v);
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
          let vs = a.ipToVids.get(e.ip);
          if (!vs) { vs = new Set(); a.ipToVids.set(e.ip, vs); }
          vs.add(e.v);
        }
      } else if (e.k === 'chat') {
        a.msgs++; a.chat.add(e.v);
        bump(a.chatFrom, e.p || '(未知)', e.v);
      } else if (e.k === 'stay') {
        const s = Number(e.s) || 0;
        if (s > 0) {
          a.staySum += s; a.stayN++; a.stays.push(s);
          // 每篇文章的停留单独累计：打分要拿「这篇读了多久」跟它的预估阅读时长比
          let sp = a.stayByPage.get(e.p || '');
          if (!sp) { sp = { sum: 0, n: 0 }; a.stayByPage.set(e.p || '', sp); }
          sp.sum += s; sp.n++;
        }
        // stay 事件也带 IP，直接汇到该 IP 的时长列表里
        if (s > 0 && e.ip) {
          let x = a.ips.get(e.ip);
          if (!x) { x = { n: 0, v: new Set(), g: '', last: 0, first: e.t, stays: [] }; a.ips.set(e.ip, x); }
          x.stays.push(s);
          if (e.g && !x.g) x.g = e.g;
        }
      } else if (e.k === 'read') {
        // 阅读深度：同一篇文章按档累计次数。session 数由各档最大值推出——
        // 一次页面加载在同一档最多报一次，读到 100% 必然也报过 25%，所以最高档的次数就是会话数。
        const lv = Number(e.d);
        if (READ_LEVELS.indexOf(lv) >= 0) {
          let x = a.read.get(e.p || '');
          if (!x) { x = { d: { 25: 0, 50: 0, 75: 0, 100: 0 }, v: new Set() }; a.read.set(e.p || '', x); }
          x.d[lv]++;
          x.v.add(e.v);
        }
      } else if (e.k === 'leave') {
        const pos = Math.max(0, Math.min(100, Math.round(Number(e.d) || 0)));
        a.leaves.push({ p: e.p || '', d: pos, s: Math.max(0, Number(e.s) || 0) });
      } else if (e.k === 'out') {
        // 外链：域名维度看全站，页面维度算每篇的外链点击率
        const h = String(e.h || '');
        if (h) {
          bump(a.outHosts, h, e.v);
          let x = a.outByPage.get(e.p || '');
          if (!x) { x = { n: 0, v: new Set() }; a.outByPage.set(e.p || '', x); }
          x.n++; x.v.add(e.v);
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
      // 阅读行为跨天合并
      for (const [p, x] of (a.read || new Map())) {
        let y = all.read.get(p);
        if (!y) { y = { d: { 25: 0, 50: 0, 75: 0, 100: 0 }, v: new Set() }; all.read.set(p, y); }
        for (const lv of READ_LEVELS) y.d[lv] += (x.d[lv] || 0);
        for (const v of x.v) y.v.add(v);
      }
      for (const x of (a.leaves || [])) all.leaves.push(x);
      mergeMap(all.outHosts, a.outHosts || new Map());
      mergeMap(all.outByPage, a.outByPage || new Map());
      for (const [p, x] of (a.stayByPage || new Map())) {
        let y = all.stayByPage.get(p);
        if (!y) { y = { sum: 0, n: 0 }; all.stayByPage.set(p, y); }
        y.sum += x.sum; y.n += x.n;
      }
      for (const [p, m] of (a.refByPage || new Map())) {
        let y = all.refByPage.get(p);
        if (!y) { y = new Map(); all.refByPage.set(p, y); }
        for (const [r, x] of m) {
          let z = y.get(r);
          if (!z) { z = { n: 0, v: new Set() }; y.set(r, z); }
          z.n += x.n; for (const v of x.v) z.v.add(v);
        }
      }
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

    // 阅读深度：文章路径取「有 read 记录」和「有 PV」的并集，
    // 这样没读到 25% 的文章也会以 sessions=0 出现，而不是从列表里消失。
    const leaveByPage = new Map();
    let leaveSum = 0;
    for (const x of all.leaves) {
      leaveSum += x.d;
      let y = leaveByPage.get(x.p);
      if (!y) { y = { n: 0, sum: 0 }; leaveByPage.set(x.p, y); }
      y.n++; y.sum += x.d;
    }
    const readPaths = new Set(all.read.keys());
    for (const p of all.pages.keys()) if (p.indexOf('/post/') === 0) readPaths.add(p);
    const readingPages = [...readPaths].map(p => {
      const x = all.read.get(p) || { d: {}, v: new Set() };
      const d = x.d;
      // 会话数 = 最高档次数。前端每档每页只报一次；读到高档必然也报过低档，
      // 所以 max 既等于「读到 25% 的次数」，也不会因为某档丢失而把分母算小。
      const sessions = Math.max(d[25] || 0, d[50] || 0, d[75] || 0, d[100] || 0);
      const page = all.pages.get(p), sp = all.stayByPage.get(p), op = all.outByPage.get(p), rp = all.refByPage.get(p), lv = leaveByPage.get(p);
      return {
        p, sessions,
        d25: d[25] || 0, d50: d[50] || 0, d75: d[75] || 0, d100: d[100] || 0,
        finishRate: sessions ? Math.round((d[100] || 0) / sessions * 1000) / 1000 : 0,
        readUv: x.v.size,
        pv: page ? page.n : 0, uv: page ? page.v.size : 0,
        stayN: sp ? sp.n : 0, stayAvg: sp && sp.n ? Math.round(sp.sum / sp.n) : 0,
        out: op ? op.n : 0, outUv: op ? op.v.size : 0,
        leaveN: lv ? lv.n : 0, leaveAvg: lv && lv.n ? Math.round(lv.sum / lv.n) : 0,
        refs: rp ? [...rp].map(([r, y]) => ({ r, n: y.n })).sort((a, b) => b.n - a.n) : [],
      };
    }).sort((a, b) => b.d100 - a.d100 || b.sessions - a.sessions || a.p.localeCompare(b.p));

    // 外链：按点击次数取前 20，uv 是该域名的去重访客数
    const outlinks = [...all.outHosts].map(([h, x]) => ({ h, n: x.n, uv: x.v.size }))
      .sort((a, b) => b.n - a.n || b.uv - a.uv || a.h.localeCompare(b.h)).slice(0, 20);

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
      // 新增字段只增不改：老后台读不到也不影响原有字段
      reading: {
        avgLeave: all.leaves.length ? Math.round(leaveSum / all.leaves.length) : 0,
        leaveN: all.leaves.length,
        pages: readingPages,
      },
      outlinks,
      privacy: { keepIp, keepDays },
    };
  }

  // ---- 逐条明细（后台「页面访问明细 / 访客 IP 明细」用）----
  // 流式读取 jsonl，按日期倒序（最新在前）；内存里只保留当前页的 ≤200 行，不会把整批文件读进来。
  // 行字段完全以 record() 实际写入的为准：t/k/v/p/r，可选 ip/g/gs/s/d/h。没有 UA。
  // 总条数边读边数。先扫一遍计数，再只对落在目标页里的那一天读第二遍。
  const maskIp = ip => 'ip_' + crypto.createHash('sha256').update(String(ip)).digest('hex').slice(0, 8);

  function eachLine(file, fn) {
    return new Promise(resolve => {
      let rl;
      try { rl = readline.createInterface({ input: fs.createReadStream(file, { encoding: 'utf-8' }), crlfDelay: Infinity }); }
      catch (e) { return resolve(); }
      rl.on('line', line => { if (line) { try { fn(line); } catch (e) {} } });
      rl.on('close', resolve);
      rl.on('error', resolve);
    });
  }

  async function listEvents(opts) {
    opts = opts || {};
    const type = opts.type === 'ip' ? 'ip' : 'page';
    const days = Math.max(1, Math.min(3650, parseInt(opts.days, 10) || 30));
    const ps = parseInt(opts.pageSize, 10);
    const pageSize = Math.min(200, ps > 0 ? ps : 50); // 默认 50，上限 200
    const page = Math.max(1, parseInt(opts.page, 10) || 1);
    const q = String(opts.path || '').trim().toLowerCase().slice(0, 120);

    // 只读需要的日期范围，且只读存在的文件
    const dates = [];
    for (let i = 0; i < days; i++) {
      const d = dayOf(now() - i * 86400e3);
      if (fs.existsSync(fileOf(d))) dates.push(d);
    }

    // 页面访问行和访客行都来自 pv 事件（只有它带路径、IP、归属地）
    const match = e => {
      if (!e || typeof e !== 'object' || e.k !== 'pv') return false;
      if (!VID_RE.test(e.v)) return false;
      if (q && String(e.p || '/').toLowerCase().indexOf(q) < 0) return false;
      return true;
    };

    // 第一遍：计数（流式，不保留行）
    const counts = new Array(dates.length).fill(0);
    let total = 0;
    for (let i = 0; i < dates.length; i++) {
      let c = 0;
      await eachLine(fileOf(dates[i]), line => {
        let e; try { e = JSON.parse(line); } catch (x) { return; }
        if (match(e)) c++;
      });
      counts[i] = c; total += c;
    }

    const start = (page - 1) * pageSize, end = start + pageSize;
    const rows = [];
    if (start < total) {
      let acc = 0;
      for (let i = 0; i < dates.length && rows.length < end - start; i++) {
        const c = counts[i];
        const blockStart = acc; acc += c;
        if (!c || acc <= start) continue;
        if (blockStart >= end) break;
        // 该文件倒序块内的 [a, b) 对应正向行号 [c-b, c-a)
        const a = Math.max(0, start - blockStart), b = Math.min(c, end - blockStart);
        const from = c - b, to = c - a;
        let m = 0;
        const picked = [];
        await eachLine(fileOf(dates[i]), line => {
          let e; try { e = JSON.parse(line); } catch (x) { return; }
          if (!match(e)) return;
          const idx = m++;
          if (idx >= from && idx < to) picked.push(e);
        });
        for (let j = picked.length - 1; j >= 0; j--) {
          const e = picked[j];
          const ip = keepIp && e.ip ? e.ip : '';
          const row = { t: e.t || 0, p: e.p || '/', r: e.r || '', vid: e.v };
          if (type === 'page') {
            row.g = e.g || (e.gs && (e.gs.c || e.gs.r)) || '';
          } else {
            row.ip = ip;
            row.g = e.g || (e.gs && (e.gs.c || e.gs.r)) || '';
            row.gs = e.gs || null;
            row.mask = ip ? maskIp(ip) : ('vid_' + e.v); // keepIp 关闭时的脱敏标识
            row.s = e.s || 0;
          }
          rows.push(row);
        }
      }
    }
    return { type, days, total, page, pageSize, rows };
  }

  // 某个路径的累计总浏览量（所有天数 pv 次数相加，不去重访客）。60 秒路径级缓存。
  function countPath(p) {
    const key = normPath(p);
    if (!key) return 0;
    const nowMs = Date.now();
    const c = pathCountCache.get(key);
    if (c && nowMs - c.at < 60000) return c.n;
    let n = 0;
    let files = [];
    try { files = fs.readdirSync(dir); } catch (e) { return 0; }
    for (const f of files) {
      const m = /^(\d{4}-\d{2}-\d{2})\.jsonl$/.exec(f);
      if (!m) continue;
      const day = aggDay(m[1]);
      const hit = day.pages.get(key);
      if (hit) n += hit.n;
    }
    pathCountCache.set(key, { n, at: nowMs });
    return n;
  }

  return { isBot, visitorId, normPath, normRef, record, summary, dayOf, purgeOlderThan, listEvents, countPath, keepIp: () => keepIp, keepDays: () => keepDays };
}

module.exports = { create, VID_RE, MAX_STAY_MS };
