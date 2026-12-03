// scripts/compute_products.py 价格解析 + lib/render_daily.js Token 工厂直出测试
// 1) 定价页片段里的 «$输入 [$缓存 (cached)] $输出» 能取出数字；
// 2) 解析不到价格时返回 null，不猜；
// 3) compute.json 没有 token_factory 时，compute() 不报错、返回空区块。
'use strict';
const assert = require('assert'), fs = require('fs'), os = require('os'), path = require('path');
const { execFileSync } = require('child_process');
const R = require(path.join(__dirname, '..', 'lib', 'render_daily'));
const SCRIPTS = path.join(__dirname, '..', 'scripts');

function py(code) {
  const pre = `import sys, json; sys.path.insert(0, ${JSON.stringify(SCRIPTS)}); import compute_products as C; `;
  return execFileSync('python3', ['-I', '-c', pre + code], { encoding: 'utf8' }).trim();
}

// ---- 价格解析 ----
let p = JSON.parse(py(`print(json.dumps(C.parse_row_prices("<tr><td>Llama 3.3 70B</td><td>$1.40</td><td>$0.40 (cached)</td><td>$4.40</td></tr>")))`));
assert.deepStrictEqual(p, { in_usd: 1.4, cached_usd: 0.4, out_usd: 4.4 }, '应取出输入 / 缓存 / 输出三个价');

p = JSON.parse(py(`print(json.dumps(C.parse_row_prices("<td>Qwen3.8 Flash</td><td>$0.15</td><td>$0.47</td>")))`));
assert.deepStrictEqual(p, { in_usd: 0.15, cached_usd: null, out_usd: 0.47 }, '只有两个价时按输入 / 输出');

assert.strictEqual(py(`print(C.parse_row_prices("<td>暂无报价</td>"))`), 'None', '解析不到必须返回 None/null');

// 整页解析：表头词不能混进模型名，非主流模型要过滤掉
const rows = JSON.parse(py(`
print(json.dumps(C.parse_page_rows(
  "Price per 1M tokens Batch API price Model Input output GLM-5.3 $1.40 $0.26 (cached) $4.40 "
  "Muse Spark Open 816B A42B $1.25 $0.15 (cached) $4.25 Qwen3.8 Flash $0.15 $0.47", 8)))`));
assert.deepStrictEqual(rows.map(r => r.name), ['GLM-5.3', 'Qwen3.8 Flash']);

// ---- 直出：没有 token_factory 字段 ----
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'compute-tf-'));
fs.mkdirSync(path.join(root, 'public', 'daily'), { recursive: true });
fs.writeFileSync(path.join(root, 'public', 'daily', 'compute.json'),
  JSON.stringify({ updated: '2026-01-01 00:00', gpu: [], models_grouped: {}, news: [], sources: [] }));
let fills;
assert.doesNotThrow(() => { fills = R.compute(root); }, 'token_factory 缺失时不许抛错');
assert.strictEqual(fills['<p class="note" id="tfNote" style="margin-bottom:20px"></p>'],
  '<p class="note" id="tfNote" style="margin-bottom:20px"></p>', '注脚占位应原样返回');
assert.strictEqual(fills['<div class="tf" id="tf"></div>'], '<div class="tf" id="tf"></div>', '卡片区应为空区块');

// ---- 直出：有 token_factory，HTML 必须转义 ----
const d = JSON.parse(fs.readFileSync(path.join(root, 'public', 'daily', 'compute.json'), 'utf-8'));
d.token_factory = {
  updated: '2026-01-02 03:04',
  platforms: [
    { name: 'Groq <script>', kind: '推理云', pitch: '低延迟', price: { in_usd: 1.4, out_usd: 4.4 }, src: 'auto', url: 'https://groq.com/' },
    { name: 'Baseten', kind: '模型部署', pitch: '生产环境部署', price: null, src: 'manual', url: 'https://www.baseten.co/' }
  ],
  engines: [{ name: 'vLLM', repo: 'vllm-project/vllm', version: 'v0.34.0', date: '2026-11-16', pitch: '高吞吐', url: 'https://github.com/vllm-project/vllm' }]
};
fs.writeFileSync(path.join(root, 'public', 'daily', 'compute.json'), JSON.stringify(d));
fills = R.compute(root);
const tfHtml = fills['<div class="tf" id="tf"></div>'];
assert(tfHtml.includes('Groq &lt;script&gt;'), '名称必须转义');
assert(!tfHtml.includes('<script>'), '不许直出未转义的标签');
assert(tfHtml.includes('$1.40 / $4.40 每百万 token'), '有价应显示两个价格');
assert(tfHtml.includes('按需询价'), '无价应显示按需询价');
assert(tfHtml.includes('v0.34.0') && tfHtml.includes('2026-11-16'), '引擎版本与日期应直出');
assert(fills['<p class="note" id="tfNote" style="margin-bottom:20px"></p>'].includes('2026-01-02 03:04'), '注脚带更新时间');

fs.rmSync(root, { recursive: true, force: true });
console.log('compute_products.test.js 全部通过');
