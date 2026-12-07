#!/usr/bin/env node
'use strict';
// push-online.js —— 日报 → 线上博客（走 /api 直推，不碰 git）
// 用法：
//   SITE_URL=https://aiucc.cn ADMIN_PASSWORD=xxx node scripts/push-online.js [--dry-run] [--limit 5]
//   node scripts/push-online.js --source <日报.md> --tag paper   （只推单个文件）
//
// 为什么不用 git：deploy.yml 里 `git checkout origin/main -- . ':(exclude)data'` 明确排除 data/，
// 所以提交到 git 的 data/posts/*.json 永远不会生效，线上内容只能走 API 写入。
//
// 流程：复用 ingest.js 的解析器（dry-run 模式取 items）→ 深度闸门拦截 → 拉线上已有列表做去重 → PUT /api/posts/:id
// 深度闸门：本文件里的 depthCheck()。规则模板拼出来的稿子（没五节、没判断、字数不够、夹内部备注）一律不上线，
// 只有人写的五节深度稿才该出现在博客里。被拦下的素材写进 data/drafts/blocked.jsonl，等 Agent 拿它写深度稿。
// 闸门只能拦、不能写；真正的深度稿由 Agent（人写不出来时由会读原文的模型写）产出。--force-depth 可绕过（不建议）。

const fs = require('fs');
const path = require('path');
const os = require('os');
const { ingestFile } = require('./ingest.js');

const SITE = (process.env.SITE_URL || 'https://aiucc.cn').replace(/\/$/, '');
const TOKEN_FILE = path.join(os.homedir(), '.hermes', 'aiucc_token');

function log(...a) { console.log(...a); }
function die(msg) { console.error('❌ ' + msg); process.exit(1); }

function parseArgs(argv) {
  const a = { dryRun: false, limit: 5, source: '', tag: '', token: '', keepLocal: false, forceDepth: false };
  for (let i = 0; i < argv.length; i++) {
    const x = argv[i];
    if (x === '--dry-run') a.dryRun = true;
    else if (x === '--limit') a.limit = parseInt(argv[++i], 10) || 5;
    else if (x === '--source') a.source = argv[++i] || '';
    else if (x === '--tag') a.tag = argv[++i] || '';
    else if (x === '--token') a.token = argv[++i] || '';
    else if (x === '--keep-local') a.keepLocal = true;
    else if (x === '--force-depth') a.forceDepth = true;
  }
  return a;
}

async function api(method, p, { token, body } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers['x-token'] = token;
  const res = await fetch(SITE + p, {
    method, headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let data = null;
  const text = await res.text();
  try { data = text ? JSON.parse(text) : null; } catch (e) { data = { raw: text }; }
  return { status: res.status, ok: res.ok, data };
}

async function login(password) {
  const r = await api('POST', '/api/login', { body: { password } });
  if (!r.ok || !r.data || !r.data.token) die('登录失败（HTTP ' + r.status + '）：' + JSON.stringify(r.data));
  return r.data.token;
}

// 线上已有文章的标题 + 链接 + id，用于跨机器去重
async function fetchOnlineIndex(token) {
  const r = await api('GET', '/api/posts?tag=all', { token });
  if (!r.ok) die('拉取线上文章列表失败（HTTP ' + r.status + '）');
  const titles = new Set(), links = new Set(), ids = new Set();
  for (const p of r.data || []) {
    if (p.title) titles.add(String(p.title).trim());
    ids.add(p.id);
    // 列表接口不一定带 link，稍后用单篇接口补
  }
  return { titles, links, ids };
}

// 日报找最新的（早于 maxAgeHours 则视为过期）
function latestReport(dir, maxAgeHours = 24) {
  if (!fs.existsSync(dir)) return null;
  const files = fs.readdirSync(dir).filter(f => f.endsWith('.md'))
    .map(f => ({ f, full: path.join(dir, f), mtime: fs.statSync(path.join(dir, f)).mtimeMs }))
    .sort((a, b) => b.mtime - a.mtime);
  if (!files.length) return null;
  const top = files[0];
  const ageH = (Date.now() - top.mtime) / 3600000;
  return { ...top, ageH };
}

// 用 ingest.js 的解析器取出文章对象（走 dry-run，不落本地盘）
function extract(sourceFile, tag, limit) {
  const items = [];
  const sink = () => {}; // 吞掉 ingest 的日志，稍后统一输出
  const res = ingestFile({ source: sourceFile, tag, dryRun: true, limit, log: sink, verbose: false });
  return res.items || [];
}

// ---------- 深度闸门 ----------
// 为什么放在这里：博客「变简单」的根因是自动流水线用规则模板把一条几百字的日报素材
// 拼成 300~700 字的摘要文，结构上没有判断、没有延展。这种稿子不该出现在博客上。
// 闸门只拦不修：字数/五节/判断/禁区词任一项不过，就不推，并给出交给人写的信号。
const GATE = {
  total: 1400,
  sections: {
    '这条讲了什么': 180, '关键数据': 200, '为什么值得关注': 220, '我的判断': 250, '值得思考的地方': 250
  },
  shortTitle: { min: 2, max: 4 },
  banned: ['适合口播', '口播', '热度判断', '潜在热度', '选题', '视频选题', '可以直接引用', '必念',
    '素材1', '素材 1', '揭黑向', '安全垫', '制作备注', '开场白脚本',
    '要冷静的地方', '别被带节奏', '泼冷水', '值得注意的是', '综上所述', '总而言之']
};
function cnLen(s) { const a = String(s || '').match(/[\u4e00-\u9fff]|[A-Za-z0-9]+/g); return a ? a.length : 0; }
function splitSecs(body) {
  const out = {}; let cur = null;
  for (const ln of String(body || '').split('\n')) {
    const m = ln.match(/^#{2,3}\s+(.+?)\s*$/);
    if (m) { cur = m[1].trim().replace(/^「|」$/g, ''); out[cur] = ''; continue; }
    if (cur) out[cur] += ln + '\n';
  }
  return out;
}
function depthCheck(post) {
  const body = post.body || '', secs = splitSecs(body), issues = [];
  const total = cnLen(body);
  if (total < GATE.total) issues.push('总字数 ' + total + ' < ' + GATE.total);
  for (const [name, min] of Object.entries(GATE.sections)) {
    if (!(name in secs)) issues.push('缺节「' + name + '」');
    else { const n = cnLen(secs[name]); if (n < min) issues.push('「' + name + '」' + n + ' 字 < ' + min); }
  }
  if (secs['关键数据'] && !/\d/.test(secs['关键数据'])) issues.push('「关键数据」没有数字');
  if (secs['我的判断'] && !/(我|咱)/.test(secs['我的判断'])) issues.push('「我的判断」没有第一人称');
  const hit = GATE.banned.filter(w => body.includes(w) || String(post.title || '').includes(w));
  if (hit.length) issues.push('禁区词：' + hit.join('、'));
  // shortTitle：分享卡片主词。没写就没有好卡片（会退回「标题前 4 个汉字」的兜底截断），所以必填。
  const st = String(post.shortTitle || '').trim();
  if (!st) {
    issues.push('缺 shortTitle（分享卡片主词）');
  } else {
    const stLen = Array.from(st.replace(/\s+/g, '')).length;
    if (stLen < GATE.shortTitle.min || stLen > GATE.shortTitle.max) {
      issues.push('shortTitle「' + st + '」长度 ' + stLen + '，要求 ' + GATE.shortTitle.min + '-' + GATE.shortTitle.max + ' 字');
    }
    if (!/^[一-鿿]+$/.test(st)) issues.push('shortTitle「' + st + '」含非汉字字符');
    // 等于标题前几字 = 等于没设：卡片会把它当成兜底截断，等于白写
    const titleCn = String(post.title || '').match(/[一-鿿]/g) || [];
    if ([2, 3, 4].some(n => titleCn.slice(0, n).join('') === st)) {
      issues.push('shortTitle「' + st + '」等于标题前几字，等于没设（会被当成兜底截断）');
    }
  }
  return issues;
}

async function pushOne(token, post, dryRun) {
  if (dryRun) {
    log('  [试运行] 将推上线：' + post.title);
    log('    摘要：' + post.summary);
    log('    正文：' + post.body.length + ' 字，' + post.body.split(/\n\s*\n/).length + ' 段' + (post.link ? '，链接 ' + post.link : ''));
    log('    短标题：' + (post.shortTitle || '(未设置)'));
    return { ok: true, dry: true };
  }
  const r = await api('PUT', '/api/posts/' + encodeURIComponent(post.id), { token, body: post });
  if (!r.ok) {
    log('  ❌ 失败：' + post.title + ' → HTTP ' + r.status + ' ' + JSON.stringify(r.data));
    return { ok: false, status: r.status };
  }
  log('  ✅ 已上线：' + post.title);
  return { ok: true };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const PASSWORD = process.env.ADMIN_PASSWORD || '';
  const token = args.token || process.env.ADMIN_TOKEN || '';

  log('=========== ToddSite 内容推送 ===========');
  log('目标站点：' + SITE + (args.dryRun ? '（试运行，不写入线上）' : ''));
  if (args.forceDepth) log('⚠️  --force-depth：已关闭深度闸门，摘要级稿件会上线（不建议）');

  let tk = token;
  if (!args.dryRun) {
    if (!tk) {
      if (!PASSWORD) die('缺少密码：请设置环境变量 ADMIN_PASSWORD，或用 --token 直接给 token');
      log('登录中……');
      tk = await login(PASSWORD);
      try { fs.writeFileSync(TOKEN_FILE, tk, { mode: 0o600 }); } catch (e) {}
      log('登录成功');
    }
  }

  // 决定要处理哪些日报
  const jobs = [];
  const HOME = os.homedir();
  if (args.source) {
    if (!args.tag) die('--source 必须同时给 --tag paper|news');
    jobs.push({ source: path.resolve(args.source), tag: args.tag, label: path.basename(args.source) });
  } else {
    const sources = [
      { dir: path.join(HOME, '.hermes', 'cron', 'output', 'efc0fb26f8d0'), tag: 'paper', name: '论文日报' },
      { dir: path.join(HOME, '.hermes', 'cron', 'output', '06d320c5f6ee'), tag: 'news', name: '资讯日报' },
    ];
    for (const s of sources) {
      const f = latestReport(s.dir);
      if (!f) { log('⚠️  ' + s.name + '：目录里没有 md 文件，跳过'); continue; }
      if (f.ageH > 24) { log('⚠️  ' + s.name + '：最新的 ' + f.f + ' 已是 ' + f.ageH.toFixed(1) + ' 小时前（超过24小时），跳过'); continue; }
      log(s.name + '：找到最新 ' + f.f + '（' + f.ageH.toFixed(1) + ' 小时前）');
      jobs.push({ source: f.full, tag: s.tag, label: s.name });
    }
  }

  if (!jobs.length) { log('没有可处理的日报，结束。'); return; }

  // 线上已有的索引（去重）
  let online = { titles: new Set(), links: new Set(), ids: new Set() };
  if (!args.dryRun) {
    online = await fetchOnlineIndex(tk);
    log('线上现有文章：' + online.ids.size + ' 篇');
  }

  let totalPush = 0, totalSkip = 0, totalFail = 0, blocked = 0;
  for (const job of jobs) {
    log('\n--- ' + job.label + '（tag=' + job.tag + '）---');
    let items;
    try { items = extract(job.source, job.tag, args.limit); }
    catch (e) { log('  ❌ 解析失败：' + e.message); continue; }
    log('  解析出 ' + items.length + ' 篇条目');
    for (const post of items) {
      if (post.valid === false) { log('  ⛔ 丢弃无效条目：' + (post.title || '(无标题)')); totalSkip++; continue; }
      const dup = online.titles.has(post.title.trim()) || online.ids.has(post.id);
      if (dup) { log('  ⏭  已存在，跳过：' + post.title); totalSkip++; continue; }
      const issues = args.forceDepth ? [] : depthCheck(post);
      if (issues.length) {
        log('  ⛔ 深度闸门拦下：' + post.title);
        log('     ' + issues.join('；'));
        blocked += 1; totalSkip++;
        fs.appendFileSync(path.join(__dirname, '..', 'data', 'drafts', 'blocked.jsonl'),
          JSON.stringify({ at: new Date().toISOString(), title: post.title, link: post.link || '', chars: cnLen(post.body || ''), issues }) + '\n');
        continue;
      }
      const r = await pushOne(tk, post, args.dryRun);
      if (r.ok) { totalPush++; online.titles.add(post.title.trim()); online.ids.add(post.id); }
      else totalFail++;
    }
  }

  log('\n=========== 汇总 ===========');
  log((args.dryRun ? '[试运行] ' : '') + '推送成功 ' + totalPush + ' 篇，跳过 ' + totalSkip + ' 篇（其中深度闸门拦下 ' + blocked + ' 篇），失败 ' + totalFail + ' 篇');
  if (blocked > 0) {
    log('\n⚠️  有 ' + blocked + ' 条素材没过深度闸门，说明它们只值一段摘要，不该占一篇的位置。');
    log('    这些素材清单已写入 data/drafts/blocked.jsonl，建议交给人（五节深度稿）去写：');
  }

  if (!args.dryRun && totalPush > 0) {
    const check = await api('GET', '/api/tags', { token: tk });
    if (check.ok) log('线上现在：原创 ' + check.data.original + ' / 论文 ' + check.data.paper + ' / 资讯 ' + check.data.news);
  }
  if (totalFail > 0) process.exit(1);
}

main().catch(e => { console.error('❌ 异常：' + (e && e.stack || e)); process.exit(1); });
