'use strict';
// 自进化的只读层：读判据、读变更记录、按统计给文章打分。
// 边界：本模块只在文件缺失时创建默认 policy.json / 空的 changelog.jsonl，
// 绝不在运行中改写已有判据，也不碰文章、课程或首页。evolve 阶段只有占位说明。
// humanJudgment 属于「人的判据层」：系统只读不改，任何自动流程不得写入或修改该字段。
const fs = require('fs'), path = require('path');

const DEFAULT_POLICY = {
  version: 1,
  updatedAt: '2026-12-03T00:00:00.000Z',
  // 四项权重之和归一到 1。policy.json 被手改成别的比例也按相对权重算，不会让总分超过 100
  weights: { finishRate: 0.45, stayRatio: 0.25, outlink: 0.15, source: 0.15 },
  // 外部来源采信度 0-1。直访和搜索引擎按中性 0.5 计，不在这里配
  sourceTrust: {
    'google.com': 0.9,
    'bing.com': 0.85,
    'baidu.com': 0.8,
    'github.com': 0.9,
    'news.ycombinator.com': 0.95,
    'zhihu.com': 0.7,
    'weixin.qq.com': 0.7,
    'x.com': 0.6,
    'twitter.com': 0.6,
    'facebook.com': 0.3,
    'unknown': 0.5
  },
  titleStyles: ['问题式', '结论先行', '数字或时间锚点', '第一人称经验'],
  notes: '初始判据：先观察和打分，evolve 关闭。任何权重调整都由人写入；本系统不会自动改判据、正文或首页。',
  // 人的判据层，只由人写；缺失时返回 null，保证结构一致
  humanJudgment: null
};

const GUARDRAILS = [
  '不能自动修改判据与权重：data/evolution/policy.json 只能由人编辑。',
  '不能自动发布、删除、改写文章或课程正文。',
  '不能自动改首页、导航、联系方式，以及任何对外可见的承诺。'
];

const STAGES = {
  observe: { enabled: true, title: '观察', desc: '采集 PV、停留、阅读深度、外链和离开位置，只写入 data/stats。' },
  score: { enabled: true, title: '打分', desc: '按判据给文章打分；样本不足时明确返回 insufficient，不硬凑分数。' },
  evolve: { enabled: false, title: '进化（未启用）', desc: '预留阶段：本期不实现任何自动修改，后续也只允许在人工审核后调整。' }
};

const SEARCH_HOST = /(^|\.)(google|bing|baidu|duckduckgo|sogou|yandex|yahoo|naver|ecosia|qwant|brave|startpage|so)\.[a-z.]+$/i;
const DEFAULT_EST_READ_MS = 3 * 60e3; // 拿不到正文长度时的保守估计
const CHARS_PER_MIN = 350; // 中文技术文按每分钟 350 字估，偏慢但不是拍脑袋
const MIN_EST_READ_MS = 20e3;
const OUTLINK_FULL_RATE = 0.2; // 外链点击率达到 20% 记满分：再高多半是页面上挂了下载/参考链接

const clamp = (n, lo, hi) => (n < lo ? lo : n > hi ? hi : n);
const round1 = n => Math.round(n * 10) / 10;
const bareHost = h => String(h || '').toLowerCase().replace(/^www\./, '');
const isSearchHost = h => SEARCH_HOST.test(bareHost(h));

function dirOf(root) { return path.join(root, 'data', 'evolution'); }

// 文件缺失时补默认值，保证第一次部署、第一次访问也能读到东西。
// 已存在的文件一个字节都不动——自动改判据是这一层明确不允许的事。
function ensureFiles(root) {
  const dir = dirOf(root);
  try { fs.mkdirSync(dir, { recursive: true }); } catch (e) {}
  const pf = path.join(dir, 'policy.json'), cf = path.join(dir, 'changelog.jsonl');
  try { if (!fs.existsSync(pf)) fs.writeFileSync(pf, JSON.stringify(DEFAULT_POLICY, null, 2) + '\n'); } catch (e) {}
  try { if (!fs.existsSync(cf)) fs.writeFileSync(cf, ''); } catch (e) {}
}

function loadPolicy(root) {
  ensureFiles(root);
  let p = null;
  try { p = JSON.parse(fs.readFileSync(path.join(dirOf(root), 'policy.json'), 'utf-8')); } catch (e) {}
  if (!p || typeof p !== 'object' || Array.isArray(p)) p = {};
  // 保留人写的所有字段：不做白名单裁剪，人的判据以后还会扩展，裁一次丢一次
  const out = Object.assign({}, DEFAULT_POLICY, p);
  out.version = p.version != null ? p.version : DEFAULT_POLICY.version;
  out.updatedAt = p.updatedAt || DEFAULT_POLICY.updatedAt;
  out.weights = Object.assign({}, DEFAULT_POLICY.weights, p.weights && typeof p.weights === 'object' && !Array.isArray(p.weights) ? p.weights : {});
  out.sourceTrust = Object.assign({}, DEFAULT_POLICY.sourceTrust, p.sourceTrust && typeof p.sourceTrust === 'object' && !Array.isArray(p.sourceTrust) ? p.sourceTrust : {});
  out.titleStyles = Array.isArray(p.titleStyles) ? p.titleStyles.slice(0, 50) : DEFAULT_POLICY.titleStyles.slice();
  out.notes = String(p.notes == null ? DEFAULT_POLICY.notes : p.notes).slice(0, 2000);
  // 人的判据层：原样透出，非法就 null，系统只读不改
  out.humanJudgment = p.humanJudgment && typeof p.humanJudgment === 'object' && !Array.isArray(p.humanJudgment) ? p.humanJudgment : null;
  return out;
}

// 只读：取人的判据层（humanJudgment），没有就 null
function loadJudgment(root) {
  return loadPolicy(root).humanJudgment;
}

// 最近 limit 条变更，新的在前；文件坏了就跳过坏行，不因此让接口 500
function loadChanges(root, limit) {
  ensureFiles(root);
  limit = Math.max(1, Math.min(100, parseInt(limit, 10) || 10));
  let txt = '';
  try { txt = fs.readFileSync(path.join(dirOf(root), 'changelog.jsonl'), 'utf-8'); } catch (e) {}
  const rows = [];
  for (const line of txt.split('\n')) {
    if (!line.trim()) continue;
    try { const x = JSON.parse(line); if (x && typeof x === 'object') rows.push(x); } catch (e) {}
  }
  return rows.slice(-limit).reverse();
}

// 权重归一化：即使 policy.json 里写成 45/25/15/15 这种百分数，也能按比例工作
function weightsOf(policy) {
  const w = Object.assign({}, DEFAULT_POLICY.weights, policy && policy.weights);
  const keys = ['finishRate', 'stayRatio', 'outlink', 'source'], out = {};
  let sum = 0;
  for (const k of keys) { const n = Number(w[k]); out[k] = Number.isFinite(n) && n >= 0 ? n : DEFAULT_POLICY.weights[k]; sum += out[k]; }
  if (!(sum > 0)) return Object.assign({}, DEFAULT_POLICY.weights);
  for (const k of keys) out[k] = out[k] / sum;
  return out;
}

// 来源质量：直访、搜索引擎 = 中性 0.5；站内跳转不计入分母；其余按 policy.sourceTrust 取采信度
function sourceQuality(refs, sourceTrust) {
  const trust = sourceTrust || {};
  let counted = 0, sum = 0, direct = 0, search = 0, internal = 0, external = 0;
  for (const x of refs || []) {
    const r = String(x && x.r != null ? x.r : '');
    const n = Number(x && x.n) || 0;
    if (!(n > 0)) continue;
    if (r === '=') { internal += n; continue; }
    if (!r) { direct += n; counted += n; sum += 0.5 * n; continue; }
    if (isSearchHost(r)) { search += n; counted += n; sum += 0.5 * n; continue; }
    external += n;
    const raw = trust[r] != null ? trust[r] : trust[bareHost(r)];
    const q = raw == null ? 0.5 : clamp(Number(raw) || 0, 0, 1);
    counted += n; sum += q * n;
  }
  return {
    score: counted ? round1(sum / counted * 100) : 50,
    counted, direct, search, internal, external
  };
}

// 文章打分。summary 是 STATS.summary(N) 的返回；opts.estReadMs / opts.postChars
// 是每篇正文的预估阅读时长 / 字数，由调用方从文章数据里给出（拿不到就用 3 分钟兜底）。
// 样本不足（read 会话 < 10 或 pv < 10）时 score=null 且 insufficient=true，绝不硬凑。
function scorePosts(summary, opts) {
  opts = opts || {};
  const policy = opts.policy || DEFAULT_POLICY;
  const weights = weightsOf(policy);
  // policy 可能只传了 weights：来源采信度仍要带默认值，否则已知域名会被当成未知的 0.5
  const sourceTrust = Object.assign({}, DEFAULT_POLICY.sourceTrust, policy.sourceTrust || {});
  const minRead = opts.minReadSessions || 10;
  const minPv = opts.minPv || 10;
  const estReadMs = opts.estReadMs || {};
  const postChars = opts.postChars || {};
  const reading = new Map(((summary && summary.reading && summary.reading.pages) || []).map(x => [x.p, x]));
  const pages = new Map(((summary && summary.pages) || []).map(x => [x.p, x]));

  const paths = new Set();
  for (const p of pages.keys()) if (String(p).indexOf('/post/') === 0) paths.add(p);
  for (const p of reading.keys()) if (String(p).indexOf('/post/') === 0) paths.add(p);

  const out = [];
  for (const p of paths) {
    const r = reading.get(p) || {}, page = pages.get(p) || {};
    // summary().pages 里的次数字段叫 n；reading.pages 里额外有 pv。两处都认，避免接口改字段时打分悄悄变 0。
    const pv = Number(page.pv != null ? page.pv : page.n != null ? page.n : r.pv) || 0;
    const sessions = Number(r.sessions) || 0;
    const chars = Number(postChars[p]) || 0;
    const est = Number(estReadMs[p]) || (chars > 0 ? Math.max(MIN_EST_READ_MS, Math.round(chars / CHARS_PER_MIN * 60e3)) : DEFAULT_EST_READ_MS);
    const stayN = Number(r.stayN) || 0;
    const stayAvg = Number(r.stayAvg) || 0;
    const stayRatio = est > 0 ? stayAvg / est : 0;
    const outClicks = Number(r.out) || 0;
    const outRate = pv > 0 ? outClicks / pv : 0;
    const finishRate = Number(r.finishRate) || 0;
    const src = sourceQuality(r.refs, sourceTrust);

    // 四个维度都归一到 0-100，最后按归一化权重加权
    const parts = {
      finishRate: round1(clamp(finishRate, 0, 1) * 100),
      stayRatio: round1(clamp(stayRatio, 0, 1) * 100),
      outlink: round1(clamp(outRate / OUTLINK_FULL_RATE, 0, 1) * 100),
      source: src.score
    };
    const score = round1(parts.finishRate * weights.finishRate + parts.stayRatio * weights.stayRatio +
      parts.outlink * weights.outlink + parts.source * weights.source);

    const short = [];
    if (sessions < minRead) short.push('read 会话 ' + sessions + ' < ' + minRead);
    if (pv < minPv) short.push('pv ' + pv + ' < ' + minPv);
    const insufficient = short.length > 0;

    out.push({
      p,
      score: insufficient ? null : clamp(score, 0, 100),
      insufficient,
      reason: insufficient ? '样本不足：' + short.join('；') : '',
      signals: {
        pv, uv: Number(page.uv) || 0,
        readSessions: sessions, readUv: Number(r.readUv) || 0,
        d25: Number(r.d25) || 0, d50: Number(r.d50) || 0, d75: Number(r.d75) || 0, d100: Number(r.d100) || 0,
        finishRate,
        stayN, stayAvgMs: stayAvg, estReadMs: est, stayRatio: Math.round(stayRatio * 1000) / 1000,
        outClicks, outRate: Math.round(outRate * 1000) / 1000,
        sourceScore: src.score,
        sourceCounts: { direct: src.direct, search: src.search, internal: src.internal, external: src.external },
        chars: chars || null,
        weights,
        parts
      }
    });
  }

  // 能打分的按分数从高到低；样本不足的沉底，但保留在原数组里，方便看出缺什么
  out.sort((a, b) => (a.insufficient ? 1 : 0) - (b.insufficient ? 1 : 0) ||
    (b.score || 0) - (a.score || 0) || a.p.localeCompare(b.p));
  return out;
}

module.exports = {
  DEFAULT_POLICY, GUARDRAILS, STAGES,
  ensureFiles, loadPolicy, loadJudgment, loadChanges, weightsOf, sourceQuality, scorePosts
};
