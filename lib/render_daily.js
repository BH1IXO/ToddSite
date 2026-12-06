'use strict';
// 推理 / 算力专区的服务端直出：读 public/daily 下的 json，写出与 inference.html / compute.html 前端渲染一致的片段。
// 返回 {模板里的占位原文: 直出的 HTML}，交给 seo.inject 填进去；数据读不到就抛错，调用方退回只补 meta。
const fs = require('fs'), path = require('path');
const { esc } = require('./seo');

const arr = x => (Array.isArray(x) ? x : []);
const safeUrl = u => (/^https?:\/\//i.test(String(u || '')) ? String(u) : '#');
const load = (root, f) => {
  const d = JSON.parse(fs.readFileSync(path.join(root, 'public', 'daily', f), 'utf-8'));
  if (!d || typeof d !== 'object' || Array.isArray(d)) throw new Error(f + ' 结构不对');
  return d;
};
const stamp = d => `<span id="stamp">更新于 ${esc(d.updated || '')}</span>`;
const srcs = d => arr(d.sources).map(s => `<span class='src'>${esc(s.name)} · ${esc(s.mode)}</span>`).join('');
const money = n => '$' + (Number(n) >= 0.1 ? Number(n).toFixed(2) : String(Math.round(Number(n) * 1000) / 1000));
const priceText = p => {
  const a = p && typeof p.in_usd === 'number' && isFinite(p.in_usd) ? p.in_usd : null;
  const b = p && typeof p.out_usd === 'number' && isFinite(p.out_usd) ? p.out_usd : null;
  return a != null && b != null ? `${money(a)} / ${money(b)} 每百万 token` : '按需询价';
};

function inference(root) {
  const d = load(root, 'inference.json'), papers = latestFirst(arr(d.papers)); // 最新在前
  // 分组按钮顺序仍按原始数据的首次出现顺序，不跟着日期跳
  const groups = [...new Set(arr(d.papers).map(p => p.group))];
  const fw = arr(d.frameworks).map(f => `<div class='fwcard'><div class='nm'>${esc(f.name)}</div><div class='ds'>${esc(f.desc)}</div>` +
    (arr(f.releases).map((r, i) => `<div class='rel'><span>${esc(r.tag || '—')}</span><span>${esc(r.date)}${i === 0 ? ` <span class='tagnew'>最新</span>` : ''}</span></div>`).join('') || `<div class='rel'><span>暂无数据</span><span></span></div>`) + `</div>`).join('');
  const pp = papers.map(p => `<div class='pt'><div class='meta'><span class='grp'>${esc(p.group)}</span><span class='dt'>${esc(p.date)}</span></div><a href='${esc(safeUrl(p.url))}' target='_blank' rel='noopener'>${esc(p.title)}</a>` + (p.summary ? `<div class='sm'>${esc(p.summary)}</div>` : '') + `</div>`).join('');
  const news = latestFirst(arr(d.news)).map(n => `<li><div class='meta'><span class='grp'>${esc(n.source || '资讯')}</span><span class='dt'>${esc(n.date || '')}</span></div><a href='${esc(safeUrl(n.url))}' target='_blank' rel='noopener'>${esc(n.title)}</a>` + (n.snippet ? `<div class='snip'>${esc(n.snippet)}</div>` : '') + `</li>`).join('');
  return {
    '<span id="stamp">加载中…</span>': stamp(d),
    '<span class=\'n\' id=\'pcnt\'></span>': `<span class='n' id='pcnt'>· ${papers.length} 篇</span>`,
    '<div class="fw" id="fw"></div>': `<div class="fw" id="fw">${fw}</div>`,
    '<button class="on" data-g="all">全部</button>': `<button class="on" data-g="all">全部 ${papers.length}</button>` + groups.map(g => `<button data-g='${esc(g)}'>${esc(g)}</button>`).join(''),
    '<div class="pgrid" id="papers"></div>': `<div class="pgrid" id="papers">${pp}</div>`,
    '<ul class="news" id="news"></ul>': `<ul class="news" id="news">${news}</ul>`,
    '<div class="srcs" id="srcs"></div>': `<div class="srcs" id="srcs">${srcs(d)}</div>`,
  };
}

// Token 工厂按「平台 · 模型名」切平台名做分组；无「 · 」的平台自成一档。都是渲染时算，不改数据。
function platGroups(list) {
  const m = new Map();
  arr(list).forEach(p => {
    const full = String((p && p.name) || ''), i = full.indexOf(' · ');
    const name = i > 0 ? full.slice(0, i) : full;
    if (!m.has(name)) m.set(name, []);
    m.get(name).push(p);
  });
  return Array.from(m, ([name, items]) => ({ name, items }));
}

// 一组平台 / 厂商里最低的输入价；模型 API 的模型直接带 in_usd，Token 工厂的带 price.in_usd
function minIn(list) {
  const xs = arr(list).map(x => {
    if (!x) return null;
    if (x.price && typeof x.price.in_usd === 'number') return x.price.in_usd;
    return typeof x.in_usd === 'number' ? x.in_usd : null;
  }).filter(n => n != null && isFinite(n));
  return xs.length ? Math.min.apply(null, xs) : null;
}

// 资讯只保留近半年：切点每次渲染时按当前时间往前推 180 天算成 YYYYMMDD，不写死。
const NEWS_DAYS = 180;
function newsCut(now) {
  const d = now instanceof Date ? new Date(now.getTime()) : new Date();
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() - NEWS_DAYS);
  return d.getFullYear() * 10000 + (d.getMonth() + 1) * 100 + d.getDate();
}

// 日期优先取 n.date，取不到再回退 n.snippet；认 2026-11-20 / 2026/11/20 / 2026年11月20日 三种写法，
// 以及 5 天之前 / 3 小时前 / 刚刚 这类相对时间（按渲染当天折算成 YYYYMMDD）
function newsDate(n) {
  const pick = o => (o && typeof o === 'object' ? [o.date, o.snippet] : [o]);
  for (const s of pick(n)) {
    const str = String(s || '');
    const m = /(\d{4})\s*[-/年]\s*(\d{1,2})\s*[-/月]\s*(\d{1,2})/.exec(str);
    if (m) {
      const mo = Number(m[2]), day = Number(m[3]);
      if (mo < 1 || mo > 12 || day < 1 || day > 31) continue;
      return Number(m[1]) * 10000 + mo * 100 + day;
    }
    // 相对时间：5 天之前 / 1 天前 / 3 小时前 / 刚刚 → 折算成 YYYYMMDD
    const d = new Date(); d.setHours(0, 0, 0, 0);
    const dayKey = x => x.getFullYear() * 10000 + (x.getMonth() + 1) * 100 + x.getDate();
    let r = /(\d+)\s*天\s*之?前/.exec(str);
    if (r) { d.setDate(d.getDate() - Number(r[1])); return dayKey(d); }
    if (/(\d+)\s*(小时|分钟)\s*之?前/.test(str) || /刚刚/.test(str)) return dayKey(d);
  }
  return null;
}

// 最新在前：能算出日期的按日期倒序；算不出日期的排最后；同日 / 都无日期时保持数据原顺序（稳定）
function latestFirst(list, keyFn) {
  const k = keyFn || newsDate;
  return arr(list)
    .map((x, i) => ({ x, i, k: (k(x) == null ? -1 : k(x)) }))
    .sort((a, b) => b.k - a.k || a.i - b.i)
    .map(o => o.x);
}

// 有日期就比切点；没日期但写了「N 天前」且天数在半窗口内才算近期；两样都没有就丢弃
function newsKeep(n, cut) {
  const c = cut == null ? newsCut() : cut, t = newsDate(n);
  if (t != null) return t >= c;
  const s = String((n && typeof n === 'object' ? n.snippet : n) || '');
  const m = /(\d+)\s*天\s*之?前/.exec(s);
  return m ? Number(m[1]) <= NEWS_DAYS : false;
}

// 搜索用的 data-s：小写、转义，前端只做子串匹配
const hay = (...xs) => esc(xs.filter(Boolean).join(' ').toLowerCase());

// ---- 收录时间 / 原文时间：两个独立字段，排序只看 added ----
// added 是数据里的干净字段，不再从 snippet / src_name 文本里刮日期
const dayKey = s => {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(s || ''));
  return m ? Number(m[1]) * 10000 + Number(m[2]) * 100 + Number(m[3]) : 0;
};
const addedKey = x => dayKey(x && x.added);
// 收录时间倒序；added 相同（或都没有）时保持数组原顺序，稳定
function byAdded(list) {
  return arr(list)
    .map((x, i) => ({ x, i, k: addedKey(x) }))
    .sort((a, b) => b.k - a.k || a.i - b.i)
    .map(o => o.x);
}
// 卡片底部的时间小字：两个时间都显式写出来，原文拿不到就写「原文未标注」，绝不留空
const stampLine = x => {
  const o = x && typeof x === 'object' ? x : {};
  const a = o.added ? '收录 ' + esc(o.added) : '收录时间未标注';
  const p = o.published ? '原文 ' + esc(o.published) : '原文未标注';
  const t = '收录依据：' + esc(o.added_src || '未标注') + '；原文依据：' + esc(o.published_src || '原文未标注');
  return `<div class='ftdate' title='${t}'>${a} · ${p}</div>`;
};
// 近半年过滤只看原文发布时间；原文时间未知的条目留着（证明不了它过期），不许按抓取文本猜
function recentByPublished(n, cut) {
  const c = cut == null ? newsCut() : cut;
  if (!n || n.published == null) return true;
  return dayKey(n.published) >= c;
}

function compute(root) {
  const d = load(root, 'compute.json'), CN = /昇腾|寒武纪|摩尔线程/;
  const gpu = arr(d.gpu).map(g => `<tr class='f-gpu' data-s='${hay(g.model, g.vram, g.note)}'><td><span class='model'>${esc(g.model)}</span>${CN.test(String(g.model || '')) ? `<span class='tag cn'>国产</span>` : ''}</td><td class='vram'>${esc(g.vram)}</td><td class='note' style='margin:0'>${esc(g.note)}</td></tr>`).join('');
  const vendors = Object.entries(d.models_grouped || {}).map(([vendor, list]) => {
    const ms = arr(list), lo = minIn(ms);
    const s = [vendor].concat(ms.map(m => m.name), ms.map(m => String(m.id || '').split('/').pop())).join(' ');
    return `<details class='vendor vcard f-vendor' data-s='${esc(s.toLowerCase())}'><summary><span class='vname'>${esc(vendor)}</span>` +
      `<span class='badge'>${ms.length} 个型号</span><span class='pmin'>${lo == null ? '按需询价' : '最低 ' + money(lo)}</span></summary><table>` +
      ms.map(m => `<tr class='f-row' data-s='${hay(m.name, String(m.id || '').split('/').pop())}'><td title='${esc(m.name)}'>${esc(String(m.id || '').split('/').pop())}</td><td class='num'>$${esc(m.in_usd)}</td><td class='num'>$${esc(m.out_usd)}</td></tr>`).join('') +
      `<tr style='font-size:11px;color:var(--muted)'><td></td><td class='num'>输入</td><td class='num'>输出</td></tr></table></details>`;
  }).join('');
  // 没有原文链接就只出标题纯文本 + 待补标记：不给用户一个假链接（以前兜底成必应搜索页，点开是搜索结果列表而不是文章）
  const linkOrText = n => {
    const u = String(n.url || '');
    if (/^https?:\/\//i.test(u)) return `<a href='${esc(u)}' target='_blank' rel='noopener'>${esc(n.title)}</a>`;
    return `${esc(n.title)}<span style='color:var(--muted);font-size:11.5px;margin-left:6px'>（原文链接待补）</span>`;
  };
  const news = byAdded(arr(d.news).filter(n => recentByPublished(n))).map(n => `<li data-s='${hay(n.title, n.snippet)}'>${linkOrText(n)}` + (n.snippet ? `<div class='snip'>${esc(n.snippet)}</div>` : '') + stampLine(n) + `</li>`).join('');
  const modelNote = `共收录 ${d.models_total} 个付费模型的实时报价，以下按厂商列出主流型号。输入/输出价格单位：美元 · 每百万 token。`;
  const tf = d.token_factory && typeof d.token_factory === 'object' ? d.token_factory : {};
  const tfCard = (p, plat) => {
    const full = String((p && p.name) || ''), i = full.indexOf(' · ');
    const label = i > 0 ? full.slice(i + 3) : full;
    return `<div class='vendor f-card' data-s='${hay(label, p && p.kind, p && p.name)}'><div class='tfhead'><h3>${esc(label)}</h3><span class='tag'>${esc(p.kind)}</span></div>` +
      `<div class='note' style='margin:8px 0 12px'>${esc(p.pitch)}</div><div class='mono tfprice'>${esc(priceText(p.price))}</div>` +
      `<div class='note' style='margin-top:10px'>来源：${p.src === 'auto' ? '自动采集' : '人工收录'} · <a href='${esc(safeUrl(p.url))}' target='_blank' rel='noopener'>官方页面</a></div></div>`;
  };
  const tfPlat = platGroups(tf.platforms).map(pg => {
    const lo = minIn(pg.items), s = [pg.name].concat(pg.items.map(p => p && p.name), pg.items.map(p => p && p.kind)).join(' ');
    return `<details class='plat f-plat' data-s='${esc(s.toLowerCase())}'><summary><span class='pname'>${esc(pg.name)}</span>` +
      `<span class='badge'>${pg.items.length} 个模型</span><span class='pmin'>${lo == null ? '按需询价' : '最低 ' + money(lo) + ' / 百万 token'}</span></summary>` +
      `<div class='plist'>${pg.items.map(p => tfCard(p, pg.name)).join('')}</div></details>`;
  }).join('');
  const tfEng = arr(tf.engines).map(e => `<tr><td><span class='model'>${esc(e.name)}</span></td><td class='mono'>${esc(e.version)}</td><td class='vram'>${esc(e.date)}</td><td class='note' style='margin:0'>${esc(e.pitch)}</td></tr>`).join('');
  const tfHtml = tfPlat + (tfEng ? `<div class='vendor' style='grid-column:1/-1'><h3>推理引擎 · 最新版本</h3><table>${tfEng}</table></div>` : '');
  const tfNote = tfHtml ? `数据更新于 ${esc(tf.updated || d.updated || '')}。价格单位：美元 / 每百万 token；标「按需询价」的是平台未公开按 token 报价或本次未取到价格，不做估算。` : '';
  return {
    '<span id="stamp">加载中…</span>': stamp(d),
    '<tbody></tbody>': `<tbody>${gpu}</tbody>`,
    '<p class="note" id="modelNote" style="margin-bottom:20px"></p>': `<p class="note" id="modelNote" style="margin-bottom:20px">${esc(modelNote)}</p>`,
    '<div class="vendors" id="vendors"></div>': `<div class="vendors" id="vendors">${vendors}</div>`,
    '<p class="note" id="tfNote" style="margin-bottom:20px"></p>': `<p class="note" id="tfNote" style="margin-bottom:20px">${tfNote}</p>`,
    '<div class="tf" id="tfList"></div>': `<div class="tf" id="tfList">${tfHtml}</div>`,
    '<ul class="news" id="newsList"></ul>': `<ul class="news" id="newsList">${news}</ul>`,
    '<div class="srcs" id="srcs"></div>': `<div class="srcs" id="srcs">${srcs(d)}</div>`,
  };
}

// FDE 专区：数据在 data/fde.json，结构和 public/daily 下的不一样，单独读
const hostOf = u => { try { return new URL(String(u)).hostname.replace(/^www\./, ''); } catch (e) { return '原文'; } };
const levelTag = l => (l === 'A' ? `<span class="lv a">官方原文</span>` : (l === 'B' ? `<span class="lv b">转述口径</span>` : ''));
const srcLink = (u, name) => (u ? `<a href="${esc(safeUrl(u))}" target="_blank" rel="noopener noreferrer">${esc(cleanSrcName(name) || hostOf(u))} ↗</a>` : '');
// 出处名显示时剥掉尾巴上的日期：src_name 原值（溯源记录）不动，只在这里清洗。
// 那个日期是采集程序写进去的采集日，和下面「原文 …」那行真实发布时间直接矛盾。
const DATE_RE = /\d{4}-\d{2}-\d{2}/;
// 行尾日期尾巴的各种形状：2026-11-24 / 2026/11/24 / 2026年11月24日 / 2026-11 / 2026 / 11-24
// 只认带分隔符、且落在行尾（或行尾括号说明之前）的日期，括号里的 2025-05、2025-11 之类一律不碰
const TAIL_DATE_RE = /\s*[·・|｜\-–—]\s*(?:\d{4}(?:[-/]\d{1,2}(?:[-/]\d{1,2})?|年\d{1,2}月(?:\d{1,2}日)?)?|\d{1,2}-\d{1,2})\s*(?=(?:[（(][^（）()]*[）)]|\s*)$)/g;
function cleanSrcName(s) {
  return String(s || '')
    // 括号里带日期：只摘日期。「（引某官网新闻，2025-02-18）」→「（引某官网新闻）」，括号里只剩日期则整组去掉
    .replace(/\s*[（(]([^（）()]*)[）)]\s*$/, (m, inner) => {
      if (!DATE_RE.test(inner)) return m;
      const keep = inner.replace(DATE_RE, '').replace(/[,，、;；·・|｜\-–—\s]+$/, '').trim();
      return keep ? '（' + keep + '）' : '';
    })
    // 分隔点/连字符 + 日期尾巴：· 2026-11-24、・ …、- …；日期后允许跟「（转载…）」这类补充说明
    .replace(TAIL_DATE_RE, '')
    // 收尾：残留空括号、尾部残留的分隔符、多余空格
    .replace(/\s*[（(]\s*[）)]\s*$/, '')
    .replace(/[\s·・|｜\-–—]+$/, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

function fde(root) {
  const p = path.join(root, 'data', 'fde.json');
  const d = JSON.parse(fs.readFileSync(p, 'utf-8'));
  const caseCard = c => `<article class="case">
    <div class="org">${esc(c.org)}</div>
    ${c.scene ? `<div class="scene">${esc(c.scene)}</div>` : ''}
    ${c.result ? `<div class="res">${esc(c.result)}</div>` : ''}
    ${c.detail ? `<div class="dtl">${esc(c.detail)}</div>` : ''}
    ${c.quote ? `<blockquote>「${esc(c.quote)}」${c.who ? `<span class="who">— ${esc(c.who)}</span>` : ''}</blockquote>` : ''}
    ${c.caveat ? `<div class="cav">注：${esc(c.caveat)}</div>` : ''}
    <div class="foot">${levelTag(c.src_level)}${srcLink(c.src, c.src_name)}</div>${stampLine(c)}
  </article>`;
  const methodCard = m => `<div class="m">
    <div class="t">${esc(m.t)}</div>
    <div class="x">${esc(m.x)}</div>
    <div class="foot">${levelTag(m.src_level)}${srcLink(m.src, m.src_name)}</div>${stampLine(m)}
  </div>`;
  const block = (list, fn, empty) => {
    const xs = byAdded(list);
    return xs.length ? xs.map(fn).join('') : empty;
  };
  const dom = arr(d.domestic), ovs = arr(d.overseas), met = arr(d.method);
  return {
    '<span class=\'n\' id=\'n-domestic\'></span>': dom.length ? `<span class='n' id='n-domestic'>· ${dom.length} 条</span>` : `<span class='n' id='n-domestic'></span>`,
    '<span class=\'n\' id=\'n-overseas\'></span>': ovs.length ? `<span class='n' id='n-overseas'>· ${ovs.length} 条</span>` : `<span class='n' id='n-overseas'></span>`,
    '<span class=\'n\' id=\'n-method\'></span>': met.length ? `<span class='n' id='n-method'>· ${met.length} 条</span>` : `<span class='n' id='n-method'></span>`,
    '<div class="cases" id="domestic"><p class="empty">加载中…</p></div>': `<div class="cases" id="domestic">${block(dom, caseCard, '<p class="empty">暂无内容</p>')}</div>`,
    '<div class="cases" id="overseas"><p class="empty">加载中…</p></div>': `<div class="cases" id="overseas">${block(ovs, caseCard, '<p class="empty">暂无内容</p>')}</div>`,
    '<div class="mgrid" id="method"><p class="empty">加载中…</p></div>': `<div class="mgrid" id="method">${block(met, methodCard, '<p class="empty">暂无内容</p>')}</div>`,
  };
}

module.exports = { inference, compute, fde, latestFirst, newsDate, newsKeep, newsCut, NEWS_DAYS, addedKey, byAdded, stampLine, recentByPublished };
