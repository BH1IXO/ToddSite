// 算力 / 推理专区的服务端直出回归测试：
// /compute 与 /compute.html、/inference 与 /inference.html 都必须由 PAGES.render 吐完整 HTML，
// 且带后缀和不带后缀的路径内容一致（canonical 统一到不带后缀的那条）。
'use strict';
const assert = require('assert'), fs = require('fs'), path = require('path');
const PAGES = require(path.join(__dirname, '..', 'lib', 'pages'));
const DAILY = require(path.join(__dirname, '..', 'lib', 'render_daily'));
const ROOT = path.join(__dirname, '..');
const count = (s, needle) => s.split(needle).length - 1;
const daily = f => JSON.parse(fs.readFileSync(path.join(ROOT, 'public', 'daily', f), 'utf-8'));

// ---- 资讯日期解析 / 过滤（优先 n.date，回退 n.snippet，认 - / 年月日 三种写法） ----
assert.strictEqual(DAILY.newsDate({ date: '2026-11-20' }), 20261120, '应能解析 2026-11-20');
assert.strictEqual(DAILY.newsDate({ date: '2026/11/07' }), 20261107, '应能解析 2026/11/07');
assert.strictEqual(DAILY.newsDate({ date: '2026年11月5日' }), 20261105, '应能解析 2026年11月5日');
assert.strictEqual(DAILY.newsDate({ date: '2026-11-20', snippet: '2019年1月1日 · 旧' }), 20261120, 'n.date 优先于 snippet');
assert.strictEqual(DAILY.newsDate({ snippet: '2026年11月6日 · 正文' }), 20261106, '没有 n.date 时回退 snippet');
// 相对时间按渲染当天折算成 YYYYMMDD
const today = new Date(); today.setHours(0, 0, 0, 0);
const dayKey = d => d.getFullYear() * 10000 + (d.getMonth() + 1) * 100 + d.getDate();
const fiveAgo = new Date(today); fiveAgo.setDate(fiveAgo.getDate() - 5);
assert.strictEqual(DAILY.newsDate({ snippet: '5 天之前 · 11月23日消息' }), dayKey(fiveAgo), '5 天之前要按当天折算');
assert.strictEqual(DAILY.newsDate({ snippet: '3 小时前 · 刚发' }), dayKey(today), '3 小时前算今天');
assert.strictEqual(DAILY.newsDate({ snippet: '刚刚 · 快讯' }), dayKey(today), '刚刚算今天');
assert.strictEqual(DAILY.newsDate({}), null, '没有任何日期返回 null');
assert.strictEqual(DAILY.newsDate({ date: '2026-13-40' }), null, '非法月日返回 null');

// 最新在前：日期倒序、无日期排最后、同日保持原顺序
const ORDER_IN = [
  { id: 'a', date: '2026-11-29' },
  { id: 'b', date: '2026-11-29' },
  { id: 'c', date: '2026-11-27' },
  { id: 'd', date: '2026-12-03' },
  { id: 'e' },
  { id: 'f', date: '2026-12-03' },
];
assert.deepStrictEqual(DAILY.latestFirst(ORDER_IN).map(x => x.id), ['d', 'f', 'a', 'b', 'c', 'e'], '最新在前且稳定');
assert.deepStrictEqual(ORDER_IN.map(x => x.id), ['a', 'b', 'c', 'd', 'e', 'f'], '不能改动原数组');
assert.deepStrictEqual(DAILY.latestFirst(null), [], '非数组返回空列表');

const CUT_FIXED = 20260607;
assert.strictEqual(DAILY.newsKeep({ date: '2026-06-07' }, CUT_FIXED), true, '切点当天保留');
assert.strictEqual(DAILY.newsKeep({ date: '2026-06-06' }, CUT_FIXED), false, '切点前一天丢弃');
assert.strictEqual(DAILY.newsKeep({ date: '2026-07-29' }, CUT_FIXED), true, '切点之后的保留');
assert.strictEqual(DAILY.newsKeep({ snippet: '2026年4月21日 · 旧' }, CUT_FIXED), false, 'snippet 里的过期日期要丢弃');
assert.strictEqual(DAILY.newsKeep({ snippet: '5 天之前 · 近期' }, CUT_FIXED), true, '近期相对时间保留');
assert.strictEqual(DAILY.newsKeep({ snippet: '3001 天之前 · 离谱' }, CUT_FIXED), false, '离谱相对时间不能保留');
assert.strictEqual(DAILY.newsKeep({ snippet: '没有日期的正文' }, CUT_FIXED), false, '解析不出日期必须丢弃');
assert.strictEqual(DAILY.newsKeep({}, CUT_FIXED), false, '空对象必须丢弃');
assert.strictEqual(DAILY.newsKeep({ date: '2026-11-20' }, undefined), true, '不传切点时按当前时间算');

// 动态切点：往前推 180 天，跨年也要对
assert.strictEqual(DAILY.newsCut(new Date(2026, 11, 4)), 20260607, '2026-12-04 往前 180 天是 2026-06-07');
assert.strictEqual(DAILY.newsCut(new Date(2027, 0, 15)), 20260719, '跨年：2027-01-15 往前 180 天是 2026-07-19');

// ---- compute ----
const cData = daily('compute.json');
const cModels = Object.keys(cData.models_grouped || {}).length;
const cPlats = ((cData.token_factory || {}).platforms || []);
const cGroups = new Set(cPlats.map(p => {
  const i = String(p.name).indexOf(' · ');
  return i > 0 ? String(p.name).slice(0, i) : String(p.name);
}));
const c = PAGES.render(ROOT, '/compute');
assert.ok(c && c.status === 200 && c.html, '/compute 必须直出');

// Token 工厂按平台分组成面板，模型卡片总数与源数据一致
// 平台数来自每日采集（public/daily/compute.json），会增减，所以不写死具体数字：
// 只断言「渲染出的面板数 == 数据里的分组数」，再加一条下限防止采集空了也算通过。
const cPlatPanels = count(c.html, "<details class='plat");
assert.strictEqual(cPlatPanels, cGroups.size, '平台面板数量（' + cPlatPanels + '）必须与数据分组数（' + cGroups.size + '）一致');
assert.ok(cGroups.size >= 5, '平台面板数量异常偏少（' + cGroups.size + '），请检查 compute.json 采集是否正常');
assert.strictEqual(count(c.html, "class='vendor f-card'"), cPlats.length, 'Token 工厂模型卡片总数必须与源数据一致');

// 厂商卡改成 details，默认全部收起（展开态才带 open）
assert.strictEqual(count(c.html, "<details class='vendor vcard"), cModels, '模型 API 厂商面板必须全部在 HTML 里');
assert.ok(cModels >= 5, '模型 API 厂商数量异常偏少（' + cModels + '），请检查 compute.json 采集是否正常');
assert.ok(!/<details[^>]*\sopen>/.test(c.html), '折叠面板默认全部收起');

// 顶部 tab 栏：四个 role=tab、四个 role=tabpanel，默认只显示第一个
assert.ok(c.html.includes('id="q"'), '顶部必须有搜索框');
assert.ok(c.html.includes('placeholder="搜索型号 / 厂商 / 平台"'), '搜索框 placeholder 要短到不被截断');
assert.strictEqual(count(c.html, 'role="tablist"'), 1, '必须有一个 tablist');
assert.strictEqual(count(c.html, 'role="tab"'), 4, '必须有四个 tab');
assert.strictEqual(count(c.html, 'role="tabpanel"'), 4, '必须有四个 tabpanel');
['gpu', 'api', 'tf', 'news'].forEach(id => {
  assert.ok(c.html.includes(`id="tab-${id}"`), '缺少 tab-' + id);
  assert.ok(c.html.includes(`aria-controls="${id}"`), 'tab-' + id + ' 的 aria-controls 必须指向面板 ' + id);
  assert.ok(c.html.includes(`id="${id}" role="tabpanel" aria-labelledby="tab-${id}"`), '面板 ' + id + ' 的角色或标签不对');
  assert.ok(!c.html.includes(`href="#${id}"`), 'tab 不能还是锚点链接，否则点击会跳哈希');
});
// 初始只有 GPU 面板可见，其余三个带 hidden
const panelTags = c.html.match(/<section class="panel"[^>]*>/g) || [];
assert.strictEqual(panelTags.length, 4, '四个面板都要在 HTML 里');
assert.strictEqual(panelTags.filter(t => /\shidden>/.test(t)).length, 3, '初始只显示一个面板，其余 hidden');
assert.ok(!/\shidden>/.test(panelTags[0]), '默认显示第一个面板（GPU 选型）');
assert.ok(c.html.includes('aria-selected="true"'), '要标出当前选中的 tab');
assert.ok(!c.html.includes('aria-selected="true" aria-controls="api"'), '默认选中的不是模型 API');
// 哈希直达：四个 tab 的 id 都在切换逻辑里
['gpu', 'api', 'tf', 'news'].forEach(id => assert.ok(c.html.includes('#' + id), '切换逻辑里缺少哈希 ' + id));
assert.ok(c.html.includes('history.replaceState'), '哈希要用 replaceState 更新，不压历史记录');
assert.ok(c.html.includes('ArrowRight') && c.html.includes('ArrowLeft'), 'tab 要支持左右方向键');
assert.strictEqual(count(c.html, 'id="tfList"'), 1, 'Token 工厂容器 id 不能和面板 id 冲突');
assert.strictEqual(count(c.html, 'id="newsList"'), 1, '资讯列表 id 不能和面板 id 冲突');
assert.ok(!c.html.includes('id="news"><a'), '资讯列表不能误写进面板 id');

// 资讯只保留近半年（渲染时按当前时间往前推 180 天算切点，这里独立算一遍，不写死日期）
const NEWS_DAYS = 180;
const cutDate = new Date();
cutDate.setHours(0, 0, 0, 0);
cutDate.setDate(cutDate.getDate() - NEWS_DAYS);
const CUT = cutDate.getFullYear() * 10000 + (cutDate.getMonth() + 1) * 100 + cutDate.getDate();
const newsDateOf = n => {
  for (const s of [n.date, n.snippet]) {
    const m = /(\d{4})\s*[-/年]\s*(\d{1,2})\s*[-/月]\s*(\d{1,2})/.exec(String(s || ''));
    if (m) return Number(m[1]) * 10000 + Number(m[2]) * 100 + Number(m[3]);
  }
  return null;
};
const oldNews = (cData.news || []).filter(n => { const t = newsDateOf(n); return t != null && t < CUT; });
assert.ok(oldNews.length > 0, '源数据里应有一条超过半年的资讯用于验证过滤');
oldNews.forEach(n => assert.ok(!c.html.includes(n.title), '过期资讯必须被过滤：' + n.title));
const relNews = (cData.news || []).filter(n => /\d+\s*天\s*之?前/.test(String(n.snippet || '')) && newsDateOf(n) == null)
  .filter(n => Number(/(\d+)\s*天\s*之?前/.exec(String(n.snippet))[1]) <= NEWS_DAYS);
assert.ok(relNews.length > 0, '源数据里应有近期的相对时间资讯');
relNews.forEach(n => assert.ok(c.html.includes(n.title), '相对时间资讯必须保留：' + n.title));

// 渲染出来的资讯条目数必须和按规则算出来的条数一致，且每条都带得出日期或相对时间
const keptNews = (cData.news || []).filter(n => {
  const t = newsDateOf(n);
  if (t != null) return t >= CUT;
  const m = /(\d+)\s*天\s*之?前/.exec(String(n.snippet || ''));
  return m ? Number(m[1]) <= NEWS_DAYS : false;
});
assert.strictEqual(count(c.html, "<ul class=\"news\" id=\"newsList\">"), 1, '资讯列表容器只有一个');
const newsBlock = c.html.slice(c.html.indexOf('<ul class="news" id="newsList">'), c.html.indexOf('</ul>', c.html.indexOf('<ul class="news" id="newsList">')));
assert.strictEqual(count(newsBlock, '<li '), keptNews.length, '资讯条数必须与近半年过滤后的条数一致');
assert.ok(keptNews.length > 0, '近半年资讯不能全被过滤掉');
assert.ok(keptNews.length < (cData.news || []).length, '确实有资讯被过滤');
keptNews.forEach(n => assert.ok(newsBlock.includes(n.title), '保留的资讯必须出现在列表里：' + n.title));
assert.ok(c.html.includes('仅显示近半年内容。'), '资讯区块要有说明文字');

const ch = PAGES.render(ROOT, '/compute.html');
assert.ok(ch && ch.html, '/compute.html 必须直出，不能回退成静态空壳');
assert.strictEqual(ch.html, c.html, '/compute.html 与 /compute 直出结果应一致');
assert.strictEqual(Buffer.byteLength(ch.html), Buffer.byteLength(c.html), '/compute 与 /compute.html 直出字节数应一致');
assert.ok(ch.html.includes("<link rel='canonical' href='https://aiucc.cn/compute'>"), 'canonical 统一到 /compute');
assert.ok(!ch.html.includes("id='stamp'>加载中"), '更新时间要被替换掉');

// ---- inference ----
const iData = daily('inference.json');
const iPapers = (iData.papers || []).length;
const i = PAGES.render(ROOT, '/inference');
assert.ok(i && i.status === 200 && i.html, '/inference 必须直出');
assert.strictEqual(count(i.html, "class='pt'"), iPapers, '/inference 的论文卡片必须全部在 HTML 里');
assert.ok(iPapers >= 5, '论文篇数异常偏少（' + iPapers + '），请检查 inference.json 采集是否正常');

const ih = PAGES.render(ROOT, '/inference.html');
assert.ok(ih && ih.html, '/inference.html 必须直出，不能回退成静态空壳');
assert.strictEqual(ih.html, i.html, '/inference.html 与 /inference 直出结果应一致');
assert.ok(ih.html.includes("<link rel='canonical' href='https://aiucc.cn/inference'>"), 'canonical 统一到 /inference');

// ---- 不认识的路径仍然返回 null，交给静态文件 ----
assert.strictEqual(PAGES.render(ROOT, '/compute2'), null);

console.log('pages_ssr: ok（compute ' + cGroups.size + ' 个平台面板 / ' + cModels + ' 个厂商面板，inference ' + iPapers + ' 篇论文）');
