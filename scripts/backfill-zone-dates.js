'use strict';
// 给专区条目补齐缺失的时间字段（只补缺失、绝不重算已有值）。
//
//   added        YYYY-MM-DD  收录进专区的日期
//   added_src    说明 added 的依据
//   published    YYYY-MM-DD | null  原文发布时间
//   published_src 说明 published 的依据，拿不到就「原文未标注」
//
// ⚠️ published 只能人工打开原文链接核实后填写。
//    禁止从 src_name / snippet 等抓取文本里用正则刮日期：
//      · src_name 末尾那个日期是当初采集程序写入的「采集当天」，不是原文发布日，
//        与我们核实过的真实发布日最多差四个月；
//      · snippet 开头的「5 天之前」「2026年11月6日」同样是采集时的搜索结果文案，
//        相对时间连年份都没有，还原不成原文日期。
//    历史上这个脚本就是靠刮这两个字段重算 published，一跑就把已核实好的日期
//    全部覆盖成错误值，所以现在改成：字段已存在（合法的 YYYY-MM-DD 或 null）
//    一律原样保留，只有当字段完全不存在时才补 null + 如实的 published_src。
//    added 同理：已存在就不动，只在缺失时按 git 首次提交日（拿不到用统一建档日）补。
//
// 脚本可重复执行：案例文字一律不动，只补缺失的 4 个字段。
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const FILED = '2026-12-06'; // 统一建档日：拿不到任何 git 依据时的 added
const FILED_SRC = '本次统一建档';

// 文件首次被提交到仓库的日期；仓库还没提交过（或文件没被跟踪）就返回 null
function firstCommit(file) {
  try {
    const out = execFileSync('git', ['log', '--format=%ad', '--date=short', '--', file], { cwd: ROOT, encoding: 'utf-8' }).trim();
    const days = out.split('\n').map(s => s.trim()).filter(Boolean).sort();
    return days.length ? days[0] : null;
  } catch (e) { return null; }
}

const isDay = s => /^\d{4}-\d{2}-\d{2}$/.test(String(s || '')) && !isNaN(new Date(s + 'T00:00:00Z'));

// added：只补缺失。有 git 依据用首次提交日，否则用统一建档日
function addedFor(first) {
  if (first) return { added: first, added_src: 'git 首次提交 ' + first };
  return { added: FILED, added_src: FILED_SRC };
}

// 统一的补字段逻辑：返回本条的统计标签
function fillDates(x, first, stat) {
  stat.total++;
  const hasPublished = Object.prototype.hasOwnProperty.call(x, 'published');
  if (!hasPublished) {
    x.published = null;
    x.published_src = '原文未标注';
    stat.filledPublished++;
  } else if (x.published == null) {
    stat.alreadyNull++;
  } else if (isDay(x.published)) {
    stat.kept++;
  } else {
    // 已存在但不是合法日期：不擅自改写人工数据，只报出来让人去看
    stat.invalidPublished++;
  }
  if (hasPublished && !Object.prototype.hasOwnProperty.call(x, 'published_src')) {
    x.published_src = x.published ? '人工核实' : '原文未标注';
    stat.filledPublishedSrc++;
  }
  if (!Object.prototype.hasOwnProperty.call(x, 'added')) {
    const a = addedFor(first);
    x.added = a.added;
    x.added_src = a.added_src;
    stat.filledAdded++;
  } else if (!Object.prototype.hasOwnProperty.call(x, 'added_src')) {
    x.added_src = x.added ? '人工核实' : '未标注';
    stat.filledAddedSrc++;
  }
}

function fde() {
  const file = 'data/fde.json';
  const p = path.join(ROOT, file);
  const d = JSON.parse(fs.readFileSync(p, 'utf-8'));
  const first = firstCommit(file);
  const stat = { total: 0, kept: 0, alreadyNull: 0, filledPublished: 0, filledPublishedSrc: 0, filledAdded: 0, filledAddedSrc: 0, invalidPublished: 0 };
  ['domestic', 'overseas', 'method'].forEach(k => {
    (Array.isArray(d[k]) ? d[k] : []).forEach(x => fillDates(x, first, stat));
  });
  fs.writeFileSync(p, JSON.stringify(d, null, 2) + '\n');
  return stat;
}

// 算力 news：同样只补缺失。published 一律不再从 snippet 推。
function compute() {
  const file = 'public/daily/compute.json';
  const p = path.join(ROOT, file);
  const d = JSON.parse(fs.readFileSync(p, 'utf-8'));
  const first = firstCommit(file);
  const stat = { total: 0, kept: 0, alreadyNull: 0, filledPublished: 0, filledPublishedSrc: 0, filledAdded: 0, filledAddedSrc: 0, invalidPublished: 0 };
  (Array.isArray(d.news) ? d.news : []).forEach(n => fillDates(n, first, stat));
  fs.writeFileSync(p, JSON.stringify(d, null, 2) + '\n');
  return stat;
}

const a = fde(), b = compute();
console.log('fde:     ' + JSON.stringify(a));
console.log('compute: ' + JSON.stringify(b));
