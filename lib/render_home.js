'use strict';
// 首页服务端直出：hero / facts / workAreas / life / offers / contact，加上最近文章和课程两个静态区块。
// 前五块与 index.html 里原有的前端渲染逐段对应，前端 JS 取到 /api/site 后会用同样内容覆盖。
const fs = require('fs'), path = require('path');
const { esc } = require('./seo');
const { pad2, courseGroups } = require('./render_pages');
const isHttp = u => String(u || '').startsWith('http://') || String(u || '').startsWith('https://');
const isLocal = u => String(u || '').charAt(0) === '/' && String(u).charAt(1) !== '/';
// 联系方式的值：空的、或者只是"待填"之类的占位文字，都当没填，整行不显示
const filled = v => { const s = String(v == null ? '' : v).trim(); return s && !/待填|待补|待定|暂无|未填|^(无|TBD|TODO|N\/?A|[-—–_.·…]+)$/i.test(s) ? s : ''; };

// 首屏六个物件 → 六张纸片。index.html 里的 renderHero（前端兜底渲染）有一份同样的表，改这里要一起改。
// [key, 物件, 纸片标题, 一句话简介, 「进去看看」链接]
const DESK_PANELS = [
  ['music', '架子鼓', '音乐', '写歌、编曲、玩声音。新歌《一公里的晚风》在音乐专区可以直接听。', '/music'],
  ['blog', '显示器', '博客', '关于 AI 落地、FDE 和产品的长文与随笔，下面是最近 5 篇。', '/blog'],
  ['compute', '木盒', '算力专区', '模型 API 比价、Token 工厂、GPU 规格选型，每天自动采集官方页面价格，不做估算。', '/compute'],
  ['courses', '键盘', '课程', 'FDE 前线部署工程师等系列课程：从需求翻译到项目交付，讲 AI 落地真正难的部分。', '/courses'],
  ['inference', '鼠标', '推理优化', '每天自动抓取 arXiv 新论文、推理框架版本与工程实践，按 KV cache / 投机解码、量化蒸馏、长上下文、服务调度归档。', '/inference'],
  ['fde', '小玩偶', 'FDE 专区', '进到客户现场做 AI 改造：国内外真实落地案例与方法论，每条都标了出处。', '/fde'],
];

// 博客纸片用：直接读 data/posts 里已有的文章文件（不加接口），取已发布的最新 n 篇
function latestPosts(n) {
  const dir = path.join(__dirname, '..', 'data', 'posts');
  let files = [];
  try { files = fs.readdirSync(dir).filter(f => f.endsWith('.json')); } catch (e) { return []; }
  const out = [];
  files.forEach(f => {
    try {
      const p = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf-8'));
      if (p && p.published !== false && p.id && /^[a-z0-9-]+$/.test(p.id) && p.title) out.push(p);
    } catch (e) { /* 单个文件坏了跳过 */ }
  });
  out.sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')) || String(b.id).localeCompare(String(a.id)));
  return out.slice(0, n);
}

// 热区按钮 + 纸片：点物件不跳转，纸片原地展开；开关 / Esc / 焦点由 index.html 里的脚本处理
function deskSpots() {
  return DESK_PANELS.map(s => `<button type='button' class='hs hs-${s[0]}' data-panel='${s[0]}' aria-label='${esc(s[2] + '（' + s[1] + '）')}' aria-haspopup='dialog' aria-expanded='false' aria-controls='pn-${s[0]}'></button>`).join('');
}
function deskPanels() {
  const posts = latestPosts(5);
  return DESK_PANELS.map(s => {
    const list = s[0] === 'blog' && posts.length
      ? `<ul class='pn-list'>` + posts.map(p => `<li><a href='/post/${esc(p.id)}'><span>${esc(p.title)}</span><time datetime='${esc(p.date)}'>${esc(String(p.date || '').slice(5))}</time></a></li>`).join('') + `</ul>`
      : '';
    // 外层 .desk-pn 管位置/旋转/投影，内层 .pn-in 是纸面（切角的 clip-path 不能和投影放同一层）
    return `<div class='desk-pn' id='pn-${s[0]}' role='dialog' aria-labelledby='pn-${s[0]}-t' tabindex='-1' hidden>`
      + `<button type='button' class='pn-x' aria-label='关闭'>×</button><div class='pn-in'>`
      + `<p class='pn-k'>${esc(s[1])}</p><p class='pn-t' id='pn-${s[0]}-t'>${esc(s[2])}</p><p class='pn-d'>${esc(s[3])}</p>${list}`
      + `<a class='pn-go' href='${s[4]}'>进去看看 →</a></div></div>`;
  }).join('');
}

function hero(d) {
  const p = d.profile || {};
  const facts = (d.facts || []).map(f => `<li><span class='k'>${esc(f.k)}</span><span class='v'>${esc(f.v)}</span></li>`).join('');
  // 首屏桌面场景：图片用 <picture> 按宽度切 wide/mobile 两个独立文件，热区位置全部写在 index.html 的 CSS 里
  const nm = esc(p.name) + (p.alias ? ' / ' + esc(p.alias) : '');
  const chat = `<div class='desk-chat'><div class='dc-log' id='dc-log' aria-live='polite' hidden></div>`
    + `<form class='dc-in' id='dc-form' autocomplete='off'><input id='dc-input' maxlength='300' placeholder='问点什么，比如：你们做 GEO 是怎么回事？' aria-label='给分身发消息'><button id='dc-send' type='submit'>发送</button></form></div>`;
  // 层级：图片 → 暗层 .desk-dim(z1) → 热区(z2)，都在 .desk-stage(z0) 里；纸片 z2、文字块 z3 在 stage 之外，所以文字块永远不被遮暗
  return `<div class='desk'><div class='desk-stage'><div class='desk-scene'>`
    + `<picture><source media='(max-width:768px)' srcset='/home/desk-mobile.png'><img src='/home/desk-wide.png' alt='刘涛的书桌：架子鼓、显示器、键盘、鼠标、小木偶和木盒' fetchpriority='high'></picture>`
    + `<div class='desk-dim' aria-hidden='true'></div>` + deskSpots() + `</div></div>`
    + deskPanels()
    + `<div class='desk-copy'><h1>${nm}</h1><p class='desk-line'>${esc(p.headline)}</p><p class='desk-kicker'>跟我聊聊</p>${chat}</div></div>`
    + (facts ? `<div class='pad'><ul class='facts'>${facts}</ul></div>` : '');
}

// FDE 专区卡片：右侧直出 19 条案例（国内 10 条在前、海外 9 条在后），
// 前端会用 /api/fde 的同一份数据重建成滚动列表，首屏和爬虫先看到静态内容。
function fdeList() {
  let d = {};
  try { d = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'data', 'fde.json'), 'utf-8')); } catch (e) { return ''; }
  const clipResult = s => { s = String(s || '').replace(/\s+/g, ' ').trim(); return s.length > 40 ? s.slice(0, 40) + '…' : s; };
  const rows = (d.domestic || []).map(x => ['国内', x]).concat((d.overseas || []).map(x => ['海外', x]));
  return rows.map(r => `<li><span class='k'>${r[0]}</span><span class='t'>${esc(String(r[1].org || '') + ' · ' + clipResult(r[1].result))}</span></li>`).join('');
}

function areas(d) {
  const list = d.workAreas || [];
  if (!list.length) return '';
  const rows = list.map((a, i) => {
    const pts = (a.points || []).map(x => `<li>${esc(x)}</li>`).join('');
    const its = (a.items || []).map(it => {
      const ext = isHttp(it.url) ? it.url : '', loc = !ext && isLocal(it.url) ? it.url : '', u = ext || loc;
      if (loc === '/inference') return `<li class='feed'><a href='/inference'><b>${esc(it.name)} →</b></a>` + (it.desc ? `<p id='inf-desc'>${esc(it.desc)}</p>` : '') + `<div class='tk' id='inf-tk' hidden></div></li>`;
      if (loc === '/compute') return `<li class='feed'><a href='/compute'><b>${esc(it.name)} →</b></a>` + (it.desc ? `<p id='cmp-desc'>${esc(it.desc)}</p>` : '') + `<div class='tk' id='cmp-tk' hidden></div></li>`;
      if (loc === '/fde') return `<li class='feed'><a href='/fde'><b>${esc(it.name)} →</b></a>` + (it.desc ? `<p>${esc(it.desc)}</p>` : '') + (() => { const rows = fdeList(); return `<div class='tk' id='fde-tk'${rows ? '' : ' hidden'}>` + (rows ? `<ul>${rows}</ul>` : '') + `</div>`; })() + `</li>`;
      const inner = `<b>${esc(it.name)}${ext ? ' ↗' : (loc ? ' →' : '')}</b>` + (it.desc ? `<p>${esc(it.desc)}</p>` : '');
      return '<li>' + (u ? `<a href='${esc(u)}'` + (ext ? ` target='_blank' rel='noopener noreferrer'` : '') + `>${inner}</a>` : `<div>${inner}</div>`) + '</li>';
    }).join('');
    return `<article class='dir'><div class='dir-l'><span class='tag'>${pad2(i + 1)} / ${esc(a.key || '')}</span><h3>${esc(a.title)}</h3><p>${esc(a.desc)}</p>` + (pts ? `<ul class='chips'>${pts}</ul>` : '') + `</div><div class='dir-r'>` + (its ? `<ul class='mini'>${its}</ul>` : `<p class='empty'>具体项目整理中</p>`) + `</div></article>`;
  }).join('');
  return `<div class='head'><div><p class='kicker'>Done &amp; doing</p><h2>做过的和正在做的</h2></div><p class='lead'>六个方向，一条主线：把 AI 从概念推到能上线、能算账的那一层。</p></div><div class='dirs'>${rows}</div>`;
}

function k12Banner(d) {
  const g = (courseGroups(d)).find(x => x.id === 'k12-ai');
  if (!g) return '';
  const n = (g.lessons || []).length, st = g.status === 'wip' ? '筹备中' : (n ? n + ' 讲' : '整理中');
  return `<a class='card life' href='/k12' style='margin-top:22px;min-height:0;text-decoration:none'><span class='idx'>专区 / K12</span><h3>${esc(g.title)}</h3><p>${esc(g.subtitle || '')}</p><div class='foot'><span>${esc(st)}</span><span>进入专区 →</span></div></a>`;
}

// 音乐卡：正面 = 原来的卡片内容；背面 = 封面图 + 暗层 + 播放按钮 + 歌名。
// 翻面由 CSS（桌面 hover）和 index.html 里的小脚本（键盘 / 触屏）驱动。
function musicFlip(inner) {
  const play = `<svg class='i-play' viewBox='0 0 24 24' aria-hidden='true'><path d='M8 5v14l11-7z'/></svg><svg class='i-pause' viewBox='0 0 24 24' aria-hidden='true'><path d='M6 5h4v14H6zM14 5h4v14h-4z'/></svg>`;
  return `<div class='card life flip' id='music-flip'><div class='flip-in'>`
    + `<div class='flip-front'>${inner}<div class='foot'><span>音乐专区</span><button type='button' class='flip-toggle' aria-expanded='false' aria-controls='music-back'>翻面听听 →</button></div></div>`
    + `<div class='flip-back' id='music-back' style='background-image:url(/music/yigongli-cover.jpg)'><button type='button' class='flip-close' aria-label='翻回正面'>↺</button>`
    + `<div class='flip-ctl'><button type='button' class='flip-play' aria-label='播放《一公里的晚风》'>${play}</button><a class='flip-title' href='/music'>一公里的晚风</a></div></div>`
    + `</div></div>`;
}

function life(d) {
  const list = d.life || [];
  if (!list.length) return '';
  // 目前只有「音乐创作」有独立页面，只让这一张可点；其余两张保持原样不可点
  const cards = list.map((x, i) => {
    const inner = `<span class='idx'>${pad2(i + 1)}</span><h3>${esc(x.title)}</h3><p>${esc(x.desc)}</p>`, href = x.title === '音乐创作' ? '/music' : '';
    return href
      ? musicFlip(inner)
      : `<div class='card life'>${inner}</div>`;
  }).join('');
  return `<div class='head'><div><p class='kicker'>Life</p><h2>工作之外</h2></div><p class='lead'>这些也是我的一部分，不少想法反而是从这里来的。</p></div><div class='grid3'>${cards}</div>` + k12Banner(d);
}

function offers(d) {
  const os = d.offers || [];
  if (!os.length) return '';
  const tiles = os.map((o, i) => `<div class='card'><span class='idx'>${pad2(i + 1)} / 合作</span><h3>${esc(o.title)}</h3><p>${esc(o.desc)}</p><div class='foot'><span>${esc(o.price || '')}</span><a href='#contact'>咨询 →</a></div></div>`).join('');
  return `<div class='head'><div><p class='kicker'>Work with me</p><h2>可以怎么合作</h2></div><p class='lead'>接的不多，但每一个都自己下场。</p></div><div class='grid3'>${tiles}</div>`;
}

function contact(d) {
  const c = d.contact || {}, so = d.socials || [], rows = [];
  if (filled(c.email)) rows.push(['邮箱', esc(filled(c.email))]);
  if (filled(c.wechat)) rows.push(['微信', esc(filled(c.wechat))]);
  (c.github || []).forEach(u => { if (isHttp(u)) rows.push(['GitHub', `<a href='${esc(u)}' target='_blank' rel='noopener noreferrer'>${esc(u.slice(u.indexOf('//') + 2))}</a>`]); });
  // 社交账号：全平台同名，所以账号只写一次，平台用 logo 标签排开；有链接的做成可点
  const socIcon = { '小红书': 'xiaohongshu', '抖音': 'douyin', 'B 站': 'bilibili', 'B站': 'bilibili', '视频号': 'channels' };
  const handle = so.map(s => filled(s.handle)).filter(Boolean)[0] || '';
  const soc = so.map(s => {
    const ic = socIcon[String(s.name || '').trim()] || '';
    const img = ic ? `<img src='/soc/${ic}.svg' alt='' width='16' height='16' aria-hidden='true'>` : '';
    const label = esc(String(s.name || '').trim());
    const ink = img + `<span>${label}</span>`;
    return isHttp(s.url)
      ? `<a href='${esc(s.url)}' target='_blank' rel='noopener noreferrer' title='${label}${handle ? ' · ' + esc(filled(s.handle) || handle) : ''}'>${ink}</a>`
      : `<span title='${label}${handle ? ' · ' + esc(filled(s.handle) || handle) + '（同名搜）' : ''}'>${ink}</span>`;
  }).join('');
  const socBlock = soc
    ? `<div class='soc'>${handle ? `<p class='soc-h'>全平台同名 <b>${esc(handle)}</b></p>` : ''}<div class='soc-row'>${soc}</div></div>`
    : '';
  return `<div class='head'><div><p class='kicker'>Contact</p><h2>跟我聊聊</h2></div>${filled(c.note) ? `<p class='lead'>${esc(c.note)}</p>` : ''}</div>`
    + `<p style='margin:0 0 28px'><a class='btn solid' href='/chat'>去和我的 AI 分身聊聊 →</a></p>`
    + (rows.length ? `<ul class='contact-list'>` + rows.map(r => `<li><span class='k'>${r[0]}</span><span class='v'>${r[1]}</span></li>`).join('') + `</ul>` : '')
    + socBlock;
}

const foot = d => '© ' + new Date().getFullYear() + ' ' + esc((d.profile && d.profile.name) || '');
module.exports = { hero, areas, life, offers, contact, foot };
