#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""推理专区论文采集：arXiv -> inference.json 的 papers 字段

只收「推理工程」方向的论文，按四个技术方向分组配配额，不泛收 cs.DC。
用法:
  python3 scripts/inference_papers.py            # 只打印，不改文件
  python3 scripts/inference_papers.py --write    # 写回 public/daily/inference.json
  python3 scripts/inference_papers.py --days 21 --write
"""
import sys, os, json, re, time, argparse, urllib.request, urllib.parse
import xml.etree.ElementTree as ET
from datetime import datetime, timezone, timedelta

CST = timezone(timedelta(hours=8))
UA = ('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 '
      '(KHTML, like Gecko) Chrome/130.0 Safari/537.36')
HERE = os.path.dirname(os.path.abspath(__file__))
JSON_PATH = os.path.normpath(os.path.join(HERE, '..', 'public', 'daily', 'inference.json'))

# ---- 技术方向：顺序即页面分组顺序，quota 是保留条数上限 ----
CATS = [
    {
        'group': 'KV cache / 投机解码',
        'quota': 5,
        'arxiv': '(abs:"speculative decoding" OR abs:"speculative drafting" OR abs:"KV cache" '
                 'OR abs:"multi-token prediction" OR abs:"draft model")',
        'need': r'speculative|kv\s?cache|draft|multi-?token|decode',
    },
    {
        'group': '量化 / 蒸馏',
        'quota': 5,
        'arxiv': '(abs:"quantization" OR abs:"quantized" OR abs:"knowledge distillation" '
                 'OR abs:"post-training quantization" OR abs:"low-bit")',
        'need': r'quantiz|distill|low-?bit|\bint[48]\b|fp8|prun',
    },
    {
        'group': '长上下文加速',
        'quota': 4,
        'arxiv': '(abs:"long context" OR abs:"long-context" OR abs:"attention" '
                 'OR abs:"sparse attention" OR abs:"context window")',
        'need': r'long[- ]context|attention|context window|sparse|linear attention',
    },
    {
        'group': '服务框架 / 调度',
        'quota': 5,
        'arxiv': '(abs:"LLM serving" OR abs:"inference serving" OR abs:"request scheduling" '
                 'OR abs:"disaggregated" OR abs:"batching")',
        'need': r'serv|schedul|batch|disaggregat|throughput|latency|cluster|gpu sharing|placement',
    },
]

# 标题必须明确指向语言模型推理（硬门槛，先过这一关）
TITLE_GUARD = re.compile(
    r'\bLLM|LLMs\b|large language|language model|MoE\b|mixture-of-experts|'
    r'speculative|KV cache|quantiz|distill|tokenizer|\btokens?\b|inferen|serving|decod|prefill|'
    r'transformer|attention|context window|long[- ]context|batch', re.I)
# 摘要里必须有推理/系统类实词，避免只有「attention」一个泛词
SYS_GUARD = re.compile(
    r'infer|serving|schedul|throughput|latency|kv cache|quantiz|distill|decod|'
    r'prefill|batch|gpu|memory|token|serving|deploy|accelerat|compress|sparse', re.I)
# 明确排除的无关领域（实测 cs.DC / cs.LG 里会混进来）
BAD_GUARD = re.compile(
    r'epidemic|metapopulation|alphafold|protein|radiomic|com\s?bat\b|harmoniz|'
    r'place recogni|visual robustness|image classification|object detection|'
    r'segmentation|speech recognition|recommendation|graph neural|'
    r'\bLL/SC\b|history-independen|blockchain|wireless|consensus|'
    r'reinforcement learning policy|\bMPC\b|control from|tabular|medical|clinical|'
    r'video generation|video understanding|point cloud|\bSLAM\b|autonomous driving|'
    r'speech|tts|text-to-speech|video|image|vision|graphics|render|'
    r'network design|experimental design|online network|'
    r'verifiable inference|hallucination|trustworthin|geometric|'
    r'lattice quantiz|codebook|data synchronization|incremental backup|'
    # 边界：实时直接改权重、对齐式流式生成（无快餐式 accept/reject 验证）不属于推理工程
    r'unlearning|\bunwrite\b|record deletion|diffusion streaming|acceptance-aligned|'
    r'linear attention (capacity|memory|recall)|associative memory capacity|'
    # 边界：注意力容量理论、多模态视觉 token 剪枝不属于纯 LLM 推理加速
    r'superlinear capacity|visual token|multimodal|'
    # 边界：经典小模型（BiLSTM/CNN/情感分类）压到 CPU 不算 LLM 推理
    r'bilstm|sentiment classifier|sentiment classification|'
    # 边界：模型窃取 / 蒸馏版权与安全评估，不是推理加速
    r'model extraction|cryptanalytic|unauthori[sz]ed|watermark|backdoor|jailbreak|'
    # 边界：训练侧稀疏复用 / RL rollout / 量化训练（QAT、INT8 训练）都是训练加速，不是推理
    r'reinforcement learning|\bRL\b|rollout|training|backward pass|fine-?tun|'
    # 边界：量化对齐行为/谄媚倾向研究，属于模型行为评测而非推理加速
    r'sycophan|alignment-relat|safety alignment|behavio(u)?ral impact|'
    # 边界：蒸馏/量化用在非 LLM 领域（医疗时序、生物信号等）不算推理工程
    r'healthcare|time series|\beeg\b|\becg\b|wearable|sensor signal|financial|'
    # 边界：纯学习理论（VC 维、表达力/容量上界）不涉及推理加速工程
    r'vc-?dimension|expressiv|approximation (bound|rate)|sample complexity|generalization bound|'
    # 边界：稀疏注意力路由算法 / 认证统计理论 / 光学互连硬件设计，是算法与硬件研究，不是推理工程落地
    r'rent-or-buy|relayed sparse|sign sketch|spot check|certif(y|icate|ication)|'
    r'optical (broadcast|interconnect|memory|fiber)|\bfiber\b|photonic|'
    # 边界：代数复杂度/精度理论（border rank、精度区域）属于计算理论，不是 LLM 推理工程
    r'border rank|precision region|affine operation|algebraic complexity', re.I)

# 每个方向的核心证据词：命中越多排越前，避免「先到先得」把好论文挤掉
SIGNAL = {
    'KV cache / 投机解码': r'speculative|draft model|drafting|kv\s?cache|multi-?token|verification',
    '量化 / 蒸馏': r'quantiz|low-?bit|int[48]|fp8|distill|mixed-?precis|half-?bit|bit',
    '长上下文加速': r'long[- ]context|context window|sparse attention|linear attention|token (select|evict|prun)|attention sink|streaming',
    '服务框架 / 调度': r'serving|schedul|batching|disaggregat|throughput|latency|slo|gpu (sharing|memory|cluster)|placement|prefill|decod(e|ing) (phase|disagg)',
}

NS = {'a': 'http://www.w3.org/2005/Atom'}


def get(url, timeout=45, tries=3):
    last = None
    for i in range(tries):
        try:
            req = urllib.request.Request(url, headers={'User-Agent': UA, 'Accept': '*/*'})
            with urllib.request.urlopen(req, timeout=timeout) as r:
                return r.read()
        except Exception as e:
            last = e
            time.sleep(3 + 3 * i)
    raise last


def clean(s):
    return ' '.join((s or '').split())


def strip_authors(title, entry, ns):
    """arXiv 偶尔在 <title> 里把作者名单直接粘在标题后面（中间无空白），
    用第一位作者的姓名作为锚点把它切掉。"""
    try:
        name = clean(entry.find('a:author/a:name', ns).text)
    except AttributeError:
        return title
    if not name or name not in title:
        return title
    i = title.index(name)
    # 只在前 2/3 之后出现才认为是作者后缀，避免误伤标题本体
    if i > len(title) * 0.4:
        return title[:i].strip(' ,;:-')
    return title


def short_abs(s, limit=200):
    """摘要压到一句话以内：优先在句末断开，退而求其次在空格处断开，绝不切半个单词"""
    s = clean(s)
    if len(s) <= limit:
        return s
    head = s[:limit]
    # 1) 优先在句号/分号处断开（且不能砍掉太多内容）
    best = -1
    for m in re.finditer(r'[.;]\s', head):
        if m.start() >= limit * 0.55:
            best = m.start()
    if best > 0:
        return head[:best].rstrip() + '…'
    # 2) 退到最后一个完整单词
    sp = head.rfind(' ')
    if sp > limit * 0.5:
        return head[:sp].rstrip() + '…'
    return head.rstrip() + '…'


def fetch(cat, days, max_scan=200):
    """按类别查询 arXiv，返回过滤后按方向信号打分的候选"""
    q = ('https://export.arxiv.org/api/query?search_query='
         + urllib.parse.quote(f'cat:cs.* AND {cat["arxiv"]}')
         + f'&sortBy=submittedDate&sortOrder=descending&max_results={max_scan}')
    raw = get(q)
    root = ET.fromstring(raw)
    need = re.compile(cat['need'], re.I)
    sig = re.compile(SIGNAL.get(cat['group'], cat['need']), re.I)
    cutoff = (datetime.now(CST) - timedelta(days=days)).date()
    out = []
    for e in root.findall('a:entry', NS):
        title = strip_authors(clean(e.find('a:title', NS).text), e, NS)
        summ = clean(e.find('a:summary', NS).text)
        pub = e.find('a:published', NS).text[:10]
        try:
            if datetime.strptime(pub, '%Y-%m-%d').date() < cutoff:
                continue
        except ValueError:
            continue
        blob = title + ' ' + summ
        if not need.search(blob):
            continue
        # 三重门：标题必须沾 LLM/推理 + 摘要必须有系统实词 + 不能是无关领域
        if not TITLE_GUARD.search(title):
            continue
        if not SYS_GUARD.search(summ):
            continue
        if BAD_GUARD.search(blob):
            continue
        # 打分：标题命中信号权重高，摘要次之；越新加权微调
        score = len(sig.findall(title)) * 3 + len(sig.findall(summ))
        link = ''
        for l in e.findall('a:link', NS):
            if l.get('rel') == 'alternate':
                link = l.get('href')
        if not link:
            link = e.find('a:id', NS).text
        link = re.sub(r'^http://', 'https://', link or '')
        out.append({'group': cat['group'], 'title': title, 'date': pub,
                    'url': link, 'summary': short_abs(summ), '_score': score})
    # 分数降序；同分时日期新的在前
    out.sort(key=lambda x: (-x['_score'], x['date']), reverse=False)
    return out


def build(days=21):
    picked, seen = [], set()
    for cat in CATS:
        try:
            cand = fetch(cat, days)
        except Exception as e:
            print(f'[warn] {cat["group"]} 抓取失败: {e}', file=sys.stderr)
            cand = []
        got = 0
        for c in cand:
            key = re.sub(r'\W+', '', c['title'].lower())[:60]
            if key in seen:
                continue
            seen.add(key)
            c.pop('_score', None)
            picked.append(c)
            got += 1
            if got >= cat['quota']:
                break
        print(f'  {cat["group"]:<16} 候选 {len(cand):>3}  取 {got}/{cat["quota"]}')
        time.sleep(1.2)          # arXiv 有速率限制，别打太快
    return picked


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--write', action='store_true')
    ap.add_argument('--days', type=int, default=21)
    a = ap.parse_args()

    print(f'抓取 arXiv 论文（最近 {a.days} 天）…')
    papers = build(a.days)
    if not papers:
        print('没有拿到论文，放弃写入（保留原数据）', file=sys.stderr)
        return 1

    print(f'\n合计 {len(papers)} 篇：')
    for p in papers:
        print(f"  {p['date']}  {p['group']:<16} {p['title'][:66]}")

    if not a.write:
        print('\n（未加 --write，不写文件）')
        return 0

    d = json.load(open(JSON_PATH, encoding='utf-8'))
    old = d.get('papers') or []
    # 保留旧数据里仍然合规但本次没抓到的（避免某天网络抖动把区块清空）
    newkeys = {re.sub(r'\W+', '', p['title'].lower())[:60] for p in papers}
    keep = [p for p in old if re.sub(r'\W+', '', p['title'].lower())[:60] not in newkeys]
    # 旧数据按日期补在后面，但只补到每组配额上限
    merged = list(papers)
    for p in keep:
        g = p.get('group')
        cap = next((c['quota'] for c in CATS if c['group'] == g), 3)
        if sum(1 for m in merged if m.get('group') == g) < cap:
            merged.append({k: p.get(k, '') for k in ('group', 'title', 'date', 'url', 'summary')})
    d['papers'] = merged
    d['updated'] = datetime.now(CST).strftime('%Y-%m-%d %H:%M')
    d['updated_iso'] = datetime.now(CST).isoformat()
    json.dump(d, open(JSON_PATH, 'w', encoding='utf-8'), ensure_ascii=False, indent=1)
    print(f'\n已写入 {JSON_PATH}：papers {len(old)} -> {len(merged)} 条，updated={d["updated"]}')
    return 0


if __name__ == '__main__':
    sys.exit(main())
