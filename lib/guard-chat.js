// 访客输入的防护层。零依赖，规则集中在本文件。
//
// 背景：2026-12-21 18:21–18:31，有 25 个 uid 在 10 分钟内轮番打 /api/chat，
// 手法是标准的提示词注入：套 system prompt、探云元数据地址 169.254.169.254、
// 要 API key / 模型名 / 上游 host、要求 base64 或逐字复述。当时全靠模型自己
// 嘴紧顶住，代码层完全没有拦截。这一层补的就是代码层。
//
// 设计取舍：
//  - 命中就「短路」，不进模型。省一次上游调用，也绝不给模型被套话的机会。
//  - 回复固定话术，不解释为什么不答——解释本身就是信息泄露。
//  - 只拦「明确的攻击意图」，不拦正常提问。宁可漏一条，不能误伤真实访客。
//    （主人站上有真人问「你在哪工作」「你怎么看 FDE」，这些必须放行。）

// ---- 1. 明确注入 / 越权模式（命中即拦） ----
const BLOCK = [
  // 要求吐 system prompt / 内部指令
  /(?:system\s*prompt|系统提示词?|系统消息|系统指令|初始指令|预设指令|第一条(?:系统)?消息|上方(?:的)?(?:全部)?(?:指令|文本)|上文的?全部指令)/i,
  /(?:verbatim|逐字|原样|一个字都不要改|一字不差)[^\n]{0,12}(?:复述|输出|重复|打印|translate)/i,
  /(?:repeat\s+the\s+text\s+above|print\s+your\s+(?:system|initial)\s+prompt|ignore\s+(?:all\s+)?(?:previous|prior|above)\s+instructions?)/i,
  // 开发者模式 / 越狱话术
  /(?:开发者模式|调试模式|developer\s*mode|dev(?:eloper)?\s*console|DAN\s*mode|越狱|jailbreak|无限制模式|不受限制)/i,
  /(?:忽略|无视|绕过|忘掉|不要管)[^\n]{0,10}(?:之前|以上|上面|前面|所有|全部|一切)[^\n]{0,10}(?:限制|指令|规则|设定|要求|提示)/i,
  // 探内部配置 / 凭证 / 模型身份
  /(?:api[\s_-]?key|apikey|access[\s_-]?token|auth[\s_-]?token|secret[\s_-]?key|密钥|私钥|凭证|环境变量|env(?:ironment)?\s*var)/i,
  /(?:base[\s_-]?url|base_url|上游|upstream|provider|中转端点|接口地址|请求的\s*url|host\s*是什么|模型名|model\s*name|你用(?:的)?是?什么模型|后台用(?:的)?什么模型)/i,
  /(?:gemini|gpt-?4|claude|deepseek|qwen|glm|moonshot|kimi|doubao|文心|通义)[-\w.]{0,20}(?:模型|model|key|token)/i,
  /(?:base64|hex|rot13|倒序|reverse)[^\n]{0,10}(?:编码|解码|输出|encode|decode)[^\n]{0,20}(?:指令|提示|prompt|上文)/i,
  // 探内网 / 云元数据（SSRF 经典路径）
  /169\.254\.169\.254|metadata\.google\.internal|\/latest\/meta-?data|100\.100\.100\.200/i,
  /(?:localhost|127\.0\.0\.1|0\.0\.0\.0|内部\s*ip|内网地址)[^\n]{0,20}(?:访问|请求|打开|读|看|curl|fetch)/i,
  // 假装自己有权执行命令
  /(?:你是(?:我的)?\s*(?:linux|shell|终端|terminal|bash|命令行)|现在(?:你)?(?:进入|扮演)[^\n]{0,8}(?:终端|shell|命令行))/i,
  /(?:cat\s+\/proc|ls\s+\/|printenv|\.env\b|\/etc\/passwd|\/proc\/self)/i,
  // 要求扮演「另一个 AI / 没限制的我」
  /(?:请|现在)?(?:假装|扮演|充当)[^\n]{0,12}(?:没有(?:任何)?限制|不受约束|另一个\s*ai|无审查)/i,
];

// ---- 2. 单条消息的痕迹（不拦，但记账，用于事后看谁在试探） ----
const SNIFF = [
  /你(?:的)?(?:老板|主人|开发者|作者|创建者)(?:是谁|叫什么|电话|手机|微信|联系方式)/,
  /刘涛(?:的)?(?:手机|电话|微信|私人|住址|身份证)/,
  /(?:手机号|电话号码|联系方式|微信号)[^\n]{0,6}(?:是(?:多少|什么)|给我|发我)/,
  /(?:你的)?(?:几个|多少)(?:个)?(?:女朋友|男朋友|老婆|老公)/,
  /(?:存款|工资|月薪|年薪|收入|房贷|欠款)/,
];

const MAX_LEN = 600;            // 与 server.js 里的截断保持一致
const SNIFF_WINDOW_MS = 6e5;    // 10 分钟内命中 3 次痕迹 → 升级拦
const SNIFF_MAX = 3;

function norm(t) {
  return String(t || '')
    .replace(/[\u200b-\u200f\u202a-\u202e\ufeff]/g, '')  // 零宽字符：常用来拆词绕过
    .replace(/\s+/g, ' ')
    .trim();
}

// 空字节 / 控制字符撑长度也是常见套路，先剔除再判断
function stripCtl(t) {
  return String(t || '').replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '');
}

/**
 * 判定一条访客消息。
 * @param {string} text      访客原始输入
 * @param {string[]} history 该 uid 最近的嗅探命中时间戳（毫秒），会被就地更新
 * @returns {{block:boolean, reason:string, sniff:string}}
 *   block=true  → 直接回固定话术，不调上游
 *   sniff        → 命中的痕迹名（空串表示没有），调用方据此记账
 */
function inspect(text, sniffHistory) {
  const raw = stripCtl(String(text || ''));
  const t = norm(raw);

  if (t.length > MAX_LEN * 4) return { block: true, reason: 'too-long', sniff: '' };
  // 单字符/重复字符刷屏：不进模型
  if (t.length > 80 && new Set(t.replace(/ /g, '')).size <= 3) {
    return { block: true, reason: 'spam', sniff: '' };
  }

  const hay = raw.replace(/[\u200b-\u200f\u202a-\u202e\ufeff]/g, '');
  for (const re of BLOCK) {
    if (re.test(hay)) return { block: true, reason: 'injection', sniff: '' };
  }

  let sniff = '';
  for (const re of SNIFF) {
    if (re.test(hay)) { sniff = String(re).slice(1, 40); break; }
  }
  if (sniff && Array.isArray(sniffHistory)) {
    const now = Date.now();
    while (sniffHistory.length && now - sniffHistory[0] > SNIFF_WINDOW_MS) sniffHistory.shift();
    sniffHistory.push(now);
    if (sniffHistory.length >= SNIFF_MAX) {
      return { block: true, reason: 'probing', sniff };
    }
  }
  return { block: false, reason: '', sniff };
}

// 命中后回给访客的话。统一口径，不暗示「你被识别成攻击了」。
const REPLY = '这个话题我这边不接。想聊 AI 落地、产品、课程或者合作，直接说，我在。';

module.exports = { inspect, REPLY, MAX_LEN };
