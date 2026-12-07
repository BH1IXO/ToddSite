#!/usr/bin/env node
'use strict';
// ingest.js —— 把 cron 日报（markdown）转成博客文章，写入 data/posts/
// 用法：node scripts/ingest.js --source <日报.md> --tag paper|news [--dry-run] [--force]
// 零依赖，只用 fs / path / crypto。核心函数导出给 fetch-sources.js 直接 require，不走 shell。
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const POSTS_DIR = path.join(__dirname, '..', 'data', 'posts');
// 文章字段顺序固定（与任务要求一致）
const FIELD_ORDER = ['id', 'title', 'date', 'tag', 'summary', 'body', 'link', 'source', 'published', 'createdAt'];

// ===== 第 1 部分：小工具 =====
function sha8(text) {
  return crypto.createHash('sha1').update(String(text), 'utf8').digest('hex').slice(0, 8);
}
function atomicWrite(file, text) {
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, file); // tmp + rename：写到一半断电也不会留下半个文件
}
function serializePost(post) {
  const ordered = {};
  for (const k of FIELD_ORDER) ordered[k] = post[k];
  return JSON.stringify(ordered, null, 2) + '\n'; // 保留文件末尾换行
}
function todayStr() {
  const d = new Date();
  const p = n => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
}
// 日期优先取文件名里的 YYYY-MM-DD，其次取正文 Run Time 行，最后用今天
function detectDate(sourceFile, text) {
  const m = path.basename(sourceFile).match(/(\d{4}-\d{2}-\d{2})/) || String(text).match(/Run Time:\**\s*(\d{4}-\d{2}-\d{2})/);
  return m ? m[1] : todayStr();
}

// ===== 第 2 部分：解析（[[PARSE]]）=====
// 【真实格式，2026-11-27 实测，以真实文件为准】
// 两种日报开头都有 ## Prompt（整份技能文档，里面全是示例标题），真正的产出在最后一个 ## Response 之后，
// 所以必须先截取 Response 之后的内容，否则示例会被当成条目。
// 资讯日报(06d320c5f6ee)：条目是二级标题「## 素材一（🔥今日最推荐）：标题」；键值是「- **来源**：媒体 → URL ｜ ...」「- **核心看点**：...」
//   「- **热度评级**：...」「- **切入角度**：...」，「- **可用金句/数据**：」后面接缩进子列表；「## 备选」「## 推荐汇总」这类栏目不是条目。
// 论文日报(efc0fb26f8d0)：没有标题行，条目是加粗行「**论文1：标题**」，下面是不带项目符号的「作者：/arXiv编号：/核心贡献：/为什么值得读：/论文链接：」；
//   「🔥 **第1条：标题**」是资讯类条目（tag=paper 时跳过，不算解析失败）。
// 同时兼容任务文档设想的格式：「### 1. 标题」+「- arXiv: ...」，「### 素材一：标题」+「**原文链接**：...」。
const KEY_ALIASES = {
  why: ['为什么值得读', '为什么重要', '推荐理由', '为什么值得学', '为什么值得看'],
  link: ['原文链接', '链接', '论文链接', '原文', 'url'],
  src: ['来源'],
  summary: ['要点', '摘要', '核心', '核心看点', '一句话总结', '简介'],
  contrib: ['核心贡献', '主要贡献', '贡献'],
  authors: ['作者'],
  arxiv: ['arxiv', 'arxiv编号', 'arxivid'],
  heat: ['热度', '热度评级'],
  quotes: ['可用金句/数据', '可用金句', '金句'],
  rating: ['重要性']
};
const ALIAS_MAP = {};
for (const f of Object.keys(KEY_ALIASES)) for (const a of KEY_ALIASES[f]) ALIAS_MAP[a.replace(/\s+/g, '').toLowerCase()] = f;
function normKey(k) { return String(k).replace(/[*`\s]/g, '').toLowerCase(); }
function mapKey(k) { const n = normKey(k); return ALIAS_MAP[n] || 'x_' + n; }
function mapKeyKnown(k) { return ALIAS_MAP[normKey(k)] || null; }
function cleanText(s) { return String(s || '').replace(/\*\*/g, '').replace(/`/g, '').replace(/[ \t]+/g, ' ').replace(/ *\n */g, '\n').trim(); }

// 标题前缀：素材一：/ 论文1： / 第1条： / 素材一（🔥今日最推荐）：
const PREFIX_RE = /^(?:素材|论文|第)\s*[一二三四五六七八九十百零\d]+\s*[条篇个]?(?:\s*[（(][^）)]*[）)])?\s*[：:.、]/;
const NUMBERED_RE = /^\d+\s*[.、)）]\s*\S/;
// 日报末尾给创作者看的策划小节，不是素材条目。命中就不当作条目开头。
// 注：「30 秒」里的「秒」必须出现，否则「30 亿参数…」这类以 30 开头的真标题会被误杀；
//     关键词后必须紧跟分隔符/行尾或策划类后缀，否则「剪辑师被 AI 取代」「字幕组…」这类真标题会被误杀。
const PLANNING_RE = /^\s*(?:首选|首推|次选|备选|开场白|30\s*秒(?:开场白|脚本)?|口播|制作备注|拍摄备注|封面|标题备选|素材组合|剪辑|B\s*roll|配乐|字幕|选题|发布(?:建议|时间))(?=\s*(?:[：:（(·｜|\-—]|$|脚本|建议|备注|推荐|方案|稿|快发|清单))/i;
function cleanTitle(t) {
  let s = String(t).replace(/\*\*/g, '').replace(/`/g, '').trim();
  s = s.replace(/^[^\p{L}\p{N}]+/u, ''); // 去掉开头的 emoji 等符号
  s = s.replace(/^(?:素材|论文|第)\s*[一二三四五六七八九十百零\d]+\s*[条篇个]?(?:\s*[（(][^）)]*[）)])?\s*[：:.、]\s*/, ''); // 去「素材一：」类前缀
  s = s.replace(/^\d+\s*[.、)）]\s*/, ''); // 去「1.」类序号
  return s.trim();
}
function isEntryText(t) { return PREFIX_RE.test(t) || NUMBERED_RE.test(t); }
// 判断一行是不是条目开头：二~四级标题（三、四级一律算条目，二级须带「素材/论文/第N条/序号」），或整行加粗且带前缀
function entryStart(line) {
  let m = line.match(/^(#{2,4})\s+(.+?)\s*#*\s*$/);
  if (m) {
    const text = m[2].replace(/\*\*/g, '').replace(/^[^\p{L}\p{N}]+/u, '');
    if (PLANNING_RE.test(text)) return null; // 策划小节直接不算条目，落到 isTerminator 终止当前条目
    if (m[1].length >= 3 || isEntryText(text)) return { raw: text, title: cleanTitle(text), level: m[1].length };
    return null;
  }
  m = line.match(/^[^\p{L}\p{N}*]*\*\*(.+?)\*\*\s*$/u);
  if (m && PLANNING_RE.test(m[1].trim())) return null; // 加粗形式的策划小节（如「**首选：素材1…**」）同样不算条目
  if (m && isEntryText(m[1].trim())) return { raw: m[1].trim(), title: cleanTitle(m[1]), level: 9 };
  return null;
}
// 条目结束：任意非条目标题、分隔线、📈💡📚 开头的栏目行、整行加粗的小标题
function isTerminator(line) {
  return /^#{1,6}\s/.test(line) || /^\s*(?:---+|\*\*\*+)\s*$/.test(line) || /^[📈💡📚]/u.test(line) || /^\*\*[^*]+\*\*\s*$/.test(line);
}
// 键值行：「- **键**：值」「**键**：值」「- 键：值」「键：值」（后两种要求键名在同义表里，避免误伤普通句子）；缩进行属于上一个键的续行
function parseKV(line) {
  if (/^\s{2,}/.test(line)) return null;
  const s = line.replace(/^[-*+]\s+/, '').trim();
  let m = s.match(/^\*\*(.{1,16}?)\*\*\s*[：:]\s*(.*)$/) || s.match(/^\*\*(.{1,16}?)\s*[：:]\s*\*\*\s*(.*)$/);
  if (m) return { key: mapKey(m[1]), value: m[2] };
  m = s.match(/^(.{1,16}?)\s*[：:]\s*(.*)$/);
  if (m) { const k = mapKeyKnown(m[1]); if (k) return { key: k, value: m[2] }; }
  return null;
}
function appendField(fields, key, val) {
  val = String(val || '').trim();
  if (!val) return;
  fields[key] = fields[key] ? fields[key] + '\n' + val : val;
}
const URL_RE = /https?:\/\/[^\s)）（｜|>\]」”，。]+/g;
function trimUrl(u) { return u.replace(/[.,，。;；、]+$/, ''); }
function allUrls(s) { return (String(s || '').match(URL_RE) || []).map(trimUrl); }
// 整行（去掉缩进、列表符号、尖括号后）就是一个纯 URL，才算「裸 URL 行」；正文里夹着 URL 的句子不算。
// 允许 URL 后面跟一个括号备注，如「https://www.geekpark.net（首页头条）」，备注不进链接。
function bareUrlLine(line) {
  const s = String(line).trim().replace(/^[-*+]\s+/, '').replace(/^<(.+)>$/, '$1').trim();
  const m = s.match(new RegExp('^' + URL_RE.source));
  if (!m) return '';
  const rest = s.slice(m[0].length).trim();
  return !rest || /^[（(【][^）)】]*[）)】]$/.test(rest) ? trimUrl(m[0]) : '';
}
// 社交平台链接（日报常附一条 tweet），不适合当「原文链接」
const SOCIAL_RE = /^https?:\/\/(?:[\w-]+\.)*(?:twitter\.com|x\.com|t\.co|weibo\.com|weibo\.cn)(?:[\/:?#]|$)/i;
function isSocial(u) { return SOCIAL_RE.test(u); }
function pickLink(urls) { return urls.find(u => !isSocial(u)) || urls[0] || ''; }

// 原文日期：日报标题/来源里写着「WIRED（12月6日早）」「arXiv:2612.03914（12月2日提交）」，入库应用这个日期而不是整理日。
// 规则：来源字符串里的日期优先（它是署名）；来源里没有，才看 summary / quotes，并且只认整理日前 14 天内的
//（正文里常有「3月4日删数据」「2027年1月4日停托管」这类事件日期，不能当原文日期）。
// 晚于整理日的一律不认（「12月9日起下架」是未来事件）。多个候选取最早。都没有就退回整理日，不猜。
const CN_DATE_RE = /(?:(\d{4})\s*年\s*)?(\d{1,2})\s*月\s*(\d{1,2})\s*[日号]/g;
const BODY_DATE_WINDOW_DAYS = 14;
function ymd(y, m, d) { const p = n => String(n).padStart(2, '0'); return y + '-' + p(m) + '-' + p(d); }
function datesIn(text, fallbackDate) {
  const [fy, fm] = fallbackDate.split('-').map(Number);
  const out = [];
  for (const m of String(text || '').matchAll(CN_DATE_RE)) {
    const mo = +m[2], d = +m[3];
    if (mo < 1 || mo > 12 || d < 1 || d > 31) continue;
    const y = m[1] ? +m[1] : (mo > fm ? fy - 1 : fy); // 月份大于日报月份 → 上一年
    const s = ymd(y, mo, d);
    if (s <= fallbackDate) out.push({ date: s, text: m[0] });
  }
  return out;
}
function daysBetween(a, b) { return (Date.parse(b + 'T00:00:00Z') - Date.parse(a + 'T00:00:00Z')) / 86400000; }
// 返回 { date, basis }；basis 是命中的原文片段（便于核查），退回整理日时 basis 为空
function pickOriginDateInfo(item, fallbackDate) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(fallbackDate || ''))) return { date: fallbackDate || '', basis: '' };
  const earliest = arr => arr.reduce((a, b) => (b.date < a.date ? b : a));
  const fromSrc = datesIn(item.srcText || item.srcName, fallbackDate);
  if (fromSrc.length) { const e = earliest(fromSrc); return { date: e.date, basis: '来源：' + e.text }; }
  const fromBody = [['summary', item.summary], ['quotes', item.quotes]]
    .flatMap(([k, t]) => datesIn(t, fallbackDate).map(x => ({ ...x, text: k + '：' + x.text })))
    .filter(x => daysBetween(x.date, fallbackDate) <= BODY_DATE_WINDOW_DAYS);
  if (fromBody.length) { const e = earliest(fromBody); return { date: e.date, basis: e.text }; }
  return { date: fallbackDate, basis: '' };
}
function pickOriginDate(item, fallbackDate) { return pickOriginDateInfo(item, fallbackDate).date; }
// parseMarkdown 没拿到整理日时，从正文里找：Run Time 行 →「2026年12月7日」式的日报大标题 → 今天
function detectReportDate(text) {
  let m = String(text).match(/Run Time:\**\s*(\d{4}-\d{2}-\d{2})/);
  if (m) return m[1];
  m = String(text).match(/^#\s.*?(\d{4})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日/m);
  return m ? ymd(+m[1], +m[2], +m[3]) : todayStr();
}

// 解析整份 markdown，返回条目数组：
// { title, kind(paper|news), link, srcLinks, date, dateBasis, arxivId, authors, srcName, summary, contrib, why, heat, quotes, valid }
// reportDate：日报整理日（YYYY-MM-DD），用于推断原文日期的年份和兜底；不传则从正文推断。
function parseMarkdown(text, reportDate) {
  text = String(text);
  const fallbackDate = reportDate || detectReportDate(text);
  const marks = [...text.matchAll(/^## Response\s*$/gm)];
  const last = marks[marks.length - 1];
  const body = last ? text.slice(last.index + last[0].length) : text;
  const entries = [];
  let cur = null, lastKey = null;
  for (const line of body.split(/\r?\n/)) {
    const st = entryStart(line);
    if (st) { cur = { raw: st.raw, title: st.title, fields: {}, linkUrls: [], srcUrls: [] }; entries.push(cur); lastKey = null; continue; }
    if (isTerminator(line)) { cur = null; lastKey = null; continue; }
    if (!cur) continue;
    // 裸 URL 行（常缩进挂在「来源」下面）：单独收集，不并进任何文本字段
    const bare = bareUrlLine(line);
    if (bare) { cur.srcUrls.push(bare); continue; }
    const kv = parseKV(line);
    let key = null, val = '';
    if (kv) { key = kv.key; val = kv.value; lastKey = key; }
    else if (line.trim() && lastKey) { key = lastKey; val = line.replace(/^\s*[-*+]\s+/, ''); }
    if (!key) continue;
    appendField(cur.fields, key, val);
    // 来源链接按原文出现顺序记录（「来源」行内联 URL、续行里的「补充：URL」与裸 URL 行交错时不打乱顺序）
    if (key === 'link') cur.linkUrls.push(...allUrls(val));
    else if (key === 'src') cur.srcUrls.push(...allUrls(val));
  }
  return entries.map(e => {
    const f = e.fields;
    const arxivId = (String(f.arxiv || '').match(/\d{4}\.\d{4,5}/) || [])[0] || '';
    // 所有来源链接：显式「原文链接」优先，其后是来源区里按出现顺序的 URL，去重保序
    const srcLinks = [...new Set([...e.linkUrls, ...e.srcUrls])];
    const link = pickLink(srcLinks) || (arxivId ? 'https://arxiv.org/abs/' + arxivId : '');
    // 类型：「论文N」是论文；「第N条/素材N」是资讯；其余标题看有没有 arXiv 字段或链接
    const kind = /^论文/.test(e.raw) ? 'paper' : /^(第|素材)/.test(e.raw) ? 'news' : (f.arxiv || /arxiv\.org/.test(link) ? 'paper' : 'news');
    const item = {
      title: e.title, kind, link, srcLinks, date: fallbackDate, dateBasis: '', arxivId,
      authors: cleanText(f.authors),
      srcName: cleanText(String(f.src || '').split(/[→｜|]|https?:\/\//)[0]), // 来源行形如「量子位 → URL ｜ 项目官网 URL（备注）」，只取第一段媒体名
      summary: cleanText(f.summary), contrib: cleanText(f.contrib), why: cleanText(f.why),
      heat: cleanText(f.heat), quotes: cleanText(f.quotes)
    };
    // 日期看完整来源串（srcName 只留了「→」前的媒体名，「Bloomberg → The Verge（12月6日 19:11 UTC）」的日期在后半段）
    const od = pickOriginDateInfo({ srcText: cleanText(f.src), summary: item.summary, quotes: item.quotes }, fallbackDate);
    item.date = od.date; item.dateBasis = od.basis;
    item.valid = !!(item.title && (item.link || item.summary || item.contrib || item.why));
    return item;
  });
}

// ===== 第 3 部分：把条目写成文章正文（[[COMPOSE]]）=====
// 前端 post.html 只认：空行分段、# 开头的标题（渲染成 h2）、图片；不认加粗/列表/链接。所以正文只用「空行分段 + ## 小标题」，链接以纯文本放在底部。
function sentences(t) { return String(t || '').split('\n').flatMap(l => l.match(/[^。！？]+[。！？]?/g) || []).map(s => s.trim()).filter(Boolean); }
function clip(t, n) { t = String(t || '').replace(/\s+/g, ' ').trim(); return t.length > n ? t.slice(0, n - 1).replace(/[，、；,;:：\s]+$/, '') + '…' : t; }
function balanced(s) { for (const [o, c] of [['（', '）'], ['(', ')'], ['「', '」'], ['“', '”'], ['《', '》'], ['‘', '’']]) if (s.split(o).length !== s.split(c).length) return false; return true; }
// 太长时在最后一个完整的分句处截断（避免半句话加省略号），括号和引号必须成对；找不到合适位置才退回硬截断
function clauseCut(s, n, strict) {
  if (s.length <= n) return s;
  for (let i = Math.min(n, s.length - 1); i >= 15; i--) {
    if ('；，;,'.includes(s[i]) && balanced(s.slice(0, i))) return s.slice(0, i);
  }
  return strict ? '' : clip(s, n); // strict：切不干净就返回空，由调用方决定省略这一句
}
function firstSentence(t, n, strict) { return clauseCut((sentences(t)[0] || '').replace(/[。！？]+$/, '').trim(), n, strict); }
function endSentence(s) { return !s || /[。！？…]$/.test(s) ? s : s + '。'; }
// 长文本按句子切成每段约 110 字，读起来不压抑
function paragraphize(t, size) {
  const out = []; let cur = '';
  for (const s of sentences(t)) { cur += s; if (cur.length >= size) { out.push(cur); cur = ''; } }
  if (cur) { if (out.length && cur.length < 20) out[out.length - 1] += cur; else out.push(cur); }
  return out;
}

// 「怎么用到我的工作里」：按标题和内容里的关键词判断论文属于哪一类，套对应的具体建议（规则模板，不调用任何模型）
const TOPICS = [
  { re: /监控|安全|攻击|红队|对齐|漏检|越狱|评估|评测|monitor|safety|attack|red.?team|jailbreak|evaluat|benchmark/i, text: '如果我在给自己的 AI 产品做安全或质量自测，可以先用这篇的思路检查一遍：现在用的攻击样本和评测方法够不够强，别测出来的只是测试者的水平。具体做法是把评测拆成「生成方式」和「优化程度」两个维度，各跑几档再看结果的波动；波动越大，之前的单点结论越不能直接当依据。' },
  { re: /agent|智能体|多智能体|工具调用|orchestr/i, text: '对我做的 agent 项目，最直接的用法是把它的设计当检查清单：任务怎么拆、结果由谁来验证、出错后怎么回退。可以挑一个现有流程补上一道验证环节，再对比补之前和补之后的成功率与单次成本，用数据决定要不要推广。' },
  { re: /transformer|loop|预训练|架构|attention|moe|pretrain/i, text: '这篇偏模型架构，适合先小规模复现再决定要不要采用：挑一个 10 亿参数以内的开源模型，按论文设置跑一组对照实验，重点看效率收益和推理延迟能不能同时成立。如果只做应用层，把它当选型参考就行，等开源实现和推理框架支持后再评估成本变化。' },
  { re: /检索|rag|retriev|知识库|记忆|memory/i, text: '放到我的知识库或检索类项目里，可以先拿一批真实的用户问题做对比：同样的数据，分别用现有方案和这篇的思路各跑一遍，看召回的准确度和回答的稳定性。提升明显再考虑改造索引或记忆结构，不明显就先记下来观望。' },
  { re: /视觉|视频|图像|多模态|vision|video|image|multimodal|diffusion/i, text: '放到我的多模态或内容生成类需求里，可以先找几个典型场景试一试：同一批素材分别用现有方案和这篇的方法各出一版，对比质量、速度和单条成本。能明显省钱或提质，再考虑接进正式流程。' },
  { re: /成本|延迟|推理|量化|蒸馏|效率|latency|inference|quantiz|distill/i, text: '对我做的上线产品，这篇最实际的价值在成本和延迟：把它的方法放到自己的真实请求上测一遍，算出每次请求的耗时和费用变化。如果能省下一截，就值得写进下一轮的优化清单。' }
];
const DEFAULT_TOPIC = { text: '可以先把它的核心结论整理成一页笔记，再挑一个最容易验证的点，在我手头的真实任务上做一次小实验。不用追求复现全部结果，只要确认这个思路在自己的数据和场景里有没有明显收益，再决定值不值得投入更多时间。' };
// 先只看标题匹配，匹配不上再看全文，减少被正文里的零星词误导
function pickTopic(title, all) {
  for (const src of [title, all]) for (const t of TOPICS) if (t.re.test(src)) return t;
  return DEFAULT_TOPIC;
}

// 论文：导语 → 为什么值得读 → 核心贡献 → 怎么用到我的工作里 → 原文链接
function composePaper(it) {
  const core = it.contrib || it.summary || it.why;
  const p = [];
  p.push('今天推荐读的一篇论文是《' + it.title + '》' + (it.arxivId ? '（arXiv:' + it.arxivId + '）' : '') + (it.authors ? '，作者：' + it.authors : '') + '。' + (core ? endSentence('它主要讲的是：' + firstSentence(core, 100)) : ''));
  if (it.why) p.push('## 为什么值得读', ...paragraphize(it.why, 110));
  if (it.contrib) p.push('## 核心贡献', ...paragraphize(it.contrib, 110));
  if (!it.why && !it.contrib && it.summary) p.push('## 核心内容', ...paragraphize(it.summary, 110));
  p.push('## 怎么用到我的工作里', pickTopic(it.title, [it.title, it.contrib, it.why, it.summary].join(' ')).text);
  if (it.link) p.push('原文链接：' + it.link);
  const others = otherSources(it);
  if (others.length) p.push('其他来源：' + others.join(' '));
  return stripCreatorNotes(p.join('\n\n'));
}

// 来源行常混着 markdown 链接、文章编号和备注，只留一个干净的媒体名；拿不准就整段略过
function cleanSource(s) {
  const t = String(s || '')
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/https?:\/\/\S*/g, ' ')
    .replace(/[\[\]（）()【】<>]/g, ' ').replace(/[＋+｜|]/g, ' ')
    .replace(/\s+/g, ' ').trim();
  if (!t || t.length > 14 || /[\d\/…]|\.(com|org|net|ai|io|cn|co)\b|github|指控/i.test(t)) return '';
  return t.replace(/[。，,、:：;；\s]+$/, '');
}
// 摘要/推荐理由里已经被导语用掉的部分：整句用掉就把剩下的交给正文；只切到分句中间，就把尾巴接回导语同一段
function splitLead(t, lead) {
  const s = String(t || '').trim();
  if (!lead || !s.startsWith(lead)) return { tail: '', rest: s };
  const after = s.slice(lead.length);
  if (/^[。！？…]/.test(after)) return { tail: '', rest: after.replace(/^[。！？…\s]+/, '').trim() };
  if (/^[，、；：,;]/.test(after)) {
    const m = after.match(/^[^。！？]*[。！？]/); // 尾巴只接到本句结束，后面的句子照常分段
    const tail = m ? m[0] : after;
    return { tail, rest: after.slice(tail.length).trim() };
  }
  return { tail: '', rest: s };
}
// 引用多半是中英混排，英文句末已经有 . ! ? 就不再补中文句号
function endQuote(s) {
  return /[。！？…]$/.test(s) || /[.!?][”’"']?$/.test(s) ? s : s + '。';
}

// 正文里绝不能出现的创作备注措辞。出现即判定为污染行，整行丢弃。
const CREATOR_NOTE_RE = /(?:必念|素材\s*\d|素材组合|会更有层次|开场白|口播|金句|揭黑向|安全垫|制作备注|拍摄备注|给创作者|做\s*["“]?[^"”]{0,12}人设|配合.{0,12}一起做|标题备选|封面建议|B\s*roll)/i;
// 作用于最终 body：污染可能从 quotes / heat / why 任何字段混进来，所以不按字段过滤，而是对成品逐行过滤。
// 行被删光后留下的空小标题（如「## 相关细节」下面什么都没了）一并去掉。
function stripCreatorNotes(body) {
  const lines = String(body || '').split('\n').filter(l => !CREATOR_NOTE_RE.test(l));
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    if (/^#{1,6}\s/.test(lines[i])) {
      let j = i + 1;
      while (j < lines.length && !lines[j].trim()) j++;
      if (j >= lines.length || /^#{1,6}\s|^原文链接[：:]/.test(lines[j])) continue; // 空节（下面直接是下一节或原文链接）
    }
    out.push(lines[i]);
  }
  return out.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

// 资讯：导语（直接讲这条讲什么）→ 正文展开 → 相关细节 → 原文链接
function composeNews(it) {
  const p = [];
  const base = it.summary || it.why;
  const lead = firstSentence(base, 120, true); // 切不干净就不写这句导语，正文展开里有完整原句
  const cut = splitLead(base, lead);
  const src = cleanSource(it.srcName);
  p.push(endSentence(endSentence(it.title) + (src ? '这条消息来自' + src + '。' : '') + lead + cut.tail));
  // 导语用掉的那句不再重复；哪边出的导语，就从哪边扣掉
  const detail = [];
  const restSummary = it.summary === base ? cut.rest : it.summary;
  const restWhy = it.why === base ? cut.rest : it.why;
  if (restSummary) detail.push(...paragraphize(restSummary, 110));
  if (restWhy) detail.push(...paragraphize(restWhy, 110));
  if (detail.length) p.push(...detail);
  const qs = String(it.quotes || '').split('\n').map(s => s.replace(/^[“「]|[”」]$/g, '').trim()).filter(Boolean).slice(0, 3);
  if (qs.length) p.push('## 相关细节', ...qs.map(q => endQuote(clip(q, 140))));
  if (it.link) p.push('原文链接：' + it.link);
  const others = otherSources(it);
  if (others.length) p.push('其他来源：' + others.join(' '));
  return stripCreatorNotes(p.join('\n\n'));
}
// 除原文链接外的其他来源链接（社交链接也列出，读者可自行点开）
function otherSources(it) { return (it.srcLinks || []).filter(u => u !== it.link); }

function composeBody(it, tag) { return (tag === 'paper' ? composePaper(it) : composeNews(it)).trim(); }
function makeSummary(it, tag) {
  // 论文：核心贡献首句信息最完整，单独放在列表里也看得懂；「为什么值得读」常以「它给的是…」这类承接句开头，不适合做摘要
  const base = tag === 'paper' ? (it.contrib || it.summary || it.why) : (it.summary || it.why || it.contrib);
  return endSentence(firstSentence(base, 120) || it.title);
}

// ===== 第 4 部分：去重与写入（[[RUN]]）=====
// 扫描 data/posts/ 里已有文章，收集 title / link / 文件名，用来做二次去重
function loadExisting() {
  const titles = new Map(), links = new Map(), ids = new Set();
  if (!fs.existsSync(POSTS_DIR)) return { titles, links, ids };
  for (const f of fs.readdirSync(POSTS_DIR).filter(f => f.endsWith('.json'))) {
    ids.add(f.slice(0, -5));
    try {
      const p = JSON.parse(fs.readFileSync(path.join(POSTS_DIR, f), 'utf-8'));
      if (p && p.title) titles.set(String(p.title).trim(), f);
      if (p && p.link) links.set(String(p.link).trim(), f);
    } catch (e) { /* 坏文件不影响去重，直接忽略 */ }
  }
  return { titles, links, ids };
}

// 核心函数：处理一个日报文件。opts: { source, tag, dryRun, force, limit, verbose, log }
// 返回 { added, skipped, exists, failed, ignored, truncated, items }
function ingestFile(opts) {
  const log = opts.log || console.log;
  const tag = opts.tag, dry = !!opts.dryRun, force = !!opts.force;
  const kindName = tag === 'paper' ? '论文' : '资讯';
  const res = { added: 0, skipped: 0, exists: 0, failed: 0, ignored: 0, truncated: 0, items: [] };
  const source = path.resolve(opts.source);
  const text = fs.readFileSync(source, 'utf-8');
  const date = detectDate(source, text);
  const all = parseMarkdown(text, date);
  log((dry ? '[试运行] ' : '') + '读取日报：' + path.basename(source) + '（日期 ' + date + '，按「' + kindName + '」处理），共识别出 ' + all.length + ' 个条目');

  let cands = [];
  for (const it of all) {
    if (it.kind !== tag) { res.ignored++; log('忽略（不是' + kindName + '类条目）：' + it.title); continue; }
    if (!it.valid) { res.failed++; res.skipped++; log('SKIP (解析失败)：' + (it.title || '(没有标题)')); continue; }
    cands.push(it);
  }
  if (opts.limit && cands.length > opts.limit) {
    res.truncated = cands.length - opts.limit;
    cands = cands.slice(0, opts.limit);
    log('条目超过单次上限 ' + opts.limit + ' 篇，已截断，丢弃后面 ' + res.truncated + ' 条');
  }

  const ex = loadExisting();
  if (!dry && !fs.existsSync(POSTS_DIR)) fs.mkdirSync(POSTS_DIR, { recursive: true });
  for (const it of cands) {
    const title = it.title.trim();
    const id = tag + '-' + date + '-' + sha8(title); // 标题 sha1 前 8 位；id 仍用整理日，保证与已入库/已上线文章的 id 去重口径不变
    const dup = !force && (ex.titles.has(title) || (it.link && ex.links.has(it.link)) || ex.ids.has(id));
    if (dup) { res.exists++; res.skipped++; log('SKIP (exists): ' + title); continue; }
    const post = {
      id, title, date: it.date || date, tag, // date 用原文日期（解析不到时 it.date 就是整理日）
      summary: makeSummary(it, tag),
      body: composeBody(it, tag),
      link: it.link || '',
      source: path.basename(source),
      published: true,
      createdAt: new Date().toISOString(),
      valid: it.valid // 只供 push-online 兜底判断；serializePost 与服务端 PUT 都按白名单取字段，不会落盘/上线
    };
    if (dry) {
      log('[试运行] 将新增：' + id + ' ｜ ' + title);
      log('    摘要：' + post.summary);
      log('    正文：' + post.body.length + ' 字，' + post.body.split(/\n\s*\n/).length + ' 段' + (post.link ? '，链接 ' + post.link : '，没有链接'));
      if (opts.verbose) log(post.body.split('\n').map(l => '      | ' + l).join('\n'));
    } else {
      atomicWrite(path.join(POSTS_DIR, id + '.json'), serializePost(post));
      log('新增：' + id + ' ｜ ' + title);
    }
    ex.titles.set(title, id + '.json'); if (post.link) ex.links.set(post.link, id + '.json'); ex.ids.add(id); // 同一次运行里的重复条目也拦住
    res.added++; res.items.push(post);
  }
  log((dry ? '[试运行] ' : '') + '新增 ' + res.added + ' 篇，跳过 ' + res.skipped + ' 篇（已存在 ' + res.exists + ' / 解析失败 ' + res.failed + '）' + (res.ignored ? '；另有 ' + res.ignored + ' 条不属于' + kindName + '类，已忽略' : ''));
  return res;
}

// ===== 第 5 部分：命令行入口（[[CLI]]）=====
function parseArgs(argv) {
  const a = { source: '', tag: '', dryRun: false, force: false, verbose: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const x = argv[i];
    if (x === '--source') a.source = argv[++i] || '';
    else if (x === '--tag') a.tag = argv[++i] || '';
    else if (x === '--dry-run') a.dryRun = true;
    else if (x === '--force') a.force = true;
    else if (x === '--verbose') a.verbose = true;
    else if (x === '--help' || x === '-h') a.help = true;
    else { console.error('不认识的参数：' + x); a.bad = true; }
  }
  return a;
}
function usage() {
  console.log('用法：node scripts/ingest.js --source <日报.md> --tag paper|news [--dry-run] [--force] [--verbose]\n' +
    '  --source   cron 产出的日报 markdown 文件\n' +
    '  --tag      paper（论文日报）或 news（资讯日报）\n' +
    '  --dry-run  试运行：只打印将写入什么，不落盘\n' +
    '  --force    忽略去重，强制写入\n' +
    '  --verbose  试运行时把完整正文也打印出来');
}
function main() {
  const a = parseArgs(process.argv.slice(2));
  if (a.help) { usage(); return; }
  if (a.bad || !a.source || !['paper', 'news'].includes(a.tag)) {
    console.error('参数不完整或不正确：必须给出 --source 文件，并且 --tag 只能是 paper 或 news。');
    usage();
    process.exitCode = 2;
    return;
  }
  if (!fs.existsSync(a.source)) { console.error('找不到日报文件：' + a.source); process.exitCode = 1; return; }
  try {
    const r = ingestFile({ source: a.source, tag: a.tag, dryRun: a.dryRun, force: a.force, verbose: a.verbose });
    if (r.added === 0 && r.skipped === 0) console.error('没有解析出任何可用条目，请检查日报格式是否变化。');
  } catch (e) {
    console.error('处理失败：' + e.message);
    process.exitCode = 1;
  }
}

module.exports = { ingestFile, parseMarkdown, pickOriginDate, composeBody, makeSummary, sha8, loadExisting, POSTS_DIR, PLANNING_RE, CREATOR_NOTE_RE };
if (require.main === module) main();
