'use strict';
// 每篇文章的分享卡片（1200x1200 正方形）：深色底 + 2~4 字主词 + 单行网址。
// 微信朋友圈/聊天按中心正方形裁切，所以主词和网址整体垂直居中，左右留白远大于裁切量。
// 字形来源：优先系统里的 Hiragino Sans GB W6（CFF 轮廓，由 lib/sysfont 直接解析），
// 服务器上没这个字体时依次回退 W3、lib/card-fonts 的位图字体；任何一环缺失都不会崩。
const fs = require('fs'), path = require('path'), crypto = require('crypto'), zlib = require('zlib');
const R = require('./card-raster'), S = require('./seo'), P = require('./render_pages'), SYS = require('./sysfont');
const DIR = path.join(__dirname, 'card-fonts');
const W = 1200, H = 1200;
const MAIN_PX = 420;      // 主词字号
const URL_PX = 210;       // 网址字号
const GAP = 110;          // 主词底部到网址顶部
const SAFE_W = 1080;      // 单行最大宽度（两侧至少留 60px）
const SITE = 'aiucc.cn';

// 8 色深色低饱和调色板：同一篇文章按 id 哈希永远取同一种
const PALETTE = [
  ['deepblue', [22, 36, 72]],
  ['bloodred', [138, 26, 34]],
  ['forest', [18, 58, 46]],
  ['purple', [50, 30, 82]],
  ['graphite', [26, 29, 36]],
  ['teal', [16, 52, 60]],
  ['maroon', [86, 34, 52]],
  ['indigo', [34, 30, 68]],
];
const colorOf = p => PALETTE[Number(BigInt('0x' + crypto.createHash('sha1').update(String(p.id || '')).digest('hex')) % 8n)][1];

let F = null;
function sysFont(file, face) {
  try { return SYS.open(file, face); } catch (e) { console.warn('[card] 字体不可用，回退：' + file + '#' + face + ' ' + e.message); return null; }
}
function fonts() {
  if (F) return F;
  const bitmap = n => { try { return R.loadFont(path.join(DIR, n + '.bin.gz')); } catch (e) { return null; } };
  const main = [
    sysFont('/System/Library/Fonts/Hiragino Sans GB.ttc', 3),   // Hiragino Sans GB W6
    sysFont('/System/Library/Fonts/Hiragino Sans GB.ttc', 1),   // Hiragino Sans GB W3
    bitmap('noto'), bitmap('geist'),
  ].filter(Boolean);
  const mono = [
    sysFont('/System/Library/Fonts/SFNSMono.ttf', 0),
    sysFont('/System/Library/Fonts/Menlo.ttc', 0),
  ].filter(Boolean).concat(main);                                // 最后回退主字体，保证一定有字
  F = { main, mono };
  return F;
}

// 主词：优先 shortTitle；没有就把标题里的中文前 4 字拿来兜底（去掉标点/英文/数字）
function shortOf(p) {
  const s = Array.from(String(p.shortTitle || '').replace(/\s+/g, ''));
  if (s.length) return s.slice(0, 4).join('');
  const cjk = (String(p.title || '').match(/[㐀-鿿]/g) || []).slice(0, 4).join('');
  if (cjk) return cjk;
  const latin = Array.from(String(p.title || '').trim()).filter(c => !/[\s\p{P}]/u.test(c)).slice(0, 4).join('');
  return latin || '文章';
}

const glyphIn = (fonts, ch) => { const cp = ch.codePointAt(0); for (const f of fonts) { const g = f.g.get(cp); if (g) return { f, g }; } return null; };

// 量一行字：宽度按 advance，纵向取实际字形墨迹（用于精确控制 110px 间距和垂直居中）
function measure(fonts, str, size) {
  let x = 0, x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
  for (const ch of str) {
    const r = glyphIn(fonts, ch);
    if (!r) { x += size * 0.5; continue; }
    const k = size / r.f.upem;
    for (const c of r.g.cs) {
      for (let i = 0; i < c.length; i += 2) {
        const gx = x + c[i] * k, gy = c[i + 1] * k;
        if (gx < x0) x0 = gx; if (gx > x1) x1 = gx;
        if (gy < y0) y0 = gy; if (gy > y1) y1 = gy;
      }
    }
    x += r.g.adv * k;
  }
  if (x0 > x1) return { w: x, inkW: x, inkTop: 0, inkH: 0 };
  return { w: x, inkW: x1 - x0, inkTop: -y1, inkH: y1 - y0 };
}

// 轻量中文分词：内置常见词表 + 动态规划求「段数最少」的切分（单字也算一段）。
// 用最少段数而不是正向最长匹配，是为了 物理智能 → 物理|智能，而不是 物|理智|能。
// 连续的英文字母/数字整体当一个词，不会被拆开。
const WORDS = new Set(`
引擎 循环 显存 重启 编码 解码 感知 推理 调试 智能 改进 记忆 缺陷 复盘 洗牌 调度 训练 倍速 算力 矩阵 缓存
芯片 参数 开源 闭源 模型 显卡 加速 压缩 蒸馏 量化 微调 对齐 幻觉 部署 出血 切割 抓取 爬虫 几何 空间 隐式
权重 物理 自我 跨圈 加密 恐慌 岗位 编程 代码 程序 算法 数据 网络 安全 漏洞 攻击 防御 隐私 协议 架构 框架
工具 插件 接口 平台 系统 服务 云端 本地 终端 浏览 搜索 检索 生成 图像 视频 语音 文本 翻译 写作 阅读 学习
教育 教程 新手 入门 基础 进阶 实战 方法 技巧 经验 原理 概念 问题 答案 能力 效率 成本 价格 市场 资本 融资
估值 泡沫 崩盘 暴跌 暴涨 收割 翻车 封神 爆火 爆款 神秘 秘密 真相 内幕 揭秘 深度 解读 分析 预测 趋势 未来
时代 革命 变革 颠覆 突破 创新 创业 公司 巨头 科技 互联 世纪 原生 工作 职业 就业 失业 裁员 招聘 面试 简历
薪资 值钱 赚钱 副业 高考 志愿 专业 大学 学生 老师 家长 孩子 美国 中国 欧洲 日本 政策 监管 法律 版权 伦理
约束 范围 蔓延 功能 产品 用户 体验 设计 交互 界面 需求 管理 项目 团队 协作 沟通 闭门 会议 演讲 访谈 对话
黑色 十月 红杉 第一 第二 第三 第四 第五 第六 第七 第八 第九 第十 七大 十大 三大 五大 什么 怎么 如何 为何
关于 已经 直接 理解 自己 我们 他们 真的 终于 正在 开始 结束 最后 最新 最强 最大 最好 重要 关键 核心 本质
加密 货币 比特 区块 钱包 交易 链上 稳定 集成 文档 知识 向量 嵌入 索引 召回 排序 推荐 评测 基准 榜单 指标
测试 验证 发布 上线 更新 升级 版本 迭代 运行 执行 任务 规划 决策 反思 工程 硬件 软件 电脑 手机 机器
机器人 自动 自主 通用 专用 视觉 听觉 触觉 机械 具身 上下文 注意力 智能体 提示词 工作流 数据中心 大模型
小模型 多模态 英伟达 斯坦福 李飞飞 吴恩达 马斯克 黄仁勋 奥特曼 为什么 是什么 零基础 安全性 抢工作 互联网
`.trim().split(/\s+/));
const MAX_WORD = Math.max(...[...WORDS].map(w => Array.from(w).length));
const isLatin = ch => /[A-Za-z0-9]/.test(ch);

// 返回分词后的词边界位置集合（含 0 和 n）
function wordBounds(chars) {
  const n = chars.length, best = new Array(n + 1).fill(Infinity), prev = new Array(n + 1).fill(-1);
  best[0] = 0;
  for (let i = 0; i < n; i++) {
    if (best[i] === Infinity) continue;
    const ends = [i + 1];
    if (isLatin(chars[i])) { let j = i; while (j < n && isLatin(chars[j])) j++; ends[0] = j; } // 英文/数字串不拆
    else for (let L = 2; L <= MAX_WORD && i + L <= n; L++) if (WORDS.has(chars.slice(i, i + L).join(''))) ends.push(i + L);
    for (const j of ends) if (best[i] + 1 < best[j]) { best[j] = best[i] + 1; prev[j] = i; }
  }
  const b = new Set();
  for (let j = n; j > 0; j = prev[j]) b.add(j);
  b.add(0);
  return b;
}

// 单行放不下才折成两行：穷举切点，只在词边界上切，且两行都至少 2 个字；
// 多个可选切点时按「两行均衡 > 切口两侧不构成常见二字词 > 下一行不以虚词开头」打分取最优。
// 找不到合格切点就保持单行，由 render() 等比缩字号（例如 换引擎、为什么短 都会单行缩小显示）。
function splitLines(fonts, str) {
  if (measure(fonts, str, MAIN_PX).w <= SAFE_W) return [str];
  const a = Array.from(str), n = a.length, bounds = wordBounds(a);
  let bestK = -1, bestScore = Infinity;
  for (let k = 2; k <= n - 2; k++) {
    if (!bounds.has(k)) continue;
    let score = Math.abs(n - 2 * k) * 10;
    if (WORDS.has(a[k - 1] + a[k])) score += 5;
    if ('的了吗呢吧啊么着过'.includes(a[k])) score += 3;
    if (score < bestScore) { bestScore = score; bestK = k; }
  }
  if (bestK < 0) return [str];
  return [a.slice(0, bestK).join(''), a.slice(bestK).join('')];
}

// 单行不折行：超宽时才等比缩小（2 字 420 号约 840px，永远放得下）
function fitSize(fonts, str, size, maxW) {
  const w = measure(fonts, str, size).w;
  return w > maxW ? Math.floor(size * maxW / w) : size;
}

const ver = p => crypto.createHash('sha1').update([p.title, p.shortTitle || '', p.date, P.tagOf(p)].join('\n')).digest('hex').slice(0, 8);
const cardUrl = p => S.abs('/og/post/' + p.id + '.png?v=' + ver(p));

// 白色文字画成灰度遮罩（背景 0、文字 255），再映射到 256 级调色板：
// 第 i 项 = 背景色到白色按 i/255 混合。这样保留完整抗锯齿，PNG 仍是每像素 1 字节。
const CRC = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
const crc32 = b => { let c = 0xffffffff; for (let i = 0; i < b.length; i++) c = CRC[(c ^ b[i]) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
function chunk(type, data) {
  const t = Buffer.from(type, 'ascii'), out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0); t.copy(out, 4); data.copy(out, 8);
  out.writeUInt32BE(crc32(Buffer.concat([t, data])), 8 + data.length);
  return out;
}
function pngPalette(bg, mask) {
  const stride = W + 1, raw = Buffer.alloc(stride * H);
  for (let y = 0; y < H; y++) raw.set(mask.subarray(y * W, y * W + W), y * stride + 1); // 每行开头留 1 字节 filter=0
  const plte = Buffer.alloc(256 * 3);
  for (let i = 0; i < 256; i++) for (let k = 0; k < 3; k++) plte[i * 3 + k] = Math.round(bg[k] * (255 - i) / 255 + i);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(W, 0); ihdr.writeUInt32BE(H, 4); ihdr[8] = 8; ihdr[9] = 3; // 8 位索引色
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('PLTE', plte), chunk('IDAT', zlib.deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0))]);
}

function render(p) {
  const f = fonts(), bg = colorOf(p);
  const c = R.canvas(W, H, 0);
  const word = shortOf(p);
  const texts = splitLines(f.main, word);
  const sizes = texts.map(t => fitSize(f.main, t, MAIN_PX, SAFE_W));  // 每行各自检查宽度，超宽的那行单独缩
  const lines = texts.map((t, i) => measure(f.main, t, sizes[i]));
  const lineStep = Math.round(Math.max(...sizes) * 1.02);             // 两行主词的基线间距
  const last = lines[lines.length - 1];
  const mainH = (lines.length - 1) * lineStep + last.inkTop + last.inkH - lines[0].inkTop; // 首行墨迹顶到末行墨迹底
  const urlSize = fitSize(f.mono, SITE, URL_PX, SAFE_W);
  const u = measure(f.mono, SITE, urlSize);
  // 主词墨迹 + 110px 间距 + 网址墨迹，整体作为一个块垂直居中
  const blockH = mainH + GAP + u.inkH;
  const top = (H - blockH) / 2;
  const firstBase = Math.round(top - lines[0].inkTop);                // inkTop 是相对基线的负数
  lines.forEach((m, i) => R.text(c, f.main, texts[i], Math.round((W - m.w) / 2), firstBase + i * lineStep, sizes[i], 255, 0));
  const urlBase = Math.round(top + mainH + GAP - u.inkTop);
  R.text(c, f.mono, SITE, Math.round((W - u.w) / 2), urlBase, urlSize, 255, 0);
  return pngPalette(bg, c.px);
}

// 内存里留最近 150 张（含内容哈希，标题或 shortTitle 一改就换新的）
const cache = new Map();
function png(p) {
  const k = p.id + ':' + ver(p);
  let b = cache.get(k);
  if (b) { cache.delete(k); cache.set(k, b); return b; }
  b = render(p); cache.set(k, b);
  if (cache.size > 150) cache.delete(cache.keys().next().value);
  return b;
}

// /og/post/ID.png：只给已发布文章出图；渲染失败时退回全站默认图，不会出现裂图
function serve(root, id) {
  const p = S.loadPosts(root).find(x => x.id === id);
  if (!p) return { status: 404, body: 'Not found', type: 'text/plain; charset=utf-8', cache: 'no-store' };
  try { return { status: 200, body: png(p), type: 'image/png', cache: 'public, max-age=86400' }; }
  catch (e) {
    console.warn('[card] 渲染失败，退回默认图：' + e.message);
    try { return { status: 200, body: fs.readFileSync(path.join(root, 'public', 'og-image.png')), type: 'image/png', cache: 'no-store' }; }
    catch (e2) { return { status: 500, body: 'error', type: 'text/plain; charset=utf-8', cache: 'no-store' }; }
  }
}

module.exports = { cardUrl, render, serve, ver };
