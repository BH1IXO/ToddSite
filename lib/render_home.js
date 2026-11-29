'use strict';
// 首页服务端直出：hero / facts / workAreas / life / offers / contact，加上最近文章和课程两个静态区块。
// 前五块与 index.html 里原有的前端渲染逐段对应，前端 JS 取到 /api/site 后会用同样内容覆盖。
const { esc } = require('./seo');
const { pad2, courseGroups } = require('./render_pages');
const isHttp = u => String(u || '').startsWith('http://') || String(u || '').startsWith('https://');
const isLocal = u => String(u || '').charAt(0) === '/' && String(u).charAt(1) !== '/';

function hero(d) {
  const p = d.profile || {};
  const facts = (d.facts || []).map(f => `<li><span class='k'>${esc(f.k)}</span><span class='v'>${esc(f.v)}</span></li>`).join('');
  const a = String(p.avatar || '');
  const av = isHttp(a) ? a : (a.startsWith('/posts-img/uploads/') && a.indexOf('..') < 0 ? a : '');
  const pic = av ? `<img src='${esc(av)}' alt='${esc(p.name)}'>` : esc((p.name || '').slice(0, 1));
  return `<div class='hero'><div class='hero-id'><div class='portrait'>${pic}</div><div><p class='hero-meta'>${esc(p.name)}${p.alias ? ' / ' + esc(p.alias) : ''}</p><h1>${esc(p.headline)}</h1></div></div>`
    + `<p class='lead'>${esc(p.intro)}</p><div class='hero-actions'><a class='btn solid' href='#work'>看看我在做什么</a><a class='btn' href='#contact'>跟我聊聊</a></div></div>`
    + (facts ? `<ul class='facts'>${facts}</ul>` : '');
}

function areas(d) {
  const list = d.workAreas || [];
  if (!list.length) return '';
  const rows = list.map((a, i) => {
    const pts = (a.points || []).map(x => `<li>${esc(x)}</li>`).join('');
    const its = (a.items || []).map(it => {
      const ext = isHttp(it.url) ? it.url : '', loc = !ext && isLocal(it.url) ? it.url : '', u = ext || loc;
      if (loc === '/inference') return `<li class='feed'><a href='/inference'><b>${esc(it.name)} →</b></a>` + (it.desc ? `<p id='inf-desc'>${esc(it.desc)}</p>` : '') + `<div class='tk' id='inf-tk' hidden></div></li>`;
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

function life(d) {
  const list = d.life || [];
  if (!list.length) return '';
  const cards = list.map((x, i) => `<div class='card life'><span class='idx'>${pad2(i + 1)}</span><h3>${esc(x.title)}</h3><p>${esc(x.desc)}</p></div>`).join('');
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
  if (c.email) rows.push(['邮箱', esc(c.email)]);
  if (c.wechat) rows.push(['微信', esc(c.wechat)]);
  (c.github || []).forEach(u => { if (isHttp(u)) rows.push(['GitHub', `<a href='${esc(u)}' target='_blank' rel='noopener noreferrer'>${esc(u.slice(u.indexOf('//') + 2))}</a>`]); });
  // 社交账号：全平台同名，所以账号只写一次，平台用 logo 标签排开；有链接的做成可点
  const socIcon = { '小红书': 'xiaohongshu', '抖音': 'douyin', 'B 站': 'bilibili', 'B站': 'bilibili', '视频号': 'channels' };
  const handle = so.map(s => String(s.handle || '').trim()).filter(Boolean)[0] || '';
  const soc = so.map(s => {
    const ic = socIcon[String(s.name || '').trim()] || '';
    const img = ic ? `<img src='/soc/${ic}.svg' alt='' width='16' height='16' aria-hidden='true'>` : '';
    const label = esc(String(s.name || '').trim());
    const ink = img + `<span>${label}</span>`;
    return isHttp(s.url)
      ? `<a href='${esc(s.url)}' target='_blank' rel='noopener noreferrer' title='${label} · ${esc(s.handle || handle)}'>${ink}</a>`
      : `<span title='${label} · ${esc(s.handle || handle)}（同名搜）'>${ink}</span>`;
  }).join('');
  const socBlock = soc
    ? `<div class='soc'><p class='soc-h'>全平台同名 <b>${esc(handle || '—')}</b></p><div class='soc-row'>${soc}</div></div>`
    : '';
  return `<div class='head'><div><p class='kicker'>Contact</p><h2>跟我聊聊</h2></div><p class='lead'>${esc(c.note)}</p></div>`
    + `<p style='margin:0 0 28px'><a class='btn solid' href='/chat'>去和我的 AI 分身聊聊 →</a></p>`
    + (rows.length ? `<ul class='contact-list'>` + rows.map(r => `<li><span class='k'>${r[0]}</span><span class='v'>${r[1]}</span></li>`).join('') + `</ul>` : '')
    + socBlock;
}

const foot = d => '© ' + new Date().getFullYear() + ' ' + esc((d.profile && d.profile.name) || '');

// 首页新增两块：课程概览、最近文章。都是纯静态 HTML，复用页面里现成的 .card / .contact-list 样式
function extra(d, posts) {
  const gs = courseGroups(d);
  let h = '';
  if (gs.length) {
    h += `<section class='sec pad' id='courses'><div class='head'><div><p class='kicker'>Courses</p><h2>课程</h2></div><p class='lead'>共 ${gs.length} 门课，<a href='/courses'>查看全部讲次 →</a></p></div><div class='grid2'>`
      + gs.map((g, i) => `<a class='card' href='/courses#c-${String(g.id || i).replace(/[^a-z0-9-]/gi, '')}' style='text-decoration:none'><span class='idx'>COURSE ${pad2(i + 1)}</span><h3>${esc(g.title)}</h3><p>${esc(g.subtitle || '')}${g.audience ? '　适合：' + esc(g.audience) : ''}</p><div class='foot'><span>${g.status === 'wip' ? '筹备中' : (g.lessons || []).length + ' 讲'}</span><span>查看 →</span></div></a>`).join('')
      + `</div></section>`;
  }
  if (posts.length) {
    h += `<section class='sec pad' id='posts'><div class='head'><div><p class='kicker'>Blog</p><h2>最近的文章</h2></div><p class='lead'>已发布 ${posts.length} 篇，<a href='/blog'>查看全部 →</a></p></div><ul class='contact-list'>`
      + posts.slice(0, 12).map(a => `<li><span class='k'>${esc(a.date || '')}</span><span class='v'><a href='/post/${encodeURIComponent(a.id)}'>${esc(a.title)}</a></span>` + (a.summary ? `<span class='k' style='letter-spacing:0'>${esc(a.summary)}</span>` : '') + `</li>`).join('')
      + `</ul></section>`;
  }
  return h;
}

module.exports = { hero, areas, life, offers, contact, foot, extra };
