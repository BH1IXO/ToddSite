'use strict';
// 推理 / 算力专区的服务端直出：读 public/daily 下的 json，写出与 inference.html / compute.html 前端渲染一致的片段。
// 返回 {模板里的占位原文: 直出的 HTML}，交给 seo.inject 填进去；数据读不到就抛错，调用方退回只补 meta。
const fs = require('fs'), path = require('path');
const { esc } = require('./seo');

const arr = x => (Array.isArray(x) ? x : []);
const safeUrl = u => (/^https?:\/\//i.test(String(u || '')) ? String(u) : '#');
const range = (r, pre, none) => (Array.isArray(r) && r.length >= 2 ? pre + r[0] + '–' + r[1] : none);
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
  const d = load(root, 'inference.json'), papers = arr(d.papers);
  const groups = [...new Set(papers.map(p => p.group))];
  const fw = arr(d.frameworks).map(f => `<div class='fwcard'><div class='nm'>${esc(f.name)}</div><div class='ds'>${esc(f.desc)}</div>` +
    (arr(f.releases).map((r, i) => `<div class='rel'><span>${esc(r.tag || '—')}</span><span>${esc(r.date)}${i === 0 ? ` <span class='tagnew'>最新</span>` : ''}</span></div>`).join('') || `<div class='rel'><span>暂无数据</span><span></span></div>`) + `</div>`).join('');
  const pp = papers.map(p => `<div class='pt'><div class='meta'><span class='grp'>${esc(p.group)}</span><span class='dt'>${esc(p.date)}</span></div><a href='${esc(safeUrl(p.url))}' target='_blank' rel='noopener'>${esc(p.title)}</a>` + (p.summary ? `<div class='sm'>${esc(p.summary)}</div>` : '') + `</div>`).join('');
  const news = arr(d.news).map(n => `<li><div class='meta'><span class='grp'>${esc(n.source || '资讯')}</span><span class='dt'>${esc(n.date || '')}</span></div><a href='${esc(safeUrl(n.url))}' target='_blank' rel='noopener'>${esc(n.title)}</a>` + (n.snippet ? `<div class='snip'>${esc(n.snippet)}</div>` : '') + `</li>`).join('');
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

function compute(root) {
  const d = load(root, 'compute.json'), CN = /昇腾|寒武纪|摩尔线程/;
  const gpu = arr(d.gpu).map(g => `<tr><td><span class='model'>${esc(g.model)}</span>${CN.test(String(g.model || '')) ? `<span class='tag cn'>国产</span>` : ''}</td><td class='vram'>${esc(g.vram)}</td><td class='num'>${esc(range(g.rent_cny, '¥', '—'))}</td><td class='num'>${esc(range(g.rent_usd, '$', '—'))}</td><td class='num'>${esc(range(g.buy_wan, '', '询价'))}</td><td class='note' style='margin:0'>${esc(g.note)}</td></tr>`).join('');
  const vendors = Object.entries(d.models_grouped || {}).map(([vendor, list]) => `<div class='vendor'><h3>${esc(vendor)}</h3><table>` +
    arr(list).map(m => `<tr><td title='${esc(m.name)}'>${esc(String(m.id || '').split('/').pop())}</td><td class='num'>$${esc(m.in_usd)}</td><td class='num'>$${esc(m.out_usd)}</td></tr>`).join('') +
    `<tr style='font-size:11px;color:var(--muted)'><td></td><td class='num'>输入</td><td class='num'>输出</td></tr></table></div>`).join('');
  const news = arr(d.news).map(n => `<li><a href='https://cn.bing.com/search?q=${encodeURIComponent(n.title || '')}' target='_blank' rel='noopener'>${esc(n.title)}</a>` + (n.snippet ? `<div class='snip'>${esc(n.snippet)}</div>` : '') + `</li>`).join('');
  const modelNote = `共收录 ${d.models_total} 个付费模型的实时报价，以下按厂商列出主流型号。输入/输出价格单位：美元 · 每百万 token。`;
  const tf = d.token_factory && typeof d.token_factory === 'object' ? d.token_factory : {};
  const tfPlat = arr(tf.platforms).map(p => `<div class='vendor'><div class='tfhead'><h3>${esc(p.name)}</h3><span class='tag'>${esc(p.kind)}</span></div>` +
    `<div class='note' style='margin:8px 0 12px'>${esc(p.pitch)}</div><div class='mono tfprice'>${esc(priceText(p.price))}</div>` +
    `<div class='note' style='margin-top:10px'>来源：${p.src === 'auto' ? '自动采集' : '人工收录'} · <a href='${esc(safeUrl(p.url))}' target='_blank' rel='noopener'>官方页面</a></div></div>`).join('');
  const tfEng = arr(tf.engines).map(e => `<tr><td><span class='model'>${esc(e.name)}</span></td><td class='mono'>${esc(e.version)}</td><td class='vram'>${esc(e.date)}</td><td class='note' style='margin:0'>${esc(e.pitch)}</td></tr>`).join('');
  const tfHtml = tfPlat + (tfEng ? `<div class='vendor' style='grid-column:1/-1'><h3>推理引擎 · 最新版本</h3><table>${tfEng}</table></div>` : '');
  const tfNote = tfHtml ? `数据更新于 ${esc(tf.updated || '')}。价格单位：美元 / 每百万 token；标「按需询价」的是平台未公开按 token 报价或本次未取到价格，不做估算。` : '';
  return {
    '<span id="stamp">加载中…</span>': stamp(d),
    '<tbody></tbody>': `<tbody>${gpu}</tbody>`,
    '<p class="note" id="gpuNote"></p>': `<p class="note" id="gpuNote">${esc(d.note || '')}</p>`,
    '<p class="note" id="modelNote" style="margin-bottom:20px"></p>': `<p class="note" id="modelNote" style="margin-bottom:20px">${esc(modelNote)}</p>`,
    '<div class="vendors" id="vendors"></div>': `<div class="vendors" id="vendors">${vendors}</div>`,
    '<p class="note" id="tfNote" style="margin-bottom:20px"></p>': `<p class="note" id="tfNote" style="margin-bottom:20px">${tfNote}</p>`,
    '<div class="tf" id="tf"></div>': `<div class="tf" id="tf">${tfHtml}</div>`,
    '<ul class="news" id="news"></ul>': `<ul class="news" id="news">${news}</ul>`,
    '<div class="srcs" id="srcs"></div>': `<div class="srcs" id="srcs">${srcs(d)}</div>`,
  };
}

module.exports = { inference, compute };
