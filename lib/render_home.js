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

// 首屏八个纸片：每个热区一张。
// index.html 里的 renderHero（前端兜底渲染）有一份同样的表，改这里要一起改。
// [id, 纸片标题, 英文小标]
const DESK = [
  ['life',     '艺术人生',   'Life'],
  ['courses',  '课程',       'Courses'],
  ['zone3',    '三大专区',   'Zones'],
  ['k12',      '给小朋友',   'For kids'],
  ['works',    '做过的事',   'Works'],
  ['blog',     '博客',       'Blog'],
  ['work',     '工作',       'Work'],
  ['services', '合作',       'Work with me'],
];
const DESK_SPOTS = DESK;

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

// 推理优化纸片用：public/daily/inference.json 里最新的几条标题（读不到就只留简介和链接）
function latestInference(n) {
  try {
    const d = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'public', 'daily', 'inference.json'), 'utf-8'));
    const rows = (d.papers || []).map(x => ['论文', x]).concat((d.news || []).map(x => ['资讯', x]))
      .filter(r => r[1] && r[1].title)
      .sort((a, b) => String(b[1].date || '').localeCompare(String(a[1].date || '')));
    return rows.slice(0, n);
  } catch (e) { return []; }
}
// FDE 纸片：国内 n1 条 + 海外 n2 条，标题和结果各截一段
function fdeRows(n1, n2) {
  try {
    const d = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'data', 'fde.json'), 'utf-8'));
    const clip = s => { s = String(s || '').replace(/\s+/g, ' ').trim(); return s.length > 34 ? s.slice(0, 34) + '…' : s; };
    return (d.domestic || []).slice(0, n1).map(x => ['国内', x]).concat((d.overseas || []).slice(0, n2).map(x => ['海外', x]))
      .map(r => `<li><i>${r[0]}</i><span>${esc(String(r[1].org || ''))} · ${esc(clip(r[1].result))}</span></li>`);
  } catch (e) { return []; }
}

// 热区按钮：点物件不跳转，纸片原地展开；开关 / Esc / 焦点 / 定位由 index.html 里的脚本处理
function deskSpots() {
  return DESK_SPOTS.map(s => `<button type='button' class='hs hs-${s[0]}' data-panel='${s[0]}' aria-label='${esc(s[1] + '：' + s[2])}' aria-haspopup='dialog' aria-expanded='false' aria-controls='pn-${s[0]}'></button>`).join('');
}

// 每张纸片末尾统一追加的「进入专题页」入口：[href, 文案]，严格按这张表
const ENTER = {
  life:     ['/music', '进入生活专题 →'],
  courses:  ['/courses', '进入课程专题 →'],
  k12:      ['/k12', '进入小朋友课程 →'],
  blog:     ['/blog', '进入博客 →'],
  work:     ['/blog', '进入工作专题 →'],
  services: ['/chat', '进入合作专题 →'],
};
// 末尾已经有一条完全相同的 href+文案就不再重复；zone3 的正文自己放三个专区链接，不追加统一入口
function enterLink(id, body) {
  if (id === 'zone3') return '';
  const e = ENTER[id];
  if (!e) return '';
  const a = `<a class='pn-go pn-enter' href='${e[0]}'>${e[1]}</a>`;
  if (String(body || '').trim().endsWith(a)) return '';
  return a;
}

// 藏宝图外壳：外层 .pn-map 管位置与「卷轴 → 摊开」动画，两端卷边 .pn-roll/.pn-roll2 挂在外层（不随内容滚动、不被裁）；
// 内层 .pn-in 是图面本身（可滚），.pn-map-in 包住标题和正文，最后淡入。index.html 的 shell() 结构必须一致。
function pnShell(id, title, kicker, body) {
  return `<div class='pn-map' id='pn-${id}' role='dialog' aria-labelledby='pn-${id}-t' tabindex='-1' hidden>`
    + `<i class='pn-roll' aria-hidden='true'></i><i class='pn-roll2' aria-hidden='true'></i>`
    + `<div class='pn-in'><i class='pn-grab' aria-hidden='true'></i><i class='pn-top-rule' aria-hidden='true'></i><button type='button' class='pn-x' aria-label='关闭'>✕</button>`
    + `<div class='pn-map-in'><h2 class='pn-t' id='pn-${id}-t'>${esc(title)}</h2>`
    + body + enterLink(id, body) + `</div></div></div>`;
}

function pnWork(d) {
  const dirs = (d.workAreas || []).map((a, i) => {
    const its = (a.items || []).map(it => {
      const ext = isHttp(it.url), loc = !ext && isLocal(it.url), u = (ext || loc) ? it.url : '';
      const nm = esc(it.name) + (ext ? ' ↗' : (u ? ' →' : ''));
      const label = u ? `<a href='${esc(u)}'${ext ? " target='_blank' rel='noopener noreferrer'" : ''}>${nm}</a>` : `<span>${nm}</span>`;
      return `<li>${label}${it.desc ? `<em>${esc(it.desc)}</em>` : ''}</li>`;
    }).join('');
    const pts = (a.points || []).map(x => `<i>${esc(x)}</i>`).join('');
    return `<section class='pn-dir'><p class='pn-tag'>${pad2(i + 1)} / ${esc(a.key || '')}</p><h3>${esc(a.title)}</h3><p>${esc(a.desc)}</p>`
      + (pts ? `<div class='pn-chips'>${pts}</div>` : '') + (its ? `<ul class='pn-mini'>${its}</ul>` : '') + `</section>`;
  }).join('');
  const posts = latestPosts(5);
  const list = posts.length
    ? `<p class='pn-sub'>最近写的</p><ul class='pn-list'>` + posts.map(p => `<li><a href='/post/${esc(p.id)}'><span>${esc(p.title)}</span><time datetime='${esc(p.date)}'>${esc(String(p.date || '').slice(5))}</time></a></li>`).join('') + `</ul>`
    : '';
  return `<p class='pn-d'>六个方向，一条主线：把 AI 从概念推到能上线、能算账的那一层。</p>` + dirs + list
    + `<a class='pn-go' href='/blog'>博客全部文章 →</a>`;
}

function pnLife(d) {
  const cards = (d.life || []).map(x => `<li><h3>${esc(x.title)}</h3><p>${esc(x.desc)}</p>`
    + (x.title === '音乐创作' ? `<a class='pn-go' href='/music'>去音乐专区 →</a>` : '') + `</li>`).join('');
  return `<p class='pn-d'>这些也是我的一部分，不少想法反而是从这里来的。</p>`
    + `<ul class='pn-cards'>${cards}</ul><a class='pn-go' href='/music'>听《一公里的晚风》 →</a>`;
}

function pnServices(d) {
  const tiles = (d.offers || []).map((o, i) => `<li><p class='pn-tag'>${pad2(i + 1)} / 合作</p><h3>${esc(o.title)}</h3><p>${esc(o.desc)}</p>`
    + `<p class='pn-meta'><span>${esc(o.price || '')}</span><a href='/chat'>咨询 →</a></p></li>`).join('');
  return `<p class='pn-d'>接的不多，但每一个都自己下场。</p><ul class='pn-cards'>${tiles}</ul>`;
}

function pnCourses(d) {
  const gs = courseGroups(d);
  const cards = gs.map(g => {
    const n = (g.lessons || []).length;
    const st = g.status === 'wip' ? '筹备中' : (n ? n + ' 讲' : '整理中');
    const href = g.id === 'k12-ai' ? '/k12' : '/courses#c-' + String(g.id || '').replace(/[^a-z0-9-]/gi, '');
    return `<li><h3>${esc(g.title)}</h3><p>${esc(g.subtitle || '')}</p><p class='pn-meta'><span>${esc(st)}</span><a href='${href}'>进入 →</a></p></li>`;
  }).join('');
  const k12 = gs.find(x => x.id === 'k12-ai');
  return `<p class='pn-d'>FDE 前线部署工程师等系列课程：从需求翻译到项目交付，讲 AI 落地真正难的部分。</p>`
    + `<ul class='pn-cards'>${cards}</ul>`
    + (k12 ? `<a class='pn-link' href='/k12'>中小学 AI 课专区 · ${esc(k12.subtitle || '筹备中')} →</a>` : '')
    + `<a class='pn-go' href='/courses'>全部课程 →</a>`;
}

function pnInference(d) {
  const rows = latestInference(7).map(r => `<li><i>${esc(r[0])}</i><span>${esc(String(r[1].title || ''))}</span><time>${esc(String(r[1].date || '').slice(5))}</time></li>`).join('');
  return `<p class='pn-d'>每天自动抓取 arXiv 新论文、推理框架版本与工程实践，按 KV cache / 投机解码、量化蒸馏、长上下文、服务调度归档。</p>`
    + (rows ? `<ul class='pn-feed'>${rows}</ul>` : '')
    + `<a class='pn-go' href='/inference'>去推理优化专区 →</a>`;
}

function pnFde() {
  const rows = fdeRows(4, 2).join('');
  return `<p class='pn-d'>进到客户现场做 AI 改造：国内外真实落地案例与方法论，每条都标了出处。</p>`
    + (rows ? `<ul class='pn-feed'>${rows}</ul>` : '')
    + `<a class='pn-go' href='/fde'>全部案例 →</a>`;
}

function pnAbout(d, facts) {
  const p = d.profile || {};
  const now = (d.workAreas || []).map(a => `<i>${esc(a.key || a.title)}</i>`).join('');
  const sb = socBlock(d, 'pn-soc');
  return `<p class='pn-d'>${esc(p.headline || '')}</p><p class='pn-p'>${esc(p.intro || '')}</p>`
    + (facts ? `<ul class='pn-facts'>${facts}</ul>` : '')
    + (now ? `<p class='pn-sub'>现在在做</p><div class='pn-chips'>${now}</div>` : '')
    + (sb ? `<p class='pn-sub'>找到我</p>${sb}` : '')
    + `<a class='pn-go' href='/chat'>去和我的 AI 分身聊聊 →</a>`;
}

function pnContact(d) {
  const c = d.contact || {}, so = d.socials || [], rows = [];
  if (filled(c.email)) rows.push(['邮箱', esc(filled(c.email))]);
  if (filled(c.wechat)) rows.push(['微信', esc(filled(c.wechat))]);
  (c.github || []).forEach(u => { if (isHttp(u)) rows.push(['GitHub', `<a href='${esc(u)}' target='_blank' rel='noopener noreferrer'>${esc(u.slice(u.indexOf('//') + 2))}</a>`]); });
  const socIcon = { '小红书': 'xiaohongshu', '抖音': 'douyin', 'B 站': 'bilibili', 'B站': 'bilibili', '视频号': 'channels' };
  const soc = so.map(s => {
    const ic = socIcon[String(s.name || '').trim()] || '';
    const img = ic ? `<img src='/soc/${ic}.svg' alt='' width='16' height='16' aria-hidden='true'>` : '';
    const label = esc(String(s.name || '').trim());
    const ink = img + `<span>${label}</span>`;
    return isHttp(s.url)
      ? `<a href='${esc(s.url)}' target='_blank' rel='noopener noreferrer' title='${label}'>${ink}</a>`
      : `<span title='${label}'>${ink}</span>`;
  }).join('');
  return `<p class='pn-d'>${esc(c.note || '')}</p>`
    + `<a class='pn-cta' href='/chat'>去和我的 AI 分身聊聊 →</a>`
    + (rows.length ? `<ul class='pn-list pn-contact'>` + rows.map(r => `<li><span class='k'>${r[0]}</span><span class='v'>${r[1]}</span></li>`).join('') + `</ul>` : '')
    + (soc ? `<div class='pn-soc'><div class='pn-soc-row'>${soc}</div></div>` : '')
    + `<div class='desk-chat'><div class='dc-log' id='dc-log' aria-live='polite' hidden></div>`
    + `<form class='dc-in' id='dc-form' autocomplete='off'><input id='dc-input' maxlength='300' placeholder='问点什么，比如：你们做 GEO 是怎么回事？' aria-label='给分身发消息'><button id='dc-send' type='submit'>发送</button></form></div>`
    + `<nav class='pn-nav' aria-label='站点导航'><button type='button' data-panel='about'>介绍</button><button type='button' data-panel='work'>工作</button>`
    + `<a href='/courses'>课程</a><a href='/blog'>博客</a><a href='/music'>音乐</a><button type='button' data-panel='life'>生活</button><a href='/chat'>聊聊</a></nav>`
    + `<p class='pn-fine'><a href='/support' data-tip>请我喝杯咖啡</a><span>·</span><a href='/admin'>登录管理</a></p>`;
}

// 三大专区：三个专题页各一个入口，所以不追加统一入口（见 enterLink）
function pnZone3() {
  return `<p>AI 开发者的三个专区，从模型部署到算力调度，再到推理优化。</p>`
    + `<ul class='pn-links'>`
    + `<li><a href='/fde'>FDE 专区 →</a></li>`
    + `<li><a href='/compute'>算力专区 →</a></li>`
    + `<li><a href='/inference'>推理优化专区 →</a></li>`
    + `</ul>`;
}

// 给小朋友：k12 课程的入口，课程还没上线也照样能进专区
function pnK12(d) {
  const g = courseGroups(d).find(x => x.id === 'k12-ai');
  if (!g) return `<p class='pn-d'>给小朋友的 AI 课，正在整理。</p>`;
  const n = (g.lessons || []).length, st = g.status === 'wip' ? '筹备中' : (n ? n + ' 讲' : '整理中');
  return `<p class='pn-d'>${esc(g.subtitle || '给小朋友的 AI 课')}</p>`
    + `<p class='pn-meta'><span>${esc(st)}</span><a href='/k12'>进入 →</a></p>`;
}

// 做过的事：作品清单——六个方向各自的项目，内容就是「做过的和正在做的」，不再跳博客
function pnWorks(d) {
  const dirs = (d.workAreas || []).map((a, i) => {
    const its = (a.items || []).map(it => {
      const ext = isHttp(it.url), loc = !ext && isLocal(it.url), u = (ext || loc) ? it.url : '';
      const nm = esc(it.name) + (ext ? ' ↗' : (u ? ' →' : ''));
      const label = u ? `<a href='${esc(u)}'${ext ? " target='_blank' rel='noopener noreferrer'" : ''}>${nm}</a>` : `<span>${nm}</span>`;
      return `<li>${label}${it.desc ? `<em>${esc(it.desc)}</em>` : ''}</li>`;
    }).join('');
    return `<section class='pn-dir'><p class='pn-tag'>${pad2(i + 1)} / ${esc(a.key || '')}</p><h3>${esc(a.title)}</h3>`
      + (its ? `<ul class='pn-mini'>${its}</ul>` : '') + `</section>`;
  }).join('');
  return `<p class='pn-d'>把想法做成能跑的东西：站点、工具、课程，还有几段进到客户现场做 AI 改造的记录。</p>` + dirs;
}

// 博客纸片：最新几篇文章（入口由 ENTER 统一追加）
function pnBlog() {
  const posts = latestPosts(6);
  return `<p class='pn-d'>技术、论文、工程和一点点生活，看到什么写什么，想到哪里写哪里。随心，随性。</p>`
    + (posts.length
      ? `<p class='pn-sub'>最近写的</p><ul class='pn-list'>` + posts.map(p => `<li><a href='/post/${esc(p.id)}'><span>${esc(p.title)}</span><time datetime='${esc(p.date)}'>${esc(String(p.date || '').slice(5))}</time></a></li>`).join('') + `</ul>`
      : '');
}

function deskPanels(d) {
  const bodies = {
    life: pnLife(d), courses: pnCourses(d), zone3: pnZone3(), k12: pnK12(d),
    works: pnWorks(d), blog: pnBlog(), work: pnWork(d), services: pnServices(d),
  };
  // 粉点专用：个人介绍面板，不占热区，只由鼠标左键的粉点打开
  const facts = (d.facts || []).map(f => `<li>${esc(f)}</li>`).join('');
  const about = pnShell('about', 'AIUCC', 'About', pnAbout(d, facts));
  return DESK.map(s => pnShell(s[0], s[1], s[2], bodies[s[0]])).join('') + about;
}

// 手机竖屏首页：一张内联 SVG 的书桌一角 + 5 项顶层文字导航（课程 / 专区原地可展开）。
// 手机端不出任何位图：桌面那张 wide 图挂在 media 限定的 <source> 上，竖屏时没有可用 source，
// <img> 也没有 src，所以一张都不下载；插画是 .mp-art 里的内联 SVG。
// 顶层顺序：博客、做过的事、课程、专区、生活；二级都是真链接。
function mobileHome(d) {
  return `<div class='mp'>`
    + `<div class='mp-art' aria-hidden='true'>`
    + `<svg viewBox='0 0 320 238' fill='none' preserveAspectRatio='xMidYMid slice'>`
    + `<rect width='320' height='238' fill='#EFE4D2'/>`
    + `<rect width='320' height='174' fill='#E9DCC7'/>`
    + `<path d='M0 174 L320 165 L320 238 L0 238 Z' fill='#DCC9AC'/>`
    + `<rect x='196' y='24' width='96' height='100' rx='2' fill='#F7F0E8' opacity='.9'/>`
    + `<line x1='244' y1='24' x2='244' y2='124' stroke='#D9C9AE' stroke-width='2'/>`
    + `<line x1='196' y1='74' x2='292' y2='74' stroke='#D9C9AE' stroke-width='2'/>`
    + `<path d='M52 174 L52 116' stroke='#8B7355' stroke-width='3' stroke-linecap='round'/>`
    + `<path d='M34 116 L70 116 L60 94 L44 94 Z' fill='#C9A882' stroke='#8B7355' stroke-width='1.6' stroke-linejoin='round'/>`
    + `<ellipse cx='52' cy='174' rx='20' ry='5' fill='#C9B79A' opacity='.6'/>`
    + `<path d='M86 174 L172 168 L174 182 L88 188 Z' fill='#E7D9C3' stroke='#8B7355' stroke-width='1.3'/>`
    + `<path d='M92 162 L178 156 L180 170 L94 176 Z' fill='#F0E6D6' stroke='#8B7355' stroke-width='1.3'/>`
    + `<path d='M98 150 L184 144 L186 158 L100 164 Z' fill='#DCC9AC' stroke='#8B7355' stroke-width='1.3'/>`
    + `<path d='M240 174 L240 148 Q240 142 246 142 L262 142 Q268 142 268 148 L268 174 Z' fill='#F7F0E8' stroke='#8B7355' stroke-width='1.4'/>`
    + `<path d='M268 152 Q278 152 278 160 Q278 168 268 168' stroke='#8B7355' stroke-width='1.4' fill='none'/>`
    + `</svg></div>`
    + `<p class='mp-brand'>AIUCC <span>· AI Ultra Cross Connects</span></p>`
    + `<nav class='mp-nav' aria-label='首页导航'>`
    + `<a class='mp-row' href='/blog'><b>博客</b><i>Blog</i></a>`
    + `<button type='button' class='mp-row mp-more' aria-expanded='false' aria-controls='mp-works'><b>做过的事</b><i>Works</i></button>`
    + `<div class='mp-sub' id='mp-works' hidden>`
    + (d.workAreas || []).map(a => {
      const urls = (a.items || []).map(x => x.url).filter(Boolean);
      const u = urls.find(isLocal) || urls.find(isHttp) || '';
      return `<a href='${esc(u || '#')}'${isHttp(u) ? " target='_blank' rel='noopener noreferrer'" : ''}>${esc(a.title || a.key || '')}<span aria-hidden='true'>→</span></a>`;
    }).join('')
    + `</div>`
    + `<button type='button' class='mp-row mp-more' aria-expanded='false' aria-controls='mp-courses'><b>课程</b><i>Courses</i></button>`
    + `<div class='mp-sub' id='mp-courses' hidden>`
    + `<a href='/courses#c-fde'>FDE 前线部署工程师<span aria-hidden='true'>→</span></a>`
    + `<a href='/courses#c-vibe-coding'>Vibe Coding<span aria-hidden='true'>→</span></a>`
    + `<a href='/courses#c-web3-pm'>Web3 产品经理<span aria-hidden='true'>→</span></a>`
    + `<a href='/k12'>给小朋友的 AI 课<span aria-hidden='true'>→</span></a>`
    + `</div>`
    + `<button type='button' class='mp-row mp-more' aria-expanded='false' aria-controls='mp-zone3'><b>专区</b><i>Zones</i></button>`
    + `<div class='mp-sub' id='mp-zone3' hidden>`
    + `<a href='/fde'>FDE 专区<span aria-hidden='true'>→</span></a>`
    + `<a href='/compute'>算力专区<span aria-hidden='true'>→</span></a>`
    + `<a href='/inference'>推理优化专区<span aria-hidden='true'>→</span></a>`
    + `</div>`
    + `<a class='mp-row' href='/music'><b>生活</b><i>Life</i></a>`
    + `</nav></div>`;
}

function hero(d) {
  // 层级：图片(z0) → 热区(z3)；标语 z4，藏宝图 z20。暗层 .desk-dim 已删除（点开面板不再压暗）。
  // 标语是主人手写的透明底图（不是文字），宽屏整幅放进显示器的白色屏幕里（CSS 按像素坐标定位）。
  // 竖屏（max-aspect-ratio:1/1 且 ≤1100px）走 mobileHome()，桌面这棵 .desk-scene 整棵被 CSS 藏掉。
  return `<div class='desk'><div class='desk-stage'><div class='desk-scene'>`
    + `<picture><source media='not all and (max-aspect-ratio:1/1) and (max-width:1100px)' srcset='/home/desk-wide.png'><img alt='书桌上的架子鼓、显示器、键盘、鼠标、小玩偶和木盒' width='1664' height='936' fetchpriority='high'></picture>`
    + deskSpots()
    + `<button type='button' class='hs-mouse-dot' aria-label='跟我聊聊' aria-haspopup='dialog' aria-controls='desk-chatpn' aria-expanded='false'></button>`
    + `<button type='button' class='hs-ph-play' aria-label='播放《一公里的晚风》'><svg viewBox='0 0 24 24' aria-hidden='true'><path d='M7 4.5v15l13-7.5z'/></svg></button>`
    + `<button type='button' class='hs-cup' aria-label='请我喝杯咖啡'></button>`
    + `<button type='button' class='cup-tip' id='cup-tip' data-tip aria-label='要请我喝杯咖啡吗？点这里扫码打赏'><img src='/posts-img/uploads/avatar-square.jpg' alt='' width='34' height='34' decoding='async'><span class='cup-txt'><span class='cup-q'>要请我喝杯咖啡吗？</span><span class='cup-sub'>一杯咖啡的钱，够这个站再跑一阵子。</span></span></button>`
    + `<picture class='desk-slogan'><source srcset='/home/slogan-hand.webp' type='image/webp'><img src='/home/slogan-hand.png' alt='用 AI，把脑子里想的一切都造出来！' width='286' height='150' decoding='async'></picture></div></div>`
    + `<picture class='desk-slogan is-m'><source srcset='/home/slogan-hand.webp' type='image/webp'><img src='/home/slogan-hand.png' alt='用 AI，把脑子里想的一切都造出来！' width='286' height='150' decoding='async'></picture>`
    + mobileHome(d)
    + deskPanels(d) + `</div>`;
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

// 社交账号块：全平台同名，平台用 logo 标签排开；有 url 的做成可点
function socBlock(d, cls) {
  const so = d.socials || [];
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
  if (!soc) return '';
  const c = cls || 'soc';
  return `<div class='${c}'>${handle ? `<p class='soc-h'>全平台同名 <b>${esc(handle)}</b></p>` : ''}<div class='${c}-row'>${soc}</div></div>`;
}

function contact(d) {
  const c = d.contact || {}, so = d.socials || [], rows = [];
  if (filled(c.email)) rows.push(['邮箱', esc(filled(c.email))]);
  if (filled(c.wechat)) rows.push(['微信', esc(filled(c.wechat))]);
  (c.github || []).forEach(u => { if (isHttp(u)) rows.push(['GitHub', `<a href='${esc(u)}' target='_blank' rel='noopener noreferrer'>${esc(u.slice(u.indexOf('//') + 2))}</a>`]); });
  const socBlockHtml = socBlock(d);
  return `<div class='head'><div><p class='kicker'>Contact</p><h2>跟我聊聊</h2></div>${filled(c.note) ? `<p class='lead'>${esc(c.note)}</p>` : ''}</div>`
    + `<p style='margin:0 0 28px'><a class='btn solid' href='/chat'>去和我的 AI 分身聊聊 →</a></p>`
    + (rows.length ? `<ul class='contact-list'>` + rows.map(r => `<li><span class='k'>${r[0]}</span><span class='v'>${r[1]}</span></li>`).join('') + `</ul>` : '')
    + socBlockHtml;
}

const foot = d => '© ' + new Date().getFullYear() + ' ' + esc((d.profile && d.profile.name) || '');
module.exports = { hero, areas, life, offers, contact, foot };
