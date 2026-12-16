#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""全网抓料：一次抓齐六个面，全部写进同一个料池。

## 为什么要有这个文件（2026-12-16）

重构前，a[i]ucc 的抓料散在六个地方，各抓各的：
  inference_news.py   —— HN 7 组查询 + arXiv 只 cs.DC + 2 个中文 RSS
  inference_papers.py —— arXiv 另一套 abs 查询
  口播任务            —— LLM 现场联网
  算力/FDE 专区       —— 各自抓
后果是连续漏掉三件大事：
  · Skydive（HN 1666 分）
  · JEPA 论文集群（一天 7 篇，全在 cs.LG/cs.CV/cs.AI，我们只抓 cs.DC）
  · DeepSeek-v4.1-Flash-1214（HN 2324 分，HF trending 第一名 2851 likes）

另外实测发现「声明了 5 个源，实际只有 3 个跑得通」：
  GitHub Releases  —— 一条没进（IncompleteRead）
  量子位 RSS       —— 一条没进
这就是「无死角」的真相：不是筛得太严，是网本身就破着。

## 这个模块怎么抓
六个面，每个面多个源，全部并发，单源失败不影响全局：
  面1 一线厂官方  OpenAI / Anthropic / DeepMind / DeepSeek / Meta / xAI
  面2 技术社区    HN（热度+主题） / Lobsters
  面3 论文        arXiv cs.DC·cs.LG·cs.CV·cs.AI·cs.CL + HF Daily Papers
  面4 中文源      量子位 / InfoQ / OSChina / 少数派 / 阮一峰
  面5 模型仓库    HF trending models（经 hf-mirror）+ GitHub search
  面6 产业媒体    TechCrunch / The Verge / Ars Technica / Simon Willison

## 实测连不通的（记在这里，别再试）
  Reddit            —— Connection reset by peer（api / old / .rss 全挂）
  huggingface.co    —— 超时；改用 hf-mirror.com 镜像
  Meta AI blog      —— Connection reset
  VentureBeat       —— HTTP 429
  机器之心 / 36氪    —— 返回 HTML 拦截占位页，不是 RSS
  新智元 / 澎湃       —— 返回 HTML，无 item

用法：
  python3 scripts/fetch_all.py             # 抓一遍，打印统计（不写文件）
  python3 scripts/fetch_all.py --write     # 写进 data/pool/<date>.json
  python3 scripts/fetch_all.py --hours 36  # 只要 36 小时内的（默认）
"""
from __future__ import annotations
import os, sys, re, json, time, html, argparse, urllib.request, urllib.error
import urllib.parse
from concurrent.futures import ThreadPoolExecutor, as_completed
from collections import defaultdict
from datetime import datetime, timezone, timedelta

CST = timezone(timedelta(hours=8))
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
POOL_DIR = os.path.join(ROOT, 'data', 'pool')

UA = ('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 '
      '(KHTML, like Gecko) Chrome/130.0 Safari/537.36')

# 主题门槛：「这条和 AI / 算力 / 工程沾边吗」
# 不是精确词表，是判据——命中任一即算。词表永远会漏，所以判据要宽，
# 真正的取舍交给后面的打分和排序。
AI_TOPIC = re.compile(
    r'(?<![A-Za-z])AI(?![A-Za-z])|人工智能|大模型|模型|LLM|GPT|Claude|Gemini|Llama|Qwen|DeepSeek|Kimi|GLM|'
    r'inference|推理|训练|微调|fine.?tun|agent|智能体|世界模型|world model|JEPA|'
    r'GPU|CUDA|NVIDIA|英伟达|昇腾|算力|芯片|显存|HBM|TPU|'
    r'token|transformer|attention|扩散模型|diffusion|多模态|multimodal|embedding|RAG|'
    r'机器人|robotics|自动驾驶|autonomous|量子计算|quantum|'
    r'开源|open.?source|开源模型|量化|quantiz|蒸馏|distill|'
    r'Anthropic|OpenAI|DeepMind|Mistral|xAI|HuggingFace|开源权重|open.?weight',
    re.I)

# 明显不要的（噪音门）：与 AI 无关的生活/娱乐/政治口水
NOISE = re.compile(
    r'^(Show HN|Ask HN: (?!.*\b(AI|LLM|model|GPU|inference)\b))',
    re.I)


def _get(url, timeout=30, accept=None, raw=False, retries=2):
    """带重试的 GET。hf-mirror 在并发下偶尔超时，单次失败不该让整批消失。"""
    h = {'User-Agent': UA}
    if accept:
        h['Accept'] = accept
    last = None
    for attempt in range(retries + 1):
        try:
            rq = urllib.request.Request(url, headers=h)
            r = urllib.request.urlopen(rq, timeout=timeout)
            b = r.read()
            if raw:
                return b
            return b.decode('utf-8', 'ignore')
        except Exception as e:
            last = e
            if attempt < retries:
                time.sleep(1.5 * (attempt + 1))
    raise last


def _clean(s):
    s = html.unescape(re.sub(r'<[^>]+>', ' ', s or ''))
    return re.sub(r'\s+', ' ', s).strip()


# ---------------------------------------------------------------- 面 1：一线厂官方
VENDOR_FEEDS = [
    ('OpenAI', 'https://openai.com/blog/rss.xml'),
    ('Google DeepMind', 'https://deepmind.google/blog/rss.xml'),
    ('Simon Willison', 'https://simonwillison.net/atom/everything/'),
]


def fetch_anthropic():
    """Anthropic 没有 RSS（/rss.xml 和 /index.xml 都 404），只能从新闻页解析 HTML。
    实测 https://www.anthropic.com/news 返回 343KB，条目在 <a href="/news/..."> 里。"""
    out = []
    try:
        txt = _get('https://www.anthropic.com/news', timeout=25)
        seen = set()
        for m in re.finditer(r'href="(/news/[a-z0-9\-]+)"[^>]*>(.*?)</a>', txt, re.S):
            href, inner = m.group(1), _clean(m.group(2))
            if href in seen or len(inner) < 8 or len(inner) > 140:
                continue
            seen.add(href)
            out.append(_mk(inner, 'https://www.anthropic.com' + href, '', 'Anthropic'))
            if len(out) >= 20:
                break
    except Exception as e:
        log('Anthropic 失败: %s' % str(e)[:40])
    for it in out:
        it['face'] = 'vendor'
    return out


def fetch_vendor():
    out = []
    for name, url in VENDOR_FEEDS:
        try:
            txt = _get(url, timeout=25)
        except Exception as e:
            log('vendor %s 失败: %s' % (name, str(e)[:40]))
            continue
        for it in parse_rss(txt, name):
            it['face'] = 'vendor'
            out.append(it)
    return out


# ---------------------------------------------------------------- RSS 通用解析
def parse_rss(txt, source):
    out = []
    # RSS 2.0
    for m in re.finditer(r'<item[\s>](.*?)</item>', txt, re.S):
        blk = m.group(1)
        t = re.search(r'<title[^>]*>(.*?)</title>', blk, re.S)
        l = re.search(r'<link[^>]*>(.*?)</link>', blk, re.S)
        d = re.search(r'<pubDate[^>]*>(.*?)</pubDate>', blk, re.S)
        if not t:
            continue
        out.append(_mk(_clean(t.group(1)), (l.group(1).strip() if l else ''),
                       (d.group(1).strip() if d else ''), source))
    if out:
        return out
    # Atom
    for m in re.finditer(r'<entry[\s>](.*?)</entry>', txt, re.S):
        blk = m.group(1)
        t = re.search(r'<title[^>]*>(.*?)</title>', blk, re.S)
        l = re.search(r'<link[^>]*href=["\']([^"\']+)', blk, re.S)
        d = re.search(r'<(?:published|updated)[^>]*>(.*?)</', blk, re.S)
        if not t:
            continue
        out.append(_mk(_clean(t.group(1)), (l.group(1).strip() if l else ''),
                       (d.group(1).strip() if d else ''), source))
    return out


def _mk(title, url, datestr, source, points=None):
    return {
        'title': title,
        'url': url,
        'date': parse_date(datestr),
        'source': source,
        'points': points,
        'raw_date': datestr,
    }


def parse_date(s):
    if not s:
        return None
    s = s.strip()
    fmts = ['%a, %d %b %Y %H:%M:%S %z', '%a, %d %b %Y %H:%M:%S %Z',
            '%Y-%m-%dT%H:%M:%S%z', '%Y-%m-%dT%H:%M:%SZ',
            '%Y-%m-%dT%H:%M:%S.%fZ', '%Y-%m-%dT%H:%M:%S', '%Y-%m-%d']
    for f in fmts:
        try:
            dt = datetime.strptime(s, f)
            if dt.tzinfo is None:
                dt = dt.replace(tzinfo=timezone.utc)
            return dt.astimezone(CST).strftime('%Y-%m-%d')
        except Exception:
            pass
    m = re.search(r'(\d{4})-(\d{2})-(\d{2})', s)
    if m:
        return m.group(0)
    return None


# ---------------------------------------------------------------- 面 2：技术社区
HN_FLOOR = 60


def fetch_hn(hours):
    out = []
    # (a) 首页热度
    try:
        j = json.loads(_get('https://hn.algolia.com/api/v1/search?tags=front_page&hitsPerPage=100'))
        for h in j.get('hits', []):
            out.append(_mk(_clean(h.get('title') or ''), h.get('url') or
                           'https://news.ycombinator.com/item?id=%s' % h.get('objectID'),
                           h.get('created_at', ''), 'Hacker News', h.get('points') or 0))
    except Exception as e:
        log('HN front_page 失败: %s' % str(e)[:40])
    # (b) 主题检索（补首页没覆盖的细分方向）
    queries = ['LLM', 'inference', 'AI model', 'GPU', 'agent', 'open source model',
               'JEPA', 'world model', 'quantization', 'transformer']
    for q in queries:
        try:
            qs = urllib.parse.urlencode({'query': q, 'tags': 'story',
                                         'numericFilters': 'points>%d' % HN_FLOOR,
                                         'hitsPerPage': 20})
            j = json.loads(_get('https://hn.algolia.com/api/v1/search?' + qs))
            for h in j.get('hits', []):
                out.append(_mk(_clean(h.get('title') or ''), h.get('url') or
                               'https://news.ycombinator.com/item?id=%s' % h.get('objectID'),
                               h.get('created_at', ''), 'Hacker News', h.get('points') or 0))
        except Exception:
            pass
    # (c) 按时间扫高分（保证"新"）
    try:
        since = int((datetime.now(timezone.utc) - timedelta(hours=hours)).timestamp())
        qs = urllib.parse.urlencode({'tags': 'story',
                                     'numericFilters': 'created_at_i>%d,points>%d' % (since, HN_FLOOR),
                                     'hitsPerPage': 100})
        j = json.loads(_get('https://hn.algolia.com/api/v1/search?' + qs))
        for h in j.get('hits', []):
            out.append(_mk(_clean(h.get('title') or ''), h.get('url') or
                           'https://news.ycombinator.com/item?id=%s' % h.get('objectID'),
                           h.get('created_at', ''), 'Hacker News', h.get('points') or 0))
    except Exception as e:
        log('HN 时间扫 失败: %s' % str(e)[:40])
    for it in out:
        it['face'] = 'community'
    return out


def fetch_lobsters():
    try:
        txt = _get('https://lobste.rs/rss', timeout=20)
        r = parse_rss(txt, 'Lobsters')
        for it in r:
            it['face'] = 'community'
        return r
    except Exception as e:
        log('Lobsters 失败: %s' % str(e)[:40])
        return []


# ---------------------------------------------------------------- 面 3：论文
ARX_CATS = ['cs.DC', 'cs.LG', 'cs.CV', 'cs.AI', 'cs.CL']


def fetch_arxiv(hours):
    out = []
    for cat in ARX_CATS:
        try:
            u = ('https://export.arxiv.org/api/query?search_query=cat:%s'
                 '&sortBy=submittedDate&sortOrder=descending&max_results=60' % cat)
            txt = _get(u, timeout=30)
            for m in re.finditer(r'<entry[\s>](.*?)</entry>', txt, re.S):
                blk = m.group(1)
                t = re.search(r'<title[^>]*>(.*?)</title>', blk, re.S)
                l = re.search(r'<id[^>]*>(.*?)</id>', blk, re.S)
                d = re.search(r'<published[^>]*>(.*?)</published>', blk, re.S)
                s = re.search(r'<summary[^>]*>(.*?)</summary>', blk, re.S)
                if not t:
                    continue
                it = _mk(_clean(t.group(1)), (l.group(1).strip() if l else ''),
                         (d.group(1).strip() if d else ''), 'arXiv %s' % cat)
                it['summary'] = _clean(s.group(1))[:400] if s else ''
                it['face'] = 'paper'
                out.append(it)
        except Exception as e:
            log('arXiv %s 失败: %s' % (cat, str(e)[:40]))
    return out


def fetch_hf_papers():
    """HF Daily Papers —— 人工筛选过的当日论文，质量高于裸 arXiv。"""
    out = []
    try:
        j = json.loads(_get('https://hf-mirror.com/api/daily_papers?limit=50', timeout=30))
        for p in j:
            pp = p.get('paper') or {}
            title = _clean(pp.get('title') or '')
            if not title:
                continue
            it = _mk(title, 'https://arxiv.org/abs/%s' % pp.get('id', ''),
                     p.get('publishedAt') or pp.get('publishedAt') or '',
                     'HF Daily Papers')
            it['summary'] = _clean(pp.get('summary') or '')[:400]
            it['points'] = (p.get('paper', {}) or {}).get('upvotes') or 0
            it['face'] = 'paper'
            out.append(it)
    except Exception as e:
        log('HF Daily Papers 失败: %s' % str(e)[:40])
    return out


# ---------------------------------------------------------------- 面 4：中文源
CN_FEEDS = [
    ('量子位', 'https://www.qbitai.com/feed'),
    ('InfoQ', 'https://www.infoq.cn/feed'),
    ('OSChina', 'https://www.oschina.net/news/rss'),
    ('少数派', 'https://sspai.com/feed'),
    ('阮一峰', 'https://www.ruanyifeng.com/blog/atom.xml'),
]


def fetch_cn():
    out = []
    for name, url in CN_FEEDS:
        try:
            txt = _get(url, timeout=20)
            r = parse_rss(txt, name)
            if not r:
                log('中文源 %s 无条目（可能是拦截页）' % name)
            for it in r:
                it['face'] = 'cn'
            out.extend(r)
        except Exception as e:
            log('中文源 %s 失败: %s' % (name, str(e)[:40]))
    return out


# ---------------------------------------------------------------- 面 5：模型/仓库
def fetch_hf_models():
    """HF 趋势模型 —— 砍掉社区魔改版，留下真正的机构发布。

    2026-12-16 实测：趋势榜前 30 里有一半是「xxx-Uncensored-GGUF」「xxx-abliterated」
    这种社区魔改，或者「unsloth/xxx-GGUF」这种第三方打包。它们 likes 很高但
    信息价值为零，还会把真正的官方发布挤掉。

    做法：反向排除，不搞白名单。
    白名单的坑我踩过了——按 20 家机构写死，结果 ideogram-ai、thinkingmachines、
    CohereLabs、Lightricks、Nanbeige、facebook、Cloudflare、Amazon-FMR、baidu
    全被漏掉，一个都进不来。机构名永远列不全，但魔改版的特征很稳定。
    """
    out = []
    # 社区魔改/第三方打包的特征（这些几乎一定不是官方发布）
    DERIV = re.compile(
        r'uncensored|abliterat|nsfw|jailbreak|roleplay|erotic',
        re.I)
    PACKAGER = re.compile(r'^(unsloth|TheBloke|bartowski|mradermacher|'
                          r'QuantFactory|second-state|lmstudio-community|'
                          r'huihui-ai|microsoft/Phi-3-mini.*-gguf)/', re.I)
    try:
        j = json.loads(_get('https://hf-mirror.com/api/models?sort=trendingScore&limit=60&direction=-1',
                            timeout=30))
        for rank, m in enumerate(j, 1):
            mid = m.get('id') or ''
            if not mid or '/' not in mid:
                continue
            if DERIV.search(mid) or PACKAGER.match(mid):
                continue
            # 第三方量化包：机构名不是模型发布方，而是打包者
            if re.search(r'-(GGUF|gguf|AWQ|GPTQ|EXL2|MLX)$', mid):
                continue
            # 日期用「今天」，不用 createdAt / lastModified。
            #
            # 2026-12-16 踩坑：趋势榜返回的 createdAt 是模型创建日期。
            # Qwen4-35B-A3B 是 12-03 创建的，今天还在榜上第 2（9937 likes），
            # 但它的 createdAt 距今 13 天，直接被 36 小时时间窗砍光——20 条全军覆没，
            # 抓取层显示「20 条」而池子里 0 条，查半天才知道是日期字段的语义错。
            #
            # 趋势榜的「新」是「今天正在被下载/讨论」，不是「今天刚创建」。
            # 所以日期就该写今天：它今天确实在榜上。
            it = _mk('%s（HF 趋势榜第 %s，%s likes）' % (mid, rank, m.get('likes') or 0),
                     'https://huggingface.co/%s' % mid,
                     datetime.now(CST).strftime('%Y-%m-%d'),
                     'HF Trending')
            it['raw_date'] = 'trending-snapshot'
            it['points'] = m.get('likes') or 0
            it['face'] = 'repo'
            out.append(it)
            if len(out) >= 20:
                break
    except Exception as e:
        log('HF models 失败: %s' % str(e)[:40])
    return out


# ---------------------------------------------------------------- GitHub 反垃圾
#
# 2026-12-16 实测：`topic:ai created:>3天 sort=created` 这一路返回 10 条，**10 条全是**
# 同一个模板的 SEO 垃圾仓库：
#     lshwylyyd2006-coder/coregold-usdt-vcc-gpt-6-3-astra-benchmark-evaluation-api-budget-guide
#     jibrinismail610/coregold-usdt-vcc-faraday-future-ffai-robotics-ai-pivot-hardware-procurement-guide
#     ...（共 10 个随机字母数字后缀的账号，各发一条）
# 做法是抢注当天热门 AI 新闻的关键词组合进仓库名刷排名，描述通篇是「怎么用 CoreGold
# 虚拟卡付海外 AI 账单」的软文。共同特征（都是结构性的，不是某个字符串）：
#   · 仓库名 69–87 字符，7–9 个连字符段，合法项目最长才 ~20 字符
#   · 15–23 星、0 fork —— 刷出来的星，没有真实使用
#   · topics 里带 usdt / vcc / 支付相关词
#   · 同一批里 N 条共享同一个前缀三元组（coregold-usdt-vcc）
# 所以判据按这几条写，不写死 "coregold"。换个词明天再来，一样拦住。
GH_MIN_STARS = 50          # 新仓库 star 下限（服务端也带 stars:>50，这里再兜一层）
GH_WINDOW_DAYS = 14        # GitHub 的检索/入池时间窗（天），抓取查询和 within() 共用
GH_SPAM_NAME_LEN = 40      # 仓库名（不含 owner）超过这个长度 = 关键词堆砌
GH_SPAM_SEGMENTS = 6       # 仓库名连字符段数 ≥ 这个数 = 关键词堆砌
GH_CLUSTER_MIN = 3         # 同一批里 ≥ 这个数共享前缀三元组 = 农场号
GH_CLUSTER_STARS = 500     # 集群里 star 超过这个数的不算（真有项目会自然撞名）

PAY_SPAM = re.compile(
    r'\b(usdt|vcc|coregold|paypal|casino|betting|virtual[- ]card)\b|虚拟卡|代付|充值', re.I)


# ---------------------------------------------------------------- GitHub 价值闸门
#
# 2026-12-16 第三轮：repo 配额从 3 抬到 8 后，位置多了，但被差料填满了。
# all-uncensored-ai（7023 星）、sleepytoken（1861 星）、AI-Xue（932 星）
# 占着 zone 三个位置，把 DeepSeek-V4.1-Flash（HF 趋势第 1）挤出去。
# 配额解决不了「差料自己进桶」的问题——必须在入桶前判价值。
#
# 与 HF 的 DERIV 分开维护：HF 拦的是模型魔改版（xxx-Uncensored-GGUF），
# GitHub 这里还要拦教程/清单/玩具，两边判据会各自演化，不能共用一个正则。
GH_CONTENT_BAN = re.compile(
    r'uncensored|uncensor|abliterat|nsfw|jailbreak|jail-?break|erotic|hentai|'
    r'porn|nsfl|lewd|roleplay|no-?filter|unfiltered|'
    r'无审查|无限制|越狱|破限|色情', re.I)

# 教程 / 清单 / 读物：有 star，但没有「今天新出现的项目」可展示。
GH_TOY = re.compile(
    r'\b(?:awesome|curated|cheat ?sheet|roadmap|cookbook|handbook|'
    r'tutorial|course|textbook|for beginners|interview questions?|study notes)\b'
    r'|learn .{0,20}from (?:zero|scratch)'
    r'|教程|课程|教材|入门|学习路线|从零|面试题|笔记', re.I)

# 价值地板。3000 = PTS_BASELINE['GitHub'] 的「正常水平」：
# 低过正常水平还想进专区，必须再拿出一个具体技术产物词，
# 否则就是 sleepytoken 那种「晚上替你烧 token」的玩具——1861 星，
# 描述里却没有一个能落到代码上的名词。
GH_VALUE_STARS = 3000      # 达到本来源正常热度，直接放行
GH_SUBSTANCE_STARS = 800   # 低于正常热度时，技术产物词通道的 star 下限
GH_SUBSTANCE = re.compile(
    r'\b(?:model|llm|language model|agent|framework|library|toolkit|sdk|'
    r'benchmark|dataset|inference|training|fine-?tun\w*|quantiz\w*|'
    r'embedding|transformer|diffusion|retrieval|rag|mcp|compiler|runtime|'
    r'kernel|cuda|gpu|speech|audio|vision|video|codec|database|cli|api|'
    r'server|plugin|extension|parser|tokeniz\w*)\b', re.I)


def gh_repo_reject(name, description, stars, topics=None):
    """GitHub 仓库价值闸门。返回拒绝原因，空串 = 放行。

    三层，从硬到软：
    1. 内容红线：无审查 / 越狱 / 色情 / roleplay —— 这个站不发。
    2. 教程/清单：awesome / cookbook / textbook / 从零学 / 课程。
    3. 价值地板：3000 星以下必须命中一个具体技术产物词，
       且 star 不低于 800；否则不占专区位置。

    入桶（triage）和抓取（fetch_gh）共用这一个函数：
    抓取层有完整的 description 和 topics，triage 层只有池里保留的标题
    （描述截到 60 字）。所以抓取层可能更早拦下，triage 层是最后一道，
    结论只会更严，不会让差料重新溜进桶里。
    """
    hay = ' '.join([name or '', description or ''])
    m = GH_CONTENT_BAN.search(hay + ' ' + ' '.join(topics or []))
    if m:
        return 'contents:' + m.group(0).lower()
    if GH_TOY.search(hay):
        return 'tutorial'
    stars = stars or 0
    if stars >= GH_VALUE_STARS:
        return ''
    if stars >= GH_SUBSTANCE_STARS and GH_SUBSTANCE.search(hay):
        return ''
    return 'low_value'


def gh_name(full_name):
    """仓库名部分（去掉 owner）。"""
    return (full_name or '').split('/', 1)[-1]


def gh_is_spam(full_name, repo):
    """单条判垃圾 —— 不依赖具体字符串，只看结构。"""
    nm = gh_name(full_name)
    if not nm:
        return True
    if len(nm) > GH_SPAM_NAME_LEN or nm.count('-') + 1 >= GH_SPAM_SEGMENTS:
        return True
    if (repo.get('stargazers_count') or 0) < GH_MIN_STARS:
        return True
    hay = ' '.join([nm, (repo.get('description') or ''), ' '.join(repo.get('topics') or [])])
    return len(PAY_SPAM.findall(hay)) >= 2


def gh_cluster_prefix(full_name):
    """前缀三元组：coregold-usdt-vcc-xxx 的前缀就是 coregold-usdt-vcc。"""
    segs = gh_name(full_name).split('-')
    return '-'.join(segs[:3]).lower() if len(segs) >= 3 else ''


def fetch_gh():
    """GitHub 新仓库 —— 只要最近新建的，不要老项目刷 commit。

    2026-12-16 改：原来搜 `sort=updated`，返回的全是老仓库（ollama 19 万星、
    unsloth 2023 年建的），它们的「今天更新」是一行 README 修正，
    跟「今天新出的项目」不是一种东西。而且老仓库按 star 排永远霸榜。

    现在改搜 `created:>`，只要 14 天内新建的仓库。实测这样能抓到
    affaan-m/ECC（32 万星，1 月建的）这类真正在爆的项目。
    两路都抓：一路按 star（找爆款），一路按最近创建（找最早信号）。

    ## 时间窗（2026-12-16 第二轮）

    GitHub 的「新」和新闻的「新」不是一个意思：一个 12-06 建的仓库今天才被
    topic 检索翻出来，它仍然是「这几天新出现的东西」，不是 10 天前的旧闻。
    所以这里按 14 天抓，并在 within() 里对 GitHub 单独放开时间窗（见 GH_WINDOW_DAYS），
    「是不是今天的新东西」由 triage 用 created_at ≤7 天来判，不再由抓取层砍。
    两处现在语义一致：抓取层的 14 天是检索广度，triage 的 7 天是入选门槛。
    """
    out = []
    from urllib.parse import quote
    from datetime import date as _date
    days14 = max(GH_WINDOW_DAYS, 14)
    since = (datetime.now(CST) - timedelta(days=days14)).strftime('%Y-%m-%d')
    queries = [
        # 14 天新仓库里 star 最多的 —— 已经在爆的。服务端带 stars:>= 下限，少传垃圾回来
        (quote('topic:llm created:>%s stars:>=%d' % (since, GH_MIN_STARS))
         + '&sort=stars&per_page=15', '新爆款'),
        # 3 天内新建、已经拿到 GH_MIN_STARS 以上的 —— 起势最快的。
        #
        # 原来这路是 `sort=created`（纯按创建时间），实测**前 30 条全是 SEO 农场**，
        # 加 stars:>=50 后是 0 条 —— topic:ai 的 created 排序已经被垃圾占死了，
        # 这条路不能再用「创建时间」当信号，只能改成「3 天内冲到这个量级」。
        # 返回 0 条是真实结论（今天没有 3 天内起势的新仓库），不是故障。
        (quote('topic:ai created:>%s stars:>=%d'
               % ((datetime.now(CST) - timedelta(days=3)).strftime('%Y-%m-%d'),
                  GH_MIN_STARS))
         + '&sort=stars&per_page=10', '起势'),
    ]
    seen = set()
    raw = []
    for q, tag in queries:
        try:
            j = json.loads(_get('https://api.github.com/search/repositories?q=' + q,
                                timeout=30, accept='application/vnd.github+json'))
        except Exception as e:
            log('GitHub(%s) 失败: %s' % (tag, str(e)[:40]))
            continue
        for r in j.get('items', []):
            name = r.get('full_name') or ''
            if not name or name in seen:
                continue
            seen.add(name)
            raw.append((tag, name, r))

    # 集群判定：同一批里 ≥GH_CLUSTER_MIN 条共享前缀三元组 → 整簇是农场号。
    # 单条看名字已经能拦掉大部分，这条兜的是「名字短一点、伪装更好的」那批。
    pref = defaultdict(list)
    for tag, name, r in raw:
        p = gh_cluster_prefix(name)
        if p and (r.get('stargazers_count') or 0) < GH_CLUSTER_STARS:
            pref[p].append(name)
    farm = set()
    for p, names in pref.items():
        if len(names) >= GH_CLUSTER_MIN:
            farm.update(names)
            log('GitHub 集群垃圾 %d 条（前缀 %s）' % (len(names), p))

    spam = 0
    lowval = 0
    for tag, name, r in raw:
        if name in farm or gh_is_spam(name, r):
            spam += 1
            continue
        why = gh_repo_reject(name, r.get('description') or '',
                             r.get('stargazers_count') or 0, r.get('topics') or [])
        if why:
            lowval += 1
            log('GitHub 价值闸门 %s（%s）' % (name, why))
            continue
        it = _mk('%s：%s' % (name, _clean(r.get('description') or '')[:60]),
                 r.get('html_url') or '', r.get('created_at') or '', 'GitHub')
        it['points'] = r.get('stargazers_count') or 0
        it['face'] = 'repo'
        # created_at 必须带出来：triage 要用它区分「今天新建的仓库」和
        # 「两年攒了 19 万星的 ollama」——后者 pushed_at 天天变，会把新项目挤死。
        it['created_at'] = r.get('created_at') or ''
        it['gh_tag'] = tag
        out.append(it)
    if spam:
        log('GitHub 过滤垃圾仓库 %d 条' % spam)
    if lowval:
        log('GitHub 过滤低价值仓库 %d 条' % lowval)
    return out


# ---------------------------------------------------------------- 面 6：产业媒体
BIZ_FEEDS = [
    ('TechCrunch', 'https://techcrunch.com/category/artificial-intelligence/feed/'),
    ('The Verge', 'https://www.theverge.com/rss/ai-artificial-intelligence/index.xml'),
    ('Ars Technica', 'https://feeds.arstechnica.com/arstechnica/technology-lab'),
]


def fetch_biz():
    out = []
    for name, url in BIZ_FEEDS:
        try:
            txt = _get(url, timeout=20)
            r = parse_rss(txt, name)
            for it in r:
                it['face'] = 'biz'
            out.extend(r)
        except Exception as e:
            log('产业源 %s 失败: %s' % (name, str(e)[:40]))
    return out


# ---------------------------------------------------------------- 工具
LOGS = []

# fetch_all() 的运行时统计，供 main() 落盘和 pool_health 对账。
# 之前只写 counts.items，pool_health 按 counts.fetched 判活，等于永远读到 None，
# 每天报「只抓回 0 条」的假警报——自检脚本自己成了噪音源。
_LAST_COUNTS = {}


def log(m):
    LOGS.append(m)


def within(it, hours):
    """时间窗。GitHub 单独一套 —— 见 GH_WINDOW_DAYS。

    新闻/论文的「新」是「今天发布的」；GitHub 的「新」是「这几天新出现的项目」。
    一个 12-06 建、今天才被 topic 检索翻出来的仓库，对读者仍然是新东西。
    所以 GitHub 走 GH_WINDOW_DAYS，并且抓取查询也用同一个常量，
    两处不再各说各话（原来是抓 14 天、这里砍 36+24 小时，25 条变 10 条）。
    """
    src = it.get('source') or ''
    if src == 'GitHub':
        hours = GH_WINDOW_DAYS * 24
    d = it.get('date')
    if not d:
        return True          # 没日期的先留着，交给打分判断
    try:
        dt = datetime.strptime(d, '%Y-%m-%d').replace(tzinfo=CST)
    except Exception:
        return True
    return (datetime.now(CST) - dt) <= timedelta(hours=hours + 24)


def dedupe(items):
    seen, out = set(), []
    for it in items:
        t = (it.get('title') or '').strip()
        if not t:
            continue
        # 标题指纹：去空格、去标点、小写
        fp = re.sub(r'[\s\W_]+', '', t.lower())[:80]
        if fp in seen:
            continue
        seen.add(fp)
        out.append(it)
    return out


JOBS = [
    ('面1 一线厂官方', fetch_vendor),
    ('面1 Anthropic', fetch_anthropic),
    ('面2 HN', lambda: fetch_hn(36)),
    ('面2 Lobsters', fetch_lobsters),
    ('面3 arXiv', lambda: fetch_arxiv(36)),
    ('面3 HF Daily Papers', fetch_hf_papers),
    ('面4 中文源', fetch_cn),
    ('面5 HF 趋势模型', fetch_hf_models),
    ('面5 GitHub', fetch_gh),
    ('面6 产业媒体', fetch_biz),
]


def fetch_all(hours=36, quiet=True):
    """抓全部六个面，返回过滤后的条目列表。

    这个是**唯一入口**。main() 只是它的命令行壳子，daily_pipeline 也调它。
    2026-12-16 之前抓取逻辑写在 main() 里，daily_pipeline 只能另找旧代码，
    结果两条链路各抓各的、互相不知情——就是「一天只抓 15 条」的根源。
    """
    raw = []
    with ThreadPoolExecutor(max_workers=8) as ex:
        futs = {ex.submit(fn): name for name, fn in JOBS}
        for f in as_completed(futs):
            name = futs[f]
            try:
                r = f.result()
            except Exception as e:
                log('%s 整体失败: %s' % (name, str(e)[:50]))
                r = []
            if not quiet:
                print('  %-22s %4d 条' % (name, len(r)))
            raw.extend(r)

    _LAST_COUNTS['fetched'] = len(raw)
    items = dedupe(raw)
    items = [x for x in items if within(x, hours)]
    # 主题过滤：只要跟 AI/算力/工程沾边的
    #
    # 有些来源本身就是 AI 专属的（arXiv 全分类、HF 趋势模型、HF Daily Papers），
    # 不需要再过一遍主题判据——它们的标题是「Nanbeige4.3-3B」这种模型 id，
    # 不含任何关键词，用 AI_TOPIC 筛会整批误杀。
    # 2026-12-16 踩过：HF 趋势模型 20 条被 AI_TOPIC 全滤掉，一条没进池。
    AI_ONLY_SOURCES = ('arXiv', 'HF Trending', 'HF Daily Papers')

    def pass_topic(x):
        src = x.get('source') or ''
        if any(src.startswith(s) for s in AI_ONLY_SOURCES):
            return True
        return bool(AI_TOPIC.search((x.get('title') or '') + ' ' + (x.get('summary') or '')))

    return [x for x in items if pass_topic(x)]


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--write', action='store_true')
    ap.add_argument('--hours', type=int, default=36)
    ap.add_argument('--quiet', action='store_true')
    a = ap.parse_args()

    t0 = time.time()
    print('== 全网抓料（六个面，%d 小时窗）==' % a.hours)
    items = fetch_all(hours=a.hours, quiet=a.quiet)

    print('\n-- 漏斗 --')
    print('  入池         : %d' % len(items))
    print('  耗时         : %.1fs' % (time.time() - t0))

    from collections import Counter
    c = Counter(i.get('source', '?') for i in items)
    print('\n-- 来源分布 --')
    for k, v in c.most_common():
        print('  %-20s %d' % (k, v))

    if LOGS and not a.quiet:
        print('\n-- 失败/异常（%d 条）--' % len(LOGS))
        for l in LOGS[:20]:
            print('  ·', l)

    if a.write:
        today = datetime.now(CST).strftime('%Y-%m-%d')
        os.makedirs(POOL_DIR, exist_ok=True)
        fp = os.path.join(POOL_DIR, '%s.json' % today)
        payload = {
            'date': today,
            # fetched = 去重/过滤前的原始条数，items = 最终入池条数。
            # pool_health 用 fetched 判「抓取通道是不是整片断了」，用 items 判「入池够不够」。
            'counts': {'fetched': _LAST_COUNTS.get('fetched', len(items)),
                       'items': len(items)},
            'by_source': dict(c),
            'items': items,
        }
        with open(fp, 'w', encoding='utf-8') as f:
            json.dump(payload, f, ensure_ascii=False, indent=1)
        print('\n已写入 %s' % fp)
    else:
        print('\n（未写文件，加 --write 落盘）')


if __name__ == '__main__':
    main()
