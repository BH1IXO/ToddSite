#!/usr/bin/env python3
# -*- coding: utf-8 -*-
# 推理资讯采集：Hacker News + 量子位 + InfoQ + arXiv cs.DC -> inference.json 的 news 字段
# 用法: python3 scripts/inference_news.py [--write] [--days 14]   不带 --write 只打印
import sys, os, json, re, time, html, urllib.request, urllib.parse
import xml.etree.ElementTree as ET
from functools import partial
from email.utils import parsedate_to_datetime
from datetime import datetime, timezone, timedelta

CST = timezone(timedelta(hours=8))
UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36'
JSON_PATH = os.path.normpath(os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'public', 'daily', 'inference.json'))
HN_QUERIES = ['LLM inference', 'vLLM', 'SGLang', 'KV cache', 'speculative decoding', 'LLM serving', 'quantization inference',
              # 2026-12-16 加：产品名/架构名（这些名字里不含上面任何技术词，按词搜永远搜不到）
              'world model', 'JEPA', 'joint embedding', 'self-supervised', 'V-JEPA', 'LeCun']
# 按热度兜底抓取：分数超过这个值的 HN 故事，不管标题含不含技术词都要（2026-12-16 加）
# 设 100 分：这个量级基本是当天真正在全站刷屏的事，不是小圈子自嗨。
# 250 太高会漏 Astra（899 分没问题但边缘案例会掉），50 太低会把 Ask HN 闲聊灌进来。
HN_HOT_POINTS = 100
# arXiv 抓哪些分类（2026-12-16 从只有 cs.DC 扩展）
# cs.DC 只能覆盖推理系统那一条线；JEPA / 世界模型这一波全在 cs.LG / cs.CV / cs.AI。
ARX_CATS = [('cs.DC', 'cs.DC'), ('cs.LG', 'cs.LG'), ('cs.CV', 'cs.CV'), ('cs.AI', 'cs.AI')]
RSS = {'量子位': 'https://www.qbitai.com/feed', 'InfoQ': 'https://www.infoq.cn/feed'}
# 两个中文源是综合科技流，只留 AI 相关；HN 与 arXiv 是按关键词/分类取的，各自有守卫
RSS_GUARD = re.compile(r'(?<![A-Za-z])AI(?![A-Za-z])|大模型|LLM|模型|推理|算力|GPU|芯片|显存|部署|加速|量化|token|智能体|Agent', re.I)
ARX_GUARD = re.compile(r'llm|language model|inference|serving|kv cache|speculative|decoding|quantiz|gpu|throughput|latency|transformer|attention|token'
                       # 2026-12-16 加：世界模型 / 自监督学习这条线。原先只认推理系统词，
                       # 一度把 JEPA 全部挡在门外（一天 5 篇的论文集群，一篇都没进候选池）。
                       r'|jepa|joint[- ]embedding|world model|self[- ]supervised|representation learning|contrastive|latent prediction|energy[- ]based', re.I)
SOURCES = [
    {'name': 'arXiv API', 'url': 'https://export.arxiv.org/api/query', 'mode': '全自动·每日'},
    {'name': 'GitHub Releases API', 'url': 'https://api.github.com', 'mode': '全自动·每日'},
    {'name': 'Hacker News (Algolia)', 'url': 'https://hn.algolia.com/api/v1/search_by_date', 'mode': '全自动·每日'},
    {'name': '量子位 RSS', 'url': 'https://www.qbitai.com/feed', 'mode': '全自动·每日'},
    {'name': 'InfoQ 中文站 RSS', 'url': 'https://www.infoq.cn/feed', 'mode': '全自动·每日'},
]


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


def fetch_hn(since):
    out = []
    for q in HN_QUERIES:
        qs = urllib.parse.urlencode({'query': q, 'tags': 'story', 'hitsPerPage': 30,
                                     'numericFilters': 'created_at_i>%d' % int(since.timestamp())})
        try:
            d = json.loads(get('https://hn.algolia.com/api/v1/search_by_date?' + qs))
        except Exception as e:
            print('[warn] hn %s: %s' % (q, e), file=sys.stderr)
            continue
        for h in d.get('hits', []):
            t = clean(h.get('title'))
            if not t or not h.get('created_at'):
                continue
            dt = datetime.strptime(h['created_at'][:19], '%Y-%m-%dT%H:%M:%S').replace(tzinfo=timezone.utc).astimezone(CST)
            out.append({'title': t, 'date': dt.strftime('%Y-%m-%d'), 'source': 'Hacker News',
                        'url': h.get('url') or 'https://news.ycombinator.com/item?id=' + str(h.get('objectID')),
                        'points': h.get('points') or 0})
        time.sleep(0.4)
    out.extend(fetch_hn_hot(since))
    return out


def fetch_hn_hot(since):
    """按热度抓 HN 高赞（2026-12-16 加）。

    起因：Skydive 在 2026-12-14 是 HN 全站头条（1666 分、1437 条评论），
    标题里只有 "Skydive" 一个产品名，不含上面 HN_QUERIES 里任何一个技术词，
    所以关键词通道一条都抓不到——料池当天只抓到 13 条，最大的新闻整条丢了。
    同一天漏掉的还有 DeepSeek-v4.1-Flash-1214（2324 分）、GPT-6.3 Astra（899 分）。

    关键词搜索只能覆盖「我事先想到的词」，覆盖不了「我没想到但全站都在讨论的事」。
    这条通道专治这个：不管叫什么名字，只要分数够高就进料。
    """
    out = []
    qs = urllib.parse.urlencode({'tags': 'story', 'hitsPerPage': 60,
                                 'numericFilters': 'created_at_i>%d,points>%d'
                                                   % (int(since.timestamp()), HN_HOT_POINTS)})
    try:
        # 注意用 search 而不是 search_by_date：search_by_date 只按时间排，
        # 加上 points 过滤仍然可能把真正的高赞挤到 60 条之外；search 默认按相关度/热度排。
        d = json.loads(get('https://hn.algolia.com/api/v1/search?' + qs))
    except Exception as e:
        print('[warn] hn hot: %s' % e, file=sys.stderr)
        return out
    for h in d.get('hits', []):
        t = clean(h.get('title'))
        if not t or not h.get('created_at'):
            continue
        dt = datetime.strptime(h['created_at'][:19], '%Y-%m-%dT%H:%M:%S').replace(tzinfo=timezone.utc).astimezone(CST)
        out.append({'title': t, 'date': dt.strftime('%Y-%m-%d'), 'source': 'Hacker News',
                    'url': h.get('url') or 'https://news.ycombinator.com/item?id=' + str(h.get('objectID')),
                    'points': h.get('points') or 0})
    return out


def fetch_rss(name, url):
    root = ET.fromstring(get(url))
    out = []
    for it in root.iter('item'):
        t = clean(it.findtext('title'))
        link = (it.findtext('link') or '').strip()
        pub = it.findtext('pubDate')
        if not (t and link and pub):
            continue
        try:
            dt = parsedate_to_datetime(pub).astimezone(CST)
        except Exception:
            continue
        p = urllib.parse.urlsplit(link)
        q = [kv for kv in urllib.parse.parse_qsl(p.query) if not kv[0].startswith('utm_')]
        link = urllib.parse.urlunsplit((p.scheme, p.netloc, p.path, urllib.parse.urlencode(q), ''))
        out.append({'title': t, 'date': dt.strftime('%Y-%m-%d'), 'source': name, 'url': link,
                    'snippet': clean(it.findtext('description'))[:160]})
    return out


def fetch_arxiv():
    """抓 arXiv（2026-12-16 扩分类）。

    起因：JEPA 那一波论文（360°-JEPA、Drift-JEPA、Preplay Planner 等，2026-12-14 一天就 5 篇）
    全在 cs.LG / cs.CV / cs.AI，而这里原先只查 cat:cs.DC（分布式计算）——
    一个 JEPA 都抓不到，不是打分不够，是压根没进过候选池。
    只抓 cs.DC 等于假设「AI 进展只发生在推理系统这一层」，这个假设本身就是最大的盲区。
    """
    ns = {'a': 'http://www.w3.org/2005/Atom'}
    out, seen = [], set()
    for cat, label in ARX_CATS:
        u = ('https://export.arxiv.org/api/query?search_query=cat:%s'
             '&sortBy=submittedDate&sortOrder=descending&max_results=60' % cat)
        try:
            raw = get(u, 30)
        except Exception as e:
            print('[warn] arxiv %s: %s' % (cat, e), file=sys.stderr)
            continue
        for e in ET.fromstring(raw).findall('a:entry', ns):
            t = clean(e.findtext('a:title', '', ns))
            s = clean(e.findtext('a:summary', '', ns))
            pub = (e.findtext('a:published', '', ns) or '')[:10]
            link = (e.findtext('a:id', '', ns) or '').strip()
            if not (t and pub and link):
                continue
            if link in seen:
                continue
            if ARX_GUARD.search(t + ' ' + s):
                seen.add(link)
                out.append({'title': t, 'date': pub, 'source': 'arXiv ' + label, 'url': link, 'snippet': s[:160]})
        time.sleep(0.4)
    return out


def norm(t):
    return ''.join(c for c in t.lower() if c.isalnum())


# ============================================================
# 相关性过滤（2026-12-16 重构：从「词表把关」改成「热度兜底 + 词表只做加分」）
#
# 【为什么重构】
# 原先的思路是：所有条目都必须命中一张关键词表才能进候选池。
# 这套设计连续漏掉了三件大事：
#   - Skydive        （2026-12-14，HN 1666 分，标题里只有产品名）
#   - JEPA 论文集群   （2026-12-14 一天 7 篇，全在 cs.LG/cs.CV，分类都没抓）
#   - DeepSeek-v4.1  （HN 2324 分）
# 共同点：它们不含任何「我事先想到的词」。词表永远在追昨天。
#
# 【新规则】
#   1. HN：points ≥ HN_FLOOR（默认 60）→ 一律进，不看标题里有什么词。
#      这就是 Skydive 的正确解法——热度本身就是信号，不需要我猜到它叫什么。
#   2. arXiv：cs.DC / cs.LG / cs.CV / cs.AI 四个分类全抓，不再只抓 cs.DC。
#      词表（ARX_KEEP）从「闸门」降级为「加分项」：命中的优先，不命中的也留着。
#   3. 词表继续保留，但只用来排序和加分，不再用来否决。
#   4. 真正该否决的只有明确无关的内容（安全擦边词、会议宣传、纯生物信息）。
# ============================================================

# HN 分数地板：超过这个分数、并且属于 AI/技术话题（见 HN_TOPIC）才无条件进候选池
# 60 分：大约是 HN 首页边缘的热度，低于这个的多是圈内小讨论。
HN_FLOOR = 60

# 「这件事和 AI/基础设施沾边吗」——主题判据，不是精确词表
# 区别很关键：HN_BOOST 是我想要的细分领域（推理/世界模型/agent…），用来加分排序；
# HN_TOPIC 是「算不算我们这个站该管的事」，只用来挡掉纯无关内容（养猫模拟器、外交、外阴癌论文）。
# 只要 AI 相关，哪怕没命中任何细分词，高分也进——这就是 Skydive 的正解。
HN_TOPIC = re.compile(
    r'\bAI\b|LLM|GPT|Claude|Gemini|Llama|Qwen|DeepSeek|Mistral|Kimi|Grok|Astra|Skydive|'
    r'model|neural|transformer|diffusion|agent|inference|training|fine-?tun|RLHF|embedding|'
    r'JEPA|world model|machine learning|deep learning|reinforcement|dataset|benchmark|'
    r'OpenAI|Anthropic|DeepMind|Nvidia|Hugging ?Face|Mistral|Meta|Google|Microsoft|'
    r'token|prompt|RAG|vector|quantiz|GPU|CUDA|TPU|silicon|chip|semiconductor|'
    r'automation|robot|autonomous|self-driving|computer use|Coding agent|codegen', re.I)

# 加分词表（只加分，不作为准入条件）
HN_BOOST = re.compile(r'inference|vllm|sglang|kv[ -]?cache|speculative|decod|serving|quantiz|llama\.cpp|gguf|tok/s|token|gpu|\bmoe\b|\bmtp\b|latency|throughput|tensorrt|mlx|ollama|engine|trainium|\btpu\b'
                      r'|jepa|joint[- ]embedding|world model|self[- ]supervised|latent prediction|\bvlms?\b|lecun'
                      r'|\bllm\b|agent|reasoning|fine-?tun|rlhf|transformer|diffusion|multimodal', re.I)
ARX_BOOST = re.compile(r'llm|language model|inference|serving|kv[ -]?cache|speculative|decod|\bmoe\b|mixture-of-experts|quantiz|attention|context parallelism|tensor[- ]core'
                       r'|jepa|joint[- ]embedding|world model|self[- ]supervised|representation learning|latent prediction'
                       r'|agent|reasoning|reinforcement|diffusion|multimodal|benchmark', re.I)
ARX_TRAIN = re.compile(r'training', re.I)
ARX_INF = re.compile(r'inference|serving|decod', re.I)
CN_KEEP = re.compile(r'推理|算力|GPU|显存|昇腾|芯片|TPU|token|部署|加速|量化|集群|vLLM|SGLang|KV|并行|延迟|吞吐'
                     r'|大模型|模型|智能体|训练|开源|发布|世界模型|多模态|论文', re.I)
CN_JUNK = re.compile(r'确认出席|AICon|大会|峰会|报名|前瞻|直播')

# 明确无关：命中就否决，不管多少分。宁可漏，不可滥。
HN_BLOCK = re.compile(r'malware|ransomware|phishing|exploit kit', re.I)
ARX_BLOCK = re.compile(r'alphafold|protein folding|genom|epidemic|clinical trial', re.I)

# 每个来源最多条数（全量，不再只认 cs.DC）
CAPS = {'Hacker News': 30, 'arXiv cs.DC': 12, 'arXiv cs.LG': 12, 'arXiv cs.CV': 12, 'arXiv cs.AI': 12,
        '量子位': 12, 'InfoQ': 12}


def relevance(it):
    """返回 (是否保留, 加分)。加分只影响排序，不影响准入。"""
    s, t = it.get('source', ''), it.get('title', '') or ''
    pts = it.get('points')

    # --- Hacker News：热度说话，但要先确认是本领域的事 ---
    if s == 'Hacker News':
        if HN_BLOCK.search(t):
            return False, 0
        boost = 2 if HN_BOOST.search(t) else 0
        grounded = bool(HN_TOPIC.search(t))    # 和 AI/基础设施沾边吗
        if isinstance(pts, int) and pts >= HN_FLOOR:
            # 高分 + 沾边 → 无条件进（Skydive 就是这么捞回来的）
            if grounded:
                return True, boost + 2
            # 高分但确实无关（养猫模拟器、外交回忆录）→ 不进
            return False, 0
        # 分数不够的，必须沾边且命中细分词才进
        return bool(HN_BOOST.search(t)) and grounded, boost

    # --- arXiv：分类已经保证了相关性，词表只加分 ---
    if s.startswith('arXiv'):
        tt = re.sub(r'preserv\w*', ' ', t, flags=re.I)   # Preserving 里含 serving，会误命中
        if ARX_BLOCK.search(tt):
            return False, 0
        # 纯训练论文（只在标题出现 training、没有任何推理/服务相关词）降权但仍保留
        pure_train = ARX_TRAIN.search(tt) and not ARX_INF.search(tt)
        boost = 2 if ARX_BOOST.search(tt) else 0
        return (not pure_train), boost

    # --- 中文源：仍然要看词（综合科技流，不筛会全是无关内容）---
    if CN_JUNK.search(t):
        return False, 0
    ok = bool(CN_KEEP.search(t))
    return ok, (1 if ok else 0)


def keep(it):
    """保留判定（保持旧接口，内部走 relevance）。"""
    return relevance(it)[0]


def boost_of(it):
    return relevance(it)[1]



def merge(items, start, today):
    """去重 + 过滤 + 按来源限额。

    排序（2026-12-16 改）：先看 boost（命中领域词表的优先），再看 points。
    为什么改：原先只按 points 排，而 arXiv 论文没有 points，导致 cs.CV 里 32 篇
    纯按日期排，360°-JEPA（boost=2，正是要的那类）被同日的普通重建论文挤掉。
    boost 高的先进，才保证「对路的论文」不会被日更潮水冲走。
    """
    seen, out, cnt = set(), [], {}
    # 排序键：boost 优先（×1000 压过 points），再按 points、日期
    def sk(it):
        ok, boost = relevance(it)
        return (boost * 1000 + (it.get('points') or 0), it['date'])

    for it in sorted(items, key=sk, reverse=True):
        k = norm(it['title'])
        if not k or it['date'] < start or it['date'] > today or k in seen or it['url'] in seen:
            continue
        ok, boost = relevance(it)
        if not ok:
            continue
        s = it['source']
        if cnt.get(s, 0) >= CAPS.get(s, 999):
            continue
        cnt[s] = cnt.get(s, 0) + 1
        seen.add(k)
        seen.add(it['url'])
        it['_boost'] = boost
        out.append(it)
    out.sort(key=lambda x: (x['date'], (x.get('points') or 0) + x.get('_boost', 0) * 20), reverse=True)
    return out


def collect(days=14):
    now = datetime.now(CST)
    since = now - timedelta(days=days)
    jobs = [('Hacker News', partial(fetch_hn, since)), ('量子位', partial(fetch_rss, '量子位', RSS['量子位'])),
            ('InfoQ', partial(fetch_rss, 'InfoQ', RSS['InfoQ'])), ('arXiv 多分类', fetch_arxiv)]
    items = []
    for label, fn in jobs:
        try:
            got = fn()
        except Exception as e:
            print('[warn] %s: %s' % (label, e), file=sys.stderr)
            got = []
        if label in RSS:
            for g in got:
                if not RSS_GUARD.search(g['title'] + ' ' + g.get('snippet', '')):
                    print('  drop(%s): %s' % (label, g['title']), file=sys.stderr)
            got = [g for g in got if RSS_GUARD.search(g['title'] + ' ' + g.get('snippet', ''))]
        print('%s: %d' % (label, len(got)), file=sys.stderr)
        items += got
    return merge(items, since.strftime('%Y-%m-%d'), now.strftime('%Y-%m-%d')), now


def main():
    days = int(sys.argv[sys.argv.index('--days') + 1]) if '--days' in sys.argv else 14
    news, now = collect(days)
    for n in news:
        print('%s  %-12s %s' % (n['date'], n['source'], n['title'][:80]))
    print('合计 %d 条（最近 %d 天，已去重）' % (len(news), days))
    if len(news) < 20:
        print('[warn] 不足 20 条', file=sys.stderr)
    if '--write' in sys.argv:
        with open(JSON_PATH, encoding='utf-8') as f:
            d = json.load(f)
        d['news'] = news
        d['news_updated'] = now.strftime('%Y-%m-%d %H:%M')
        d['sources'] = SOURCES
        with open(JSON_PATH, 'w', encoding='utf-8') as f:
            json.dump(d, f, ensure_ascii=False, indent=1)
        print('已写入 ' + JSON_PATH)


if __name__ == '__main__':
    main()
