'use strict';
// 前台页面直出：读 public 下的原模板，把 data/site.json 和已发布文章的真实内容写进 HTML，再补 meta 和 JSON-LD。
// 任何一步出错都返回 null，由调用方回退成原来的静态模板，站点不会因此打不开。
const fs = require('fs'), path = require('path');
const S = require('./seo'), P = require('./render_pages'), H = require('./render_home'), C = require('./course');
const tpl = (root, f) => fs.readFileSync(path.join(root, 'public', f), 'utf-8');
const N = S.SITE_NAME;

// 数据在独立 json 里、由前端取数的页面：先只补 meta、canonical、OG
const PLAIN = {
  '/inference': ['inference.html', '推理优化专区 · ' + N, '大模型推理加速的论文、框架版本和工程实践。每天抓一次 arXiv 新提交、主流推理引擎的 release，以及中文圈的深度文章。'],
  '/compute': ['compute.html', '算力专区 · ' + N, '主流模型 API 报价、Token 工厂与 GPU 规格选型。每天自动采集一次，模型价来自 OpenRouter 全量接口，token 工厂价来自各家官方定价页。'],
  '/support': ['support.html', '打赏与支持 · ' + N, '请我喝杯咖啡：自愿打赏会用在服务器与域名、AI 分身的模型调用费、内容整理与更新上，完全自愿，没有附带条件。'],
  '/music': ['music.html', '音乐专区 · ' + N, '写给北漂第二十年的一首歌《一公里的晚风》：2024年12月31日在派出所拿到户口本，从门口走回家正好一公里。附歌词和创作手记。'],
  '/chat': ['chat.html','和我的 AI 分身聊聊 · ' + N, '和刘涛（Todd）的 AI 数字分身对话：聊 AI 落地、产品、合作，它会按网站上公开的资料回答。'],
};

const D = require('./render_daily');
// 数据直出失败的最近一次记录，按路径存：{ '/fde': { at, message, stack } }。由 server 的 /api/ssr-health 读出，
// 失败时页面照样返回 200（只补 meta），不留记录的话 pm2 日志一轮转就查不到原因了
const ssrErrors = {};
function ssrFail(url, e) {
  console.error('[seo] ' + url + ' 数据直出失败，只补 meta：' + (e && e.stack || e));
  ssrErrors[url] = { at: new Date().toISOString(), message: String(e && e.message || e), stack: String(e && e.stack || '') };
}

// 推理 / 算力专区：正文来自 public/daily 下的 json，直出到 HTML；数据读不到就只补 meta，由前端 JS 取数渲染
function daily(root, url) {
  const x = PLAIN[url];
  let fills = {};
  try { fills = url === '/inference' ? D.inference(root) : D.compute(root); } catch (e) { ssrFail(url, e); }
  return { status: 200, html: S.inject(tpl(root, x[0]), { path: url, title: x[1], desc: x[2] }, fills) };
}

// FDE 专区：模板 public/fde.html，数据 data/fde.json，卡片由这里直出，前端只做兜底
function fdePage(root) {
  const t = ['fde.html', 'FDE 专区 · ' + N, 'FDE 是进到客户现场、把 AI 做成真正能用的工程角色。这里收录国内外的真实落地案例与方法论，每条都标了出处。'];
  let fills = {};
  try { fills = D.fde(root); } catch (e) { ssrFail('/fde', e); }
  return { status: 200, html: S.inject(tpl(root, t[0]), { path: '/fde', title: t[1], desc: t[2] }, fills) };
}

// 课程讲次页：/courses/<课程id>/<讲次>。ctx.canRead(课程id, 讲次) 为真（作者在后台同意过这位读者这一讲的申请）才下发全文，
// 否则只有开头三成；ctx.gate(课程id, 讲次) 给出读者的登录和申请状态，决定底部申请按钮怎么显示
function lessonPage(root, id, no, ctx) {
  const data = C.load(root, id), l = C.lesson(data, no), html = tpl(root, 'lesson.html');
  const slot = `<div class='pad' id='lesson'></div>`;
  if (!l) {
    const o = { path: '/courses', title: '没有这一讲 · ' + N, desc: '这一讲不存在，回课程目录看看。' };
    return { status: 404, private: true, html: S.inject(html, o, { [slot]: `<div class='pad' id='lesson'><p class='miss'>没有这一讲。<a href='/courses'>回课程目录</a></p></div>` }) };
  }
  const reader = !!(ctx && typeof ctx.canRead === 'function' && ctx.canRead(id, l.no));
  const contact = reader ? null : (S.loadSite(root).contact || {});
  const gate = reader || !ctx || typeof ctx.gate !== 'function' ? null : ctx.gate(id, l.no);
  return { status: 200, private: true, html: S.inject(html, C.meta(root, data, l), { [slot]: `<div class='pad' id='lesson'>${C.renderLesson(root, data, l, { reader, contact, gate })}</div>` }) };
}

function build(root, url, ctx) {
  const lm = url.match(/^\/courses\/([a-z0-9][a-z0-9-]{0,47})\/([1-9][0-9]{0,2})$/);
  if (lm) return lessonPage(root, lm[1], parseInt(lm[2], 10), ctx);
  // /compute.html、/inference.html 是静态模板的真实路径，也要直出，否则直接访问就是空壳（前端 SSR 判断还会以为已有内容而不去 fetch）。
  // 归一成无后缀路径，daily() 的选数据和 canonical 都按 '/compute' 这类键走
  if (url === '/compute.html') url = '/compute';
  if (url === '/inference.html') url = '/inference';
  if (url === '/fde.html') url = '/fde';
  if (url === '/inference' || url === '/compute') return daily(root, url);
  if (url === '/fde') return fdePage(root);
  if (PLAIN[url]) {
    const x = PLAIN[url];
    return { status: 200, html: S.inject(tpl(root, x[0]), { path: url, title: x[1], desc: x[2] }) };
  }
  const isPost = url.startsWith('/post/') && /^[a-z0-9-]+$/.test(url.slice(6));
  // 1216：`.html` 和无后缀是同一页，必须都直出，否则直接访问 /courses.html 拿到的是空壳模板
  // （<div id='groups'> 空的，只能靠前端 fetch 补，从首页点书脊过去就落在白页顶部）。
  // 这里把 .html 归一化成无后缀再做匹配，canonical 仍然写无后缀那条，避免搜索引擎当两页。
  const norm = url.replace(/\.html$/, '');
  if (norm !== '/' && norm !== '/blog' && norm !== '/courses' && norm !== '/k12' && !isPost) return null;
  const site = S.loadSite(root), p = site.profile || {};

  if (norm === '/') {
    const posts = S.loadPosts(root);
    const fills = {
      [`<div id='hero'></div>`]: `<div id='hero'>${H.hero(site)}</div>`,
      [`<div id='areas'></div>`]: `<div id='areas'>${H.areas(site)}</div>`,
      [`<div id='life-box'></div>`]: `<div id='life-box'>${H.life(site)}</div>`,
      [`<div id='offers'></div>`]: `<div id='offers'>${H.offers(site)}</div>`,
      [`<div id='contact-box'></div>`]: `<div id='contact-box'>${H.contact(site)}</div>`,
      [`<span id='foot'></span>`]: `<span id='foot'>${H.foot(site)}</span>`,
    };
    const o = { path: '/', title: 'AIUCC · AI Ultra Cross Connects', siteName: 'AIUCC · AI Ultra Cross Connects', desc: S.homeDesc(site), ld: [S.personLd(site), S.websiteLd(site, 'AIUCC · AI Ultra Cross Connects')] };
    return { status: 200, html: S.inject(tpl(root, 'index.html'), o, fills) };
  }

  if (norm === '/blog') {
    const posts = S.loadPosts(root);
    const desc = N + ' 的博客，已发布 ' + posts.length + ' 篇。' + (posts.length ? '最近：' + posts.slice(0, 3).map(a => a.title).join('、') + '。' : '');
    const fills = {
      [`<p class='lead' id='cnt'>加载中…</p>`]: `<p class='lead' id='cnt'>${S.esc(P.blogCount(posts.length))}</p>`,
      [`<ul class='posts' id='list'></ul>`]: `<ul class='posts' id='list'>${P.blogList(posts)}</ul>`,
    };
    return { status: 200, html: S.inject(tpl(root, 'blog.html'), { path: '/blog', title: '博客 · ' + N, desc }, fills) };
  }

  if (norm === '/courses') {
    // 有全文数据（data/course-<id>.json）但 site.json 里还没登记的课程也列出来：site.json 不随代码发布，新课上线不用先去后台补
    const gs = P.courseGroups(site).slice();
    C.courseIds(root).filter(id => !gs.some(g => g.id === id)).forEach(id => {
      try { const d = C.load(root, id); if (d && d.lessons.length) gs.push({ id, title: d.course.title, subtitle: d.course.subtitle || d.course.source || '', status: 'open', lessons: d.lessons.map(l => ({ no: l.no, title: l.title })) }); } catch (e) {}
    });
    const desc = N + ' 的课程：' + gs.map(g => g.title).join('、') + '。' + P.coursesIntro(gs);
    const meta = id => { try { return C.cardMeta(root, id); } catch (e) { console.warn('[course] ' + id + ' 讲次数据读取失败：' + e.message); return null; } };
    const fills = {
      [`<p class='lead' id='intro'></p>`]: `<p class='lead' id='intro'>${S.esc(P.coursesIntro(gs))}</p>`,
      [`<div id='groups'></div>`]: `<div id='groups'>${P.coursesBody(gs, meta)}</div>`,
    };
    return { status: 200, html: S.inject(tpl(root, 'courses.html'), { path: '/courses', title: '课程 · ' + N, desc }, fills) };
  }

  if (norm === '/k12') {
    const g = P.k12(site), html = tpl(root, 'k12.html');
    if (!g) return { status: 200, html: S.inject(html, { path: '/k12', title: '中小学 AI 课 · ' + N, desc: '给中小学生的人工智能课，这个专区还在筹备中。' }) };
    const fills = {
      [`<h1 id='ttl'>中小学 AI 课</h1>`]: `<h1 id='ttl'>${g.h1}</h1>`,
      [`<p class='lead' id='sub'></p>`]: `<p class='lead' id='sub'>${S.esc(g.sub)}</p>`,
      [`<p class='aud' id='aud'></p>`]: `<p class='aud' id='aud'>${S.esc(g.audAttr)}</p>`,
      [`<div id='lessons'></div>`]: `<div id='lessons'>${g.lessons}</div>`,
    };
    return { status: 200, html: S.inject(html, { path: '/k12', title: g.title + ' · ' + N, desc: [g.sub, g.audAttr].filter(Boolean).join('。') }, fills) };
  }

  // 文章页：只直出已发布的；不存在或未发布返回 404（页面里的脚本会显示提示）
  const id = url.slice(6), post = S.loadPosts(root).find(x => x.id === id), html = tpl(root, 'post.html');
  if (!post) return { status: 404, html };
  const fills = { [`<article class='pad' id='post'><p class='err'>加载中…</p></article>`]: `<article class='pad' id='post'>${P.postArticle(post)}</article>` };
  const card = require('./card').cardUrl(post); // 每篇文章独立的分享卡片，没有配图的文章也有
  const o = { path: '/post/' + post.id, title: post.title + ' · ' + N, ogTitle: post.title, desc: post.summary || post.body, ogType: 'article', date: post.date, image: card, ld: [S.articleLd(post, site, card)] };
  return { status: 200, html: S.inject(html, o, fills) };
}

function render(root, url, ctx) {
  try { return build(root, url, ctx); } catch (e) { console.warn('[seo] 直出失败，回退静态模板：' + e.message); return null; }
}

// build 不带兜底，给 /api/ssr-health 自检用；ssrErrors 是上面那张失败记录表（同一个对象，读到的总是最新）
module.exports = { render, build, ssrErrors };
