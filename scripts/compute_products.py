#!/usr/bin/env python3
# -*- coding: utf-8 -*-
# Token 工厂采集：DeepInfra 报价 + Together/Fireworks 定价页 + 常用平台清单 + 推理引擎 Release
# 只写 compute.json 的 token_factory / updated / updated_iso，其余字段原样保留
# 价格一律美元 / 每百万 token；抓不到就写 null，绝不估算
# 用法: python3 scripts/compute_products.py [--write]   不带 --write 只打印
import sys, os, json, re, time, html, urllib.request
from datetime import datetime, timezone, timedelta

CST = timezone(timedelta(hours=8))
UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36'
JSON_PATH = os.path.normpath(os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'public', 'daily', 'compute.json'))

DEEPINFRA_API = 'https://api.deepinfra.com/v1/openai/models'
PAGES = {
    'Together': 'https://www.together.ai/pricing',
    'Fireworks': 'https://fireworks.ai/pricing',
}
ENGINE_REPOS = [
    ('vLLM', 'vllm-project/vllm', 'PagedAttention 起家的开源推理引擎，吞吐优先'),
    ('SGLang', 'sgl-project/sglang', '面向结构化生成与高并发的前端与运行时'),
    ('TensorRT-LLM', 'NVIDIA/TensorRT-LLM', 'NVIDIA 官方推理栈，围绕 TensorRT 内核优化'),
    ('llm-d', 'llm-d/llm-d', 'Kubernetes 原生的分布式推理编排'),
]
# 只收录产品信息、不抓价格：价格为 null，前端显示「按需询价」
STATIC_PLATFORMS = [
    {'name': 'Groq', 'kind': '推理云', 'pitch': '自研 LPU 芯片，主打低延迟与高吞吐的推理服务',
     'url': 'https://groq.com/'},
    {'name': 'Cerebras', 'kind': '推理云', 'pitch': '晶圆级引擎 WSE，面向超高速 token 生成',
     'url': 'https://www.cerebras.ai/'},
    {'name': '硅基流动 SiliconFlow', 'kind': '国产 MaaS', 'pitch': '国内模型聚合平台，开源模型与国产算力并重',
     'url': 'https://siliconflow.cn/'},
    {'name': '无问芯穹', 'kind': '国产算力', 'pitch': '异构算力与模型服务，面向国产芯片集群',
     'url': 'https://www.infini-ai.com/'},
    {'name': '火山方舟', 'kind': '云厂商 MaaS', 'pitch': '字节跳动云上的模型服务平台，接入多家中外模型',
     'url': 'https://www.volcengine.com/product/ark'},
    {'name': 'Baseten', 'kind': '模型部署', 'pitch': '面向生产环境的模型部署与推理基础设施',
     'url': 'https://www.baseten.co/'},
]
# DeepInfra 按系列挑主流模型，配额合计 12 个
PRIORITY = [('llama', 2), ('qwen', 4), ('deepseek', 3), ('mistral', 1), ('gemma', 2)]
SKIP_WORDS = ('embed', 'rerank', 'guard')
# 定价页只取主流模型
MAINSTREAM = re.compile(r'llama|qwen|deepseek|mistral|gemma|mixtral|glm|kimi|minimax|gpt-oss|nemotron|mixtral', re.I)
# 「$输入 [$缓存 (cached)] $输出」——有的行只有输入/输出两个价
# 注意：Fireworks 定价页会在标准价后面再跟一段 Priority 价「$a / $b / $c」，
# 旧正则会把它当成「缓存/输出」两列，导致输入列被污染、输出列错位。这里的规则：
#   输入、缓存、输出必须是三个**空格分隔**的独立 $ 值；
#   中间那段 Slash 形式（含 / ）不参与匹配，由调用方整体剔除。
PAIR = re.compile(r'\$\s*([0-9]+(?:\.[0-9]+)?)\s+(?:\$\s*([0-9]+(?:\.[0-9]+)?)\s*\(cached\)\s+)?\$\s*([0-9]+(?:\.[0-9]+)?)(?!\s*/\s*\$)', re.I)
# 三连价（Fireworks 表头为「cached / input / output」）：$a $b $c，其后若紧跟 / $d / $e 是 Priority 组，不算进本行
TRIPLE = re.compile(r'\$\s*([0-9]+(?:\.[0-9]+)?)\s+\$\s*([0-9]+(?:\.[0-9]+)?)\s+\$\s*([0-9]+(?:\.[0-9]+)?)(?!\s*/\s*\$)', re.I)
# Priority 价通用形态：$3.75 / $0.375 / $18.75
SLASH_TRIO = re.compile(r'\$\s*[0-9]+(?:\.[0-9]+)?\s*/\s*\$\s*[0-9]+(?:\.[0-9]+)?\s*/\s*\$\s*[0-9]+(?:\.[0-9]+)?')
HEADER_WORDS = {'model', 'input', 'output', 'price', 'per', '1m', 'tokens', 'batch', 'api'}


def get(url, timeout=25, tries=2):
    last = None
    for _ in range(tries):
        try:
            req = urllib.request.Request(url, headers={'User-Agent': UA, 'Accept': '*/*'})
            with urllib.request.urlopen(req, timeout=timeout) as r:
                return r.read()
        except Exception as e:
            last = e
            time.sleep(1.5)
    raise last


def clean(s):
    s = html.unescape(re.sub(r'<[^>]+>', ' ', s or ''))
    return ' '.join(s.split())


def plain_text(raw):
    """去掉 script/style 块，再去标签转纯文本。"""
    s = raw.decode('utf-8', 'ignore') if isinstance(raw, bytes) else str(raw or '')
    s = re.sub(r'<script\b[^>]*>.*?</script>', ' ', s, flags=re.S | re.I)
    s = re.sub(r'<style\b[^>]*>.*?</style>', ' ', s, flags=re.S | re.I)
    return clean(s)


def parse_row_prices(fragment):
    """一段 HTML / 纯文本 -> {'in_usd','cached_usd','out_usd'}；取不到价格返回 None。
    顺序按定价页约定：输入 / 缓存 / 输出。只有两个价时按输入 / 输出。"""
    nums = [float(x) for x in re.findall(r'\$\s*([0-9]+(?:\.[0-9]+)?)', clean(fragment))]
    if len(nums) < 2:
        return None
    if len(nums) >= 3:
        return {'in_usd': nums[0], 'cached_usd': nums[1], 'out_usd': nums[2]}
    return {'in_usd': nums[0], 'cached_usd': None, 'out_usd': nums[1]}


def fix_cached_first(row):
    """Fireworks 的完整账单表列序是「cached / input / output」，标准价表是「input / cached / output」。
    若解析出的输入价 > 输出价（推理服务不可能如此），且中位数低于首列，说明首列其实是缓存价，
    按 cached / input / output 重新排一次。只看相对大小做自愈，不写死任何数字。"""
    i, c, o = row.get('in_usd'), row.get('cached_usd'), row.get('out_usd')
    if i is not None and o is not None and i > o and c is not None and c <= i:
        row = dict(row, cached_usd=i, in_usd=c, out_usd=o)
    return row


def _row_name(chunk):
    """价格组前面那一小段文字里取模型名：去掉表头词和价格残留，取末尾 5 个词。"""
    s = ' '.join(SLASH_TRIO.sub(' ', chunk).split())
    s = re.sub(r'\$\s*[0-9]+(?:\.[0-9]+)?', ' ', s)
    if re.search(r'\boutput\b', s, re.I):
        s = re.split(r'\boutput\b', s, flags=re.I)[-1]
    words = [w for w in s.split()
             if w.lower() not in HEADER_WORDS and w.strip('/·|-–—')]
    return ' '.join(words[-6:])


def parse_page_rows(text, limit=8):
    """从定价页纯文本里按「模型名 $输入 [$缓存 (cached)] $输出」顺序取主流模型。
    先剔除 Priority 价的 slash 三元组，避免它被误读成缓存/输出两列。
    三连价按页面表头语义处理：Fireworks 是 cached / input / output，Together 是 input / cached / output；
    用表头文字判定，判不出来就按「输入>输出则视为 cached 在前」的常识自愈，绝不臆造数值。"""
    header_cached_first = bool(re.search(r'cached\s*/\s*input\s*/\s*output', text, re.I))
    text = SLASH_TRIO.sub(' ', text)
    out, seen, prev = [], set(), 0
    # 页面里若出现带 (cached) 标记的标准三列（Together 就是），优先用 PAIR，别让 TRIPLE 抢走；
    # Fireworks 的三连价没有 (cached) 标记，靠 TRIPLE + 表头列序还原。
    matches = []
    if re.search(r'\(cached\)', text, re.I):
        for m in PAIR.finditer(text):
            matches.append(('pair', m))
    else:
        for m in TRIPLE.finditer(text):
            matches.append(('triple', m))
        if not matches:
            for m in PAIR.finditer(text):
                matches.append(('pair', m))
    matches.sort(key=lambda x: x[1].start())
    for kind, m in matches:
        start, end = m.start(), m.end()
        if start < prev:
            continue
        name = _row_name(text[prev:start])
        prev = end
        if not name or not MAINSTREAM.search(name):
            continue
        k = name.lower()
        if k in seen:
            continue
        seen.add(k)
        if kind == 'pair':
            row = {'name': name, 'in_usd': float(m.group(1)),
                   'cached_usd': float(m.group(2)) if m.group(2) else None,
                   'out_usd': float(m.group(3))}
            if header_cached_first and row['cached_usd'] is None:
                row = {'name': name, 'cached_usd': row['in_usd'],
                       'in_usd': row['out_usd'], 'out_usd': None}
            row = fix_cached_first(row)
        else:
            a, b, c = (float(m.group(i)) for i in (1, 2, 3))
            if header_cached_first:
                row = {'name': name, 'cached_usd': a, 'in_usd': b, 'out_usd': c}
            else:
                row = {'name': name, 'in_usd': a, 'cached_usd': b, 'out_usd': c}
                row = fix_cached_first(row)
        if row.get('in_usd') is None or row.get('out_usd') is None:
            continue
        out.append(row)
        if len(out) >= limit:
            break
    return out


def fetch_deepinfra():
    d = json.loads(get(DEEPINFRA_API))
    data = d.get('data') if isinstance(d, dict) else d
    picked = []
    for key, quota in PRIORITY:
        cands = []
        for m in data or []:
            mid = str(m.get('id') or '')
            low = mid.lower()
            if key not in low or any(w in low for w in SKIP_WORDS):
                continue
            p = (m.get('metadata') or {}).get('pricing') or {}
            if p.get('input_tokens') is None or p.get('output_tokens') is None:
                continue
            cands.append((mid, float(p['input_tokens']), float(p['output_tokens'])))
        cands.sort()
        picked += cands[:quota]
    return [{'name': 'DeepInfra · ' + mid.split('/')[-1], 'kind': '托管推理',
             'pitch': '开源权重模型，DeepInfra 托管，按每百万 token 计费',
             'price': {'in_usd': round(i, 6), 'out_usd': round(o, 6)},
             'src': 'auto', 'url': 'https://deepinfra.com/' + mid} for mid, i, o in picked]


def fetch_page(label, url):
    # Fireworks 页面偶发 30s+ 才响应（实测 36~45s），超时放宽到 60s、重试 1 次
    rows = parse_page_rows(plain_text(get(url, 60, 1)))
    return [{'name': label + ' · ' + r['name'], 'kind': 'Serverless 推理',
             'pitch': label + ' 托管，按每百万 token 计费',
             'price': {'in_usd': r['in_usd'], 'out_usd': r['out_usd']},
             'src': 'auto', 'url': url} for r in rows]


def fetch_engine(name, repo, pitch):
    d = json.loads(get('https://api.github.com/repos/' + repo + '/releases/latest'))
    tag = str(d.get('tag_name') or '').strip()
    date = str(d.get('published_at') or '')[:10]
    if not tag:
        return None
    return {'name': name, 'repo': repo, 'version': tag, 'date': date, 'pitch': pitch,
            'url': d.get('html_url') or ('https://github.com/' + repo)}


def collect():
    platforms, engines, done, total = [], [], 0, 0

    jobs = [('DeepInfra API', fetch_deepinfra)]
    for label, url in PAGES.items():
        jobs.append((label + ' 定价页', lambda l=label, u=url: fetch_page(l, u)))
    for name, repo, pitch in ENGINE_REPOS:
        jobs.append((name + ' Releases', lambda n=name, r=repo, p=pitch: [fetch_engine(n, r, p)]))

    for label, fn in jobs:
        total += 1
        try:
            got = [x for x in (fn() or []) if x]
        except Exception as e:
            print('[warn] %s: %s' % (label, e), file=sys.stderr)
            got = []
        if got:
            done += 1
            print('%-22s %d 条' % (label, len(got)), file=sys.stderr)
            if 'Releases' in label:
                engines += got
            else:
                platforms += got
        else:
            print('[warn] %s: 无数据，跳过' % label, file=sys.stderr)

    for p in STATIC_PLATFORMS:
        platforms.append({'name': p['name'], 'kind': p['kind'], 'pitch': p['pitch'],
                          'price': None, 'src': 'manual', 'url': p['url']})
    return platforms, engines, done, total


def fmt_price(p):
    if not p:
        return '按需询价'
    return '$%s / $%s 每百万 token' % (p['in_usd'], p['out_usd'])


def main():
    platforms, engines, done, total = collect()
    now = datetime.now(CST)
    tf = {'updated': now.strftime('%Y-%m-%d %H:%M'), 'platforms': platforms, 'engines': engines}
    for p in platforms:
        print('%-26s %-14s %-34s %s' % (p['name'][:26], p['kind'], fmt_price(p['price']),
                                        '自动' if p['src'] == 'auto' else '人工'))
    for e in engines:
        print('%-14s %-12s %-12s %s' % (e['name'], e['version'], e['date'], e['repo']))
    print('平台 %d 个（自动 %d / 人工 %d），引擎 %d 个' % (
        len(platforms), sum(1 for p in platforms if p['src'] == 'auto'),
        sum(1 for p in platforms if p['src'] == 'manual'), len(engines)))
    print('成功 %d/%d 个源' % (done, total))
    if '--write' in sys.argv:
        with open(JSON_PATH, encoding='utf-8') as f:
            d = json.load(f)
        d['token_factory'] = tf
        d['updated'] = now.strftime('%Y-%m-%d %H:%M')
        d['updated_iso'] = now.isoformat()
        with open(JSON_PATH, 'w', encoding='utf-8') as f:
            json.dump(d, f, ensure_ascii=False, indent=1)
        print('已写入 ' + JSON_PATH)


if __name__ == '__main__':
    main()
