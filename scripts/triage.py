#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""料池甄别：359 条 → 18 条候选 → 五个工位各自的 3-8 条。

## 这个文件解决什么

料池抓得越全，「怎么挑」就越重要。359 条里只有 40 条能发出去，
扔掉的 89% 里不能有明天的头条。

**综合排序必死**：arXiv 227 条（63%）是无限供应的，HN 23 条是稀缺的，
放一起比分数，前 40 全是论文，1666 分的 Skydive 一条进不来。
这个错误已经犯过三次（Skydive / JEPA / DeepSeek-v4.1），每次形状一样。

**解法是分桶配额**：每个桶单独排序、单独取前 N，桶之间不互相挤。

## 用法

    python3 scripts/triage.py                    # 看今天选出什么
    python3 scripts/triage.py --write            # 写 data/brief/<date>.json
    python3 scripts/triage.py --explain <url>    # 查某条为什么没被选上
"""
import os
import sys
import json
import re
import argparse
from collections import defaultdict, Counter
from datetime import datetime, timezone, timedelta
from urllib.parse import urlparse, parse_qs, urlunparse

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
POOL_DIR = os.path.join(ROOT, 'data', 'pool')
BRIEF_DIR = os.path.join(ROOT, 'data', 'brief')
SLOT_DIR = os.path.join(ROOT, 'data', 'slots')
CST = timezone(timedelta(hours=8))

# GitHub 的时间窗只有一个数字，定义在抓取层。
# 原来是「fetch_gh 抓 14 天 / within 砍 36 小时 / 这里判 7 天」三个数，
# 同一批仓库在三处得到三种结论，25 条进池变 10 条，谁也说不清哪条算新。
# 现在抓取、放行、入选、跨天去重回看全用 GH_WINDOW_DAYS。
sys.path.insert(0, os.path.join(ROOT, 'scripts'))
from fetch_all import GH_WINDOW_DAYS, gh_repo_reject  # noqa: E402

# ---------------------------------------------------------------- 分桶配额
#
# 配额按「这个桶漏一条的代价」定，不按条数比例定。
# arXiv 227 条只给 3 个名额——因为论文是只要提交就有的、无限供应；
# 一线厂官方只有 18 条，也给 3 个名额——因为漏一条就是漏一件大事。
BUCKETS = [
    # (桶名, 中文名, 配额, 判据, 工位)
    ('vendor', '一线厂官方', 3,
     lambda x: x.get('face') == 'vendor', ['deepdive', 'koubo', 'daily']),
    ('hn', 'Hacker News', 3,
     lambda x: x.get('source') == 'Hacker News', ['deepdive', 'koubo', 'daily']),
    ('biz', '产业媒体', 2,
     lambda x: x.get('face') == 'biz', ['daily']),
    ('cn', '中文源', 2,
     lambda x: x.get('face') == 'cn', ['daily', 'koubo']),
    ('paper', '论文', 3,
     lambda x: x.get('face') == 'paper', ['paper', 'deepdive']),
    # repo 桶装的是**两路**料：HF 趋势模型 + GitHub 新仓库。其他六个桶各装一路，
    # 只有它装两路，配额却一样是 3 —— 结构上就不公平。
    # 实测后果：zone 工位（只要 repo）永远只有 3 条，卡在区间下界；
    # 而 Lightricks/LTX-2.5（15810 likes，当日最高）这种一条都进不来。
    #
    # 定 8 而不是 6：repo 只喂 zone 一个工位，zone 的区间上界就是 8。
    # 配额低于工位上界，多出来的部分就是纯粹的白砍——抬到 8 才让工位自己决定取舍。
    # 为什么不会重演「arXiv 227 条淹没全场」：repo 全部供给才 29 条
    # （HF 20 + GitHub 9），跟 arXiv 的 260 不是一个量级；论文桶配额仍是 3，
    # 无限供应的那一路没有被放宽。
    ('repo', '模型/仓库', 8,
     lambda x: x.get('face') == 'repo', ['zone']),
    ('community', '社区', 2,
     lambda x: x.get('face') == 'community', ['deepdive', 'koubo']),
]

# 全局上限 23 = repo 多出的 5 个位置 + 原 18。
# 五个工位各自还卡 8 条（SLOT_CAP），23 条候选落到工位里不会撑破任何一处。
CAP = 23          # 全局硬上限
SLOT_CAP = 8      # 每个工位硬上限（主人：不要超过 8 条）

# 各来源的「热度基准值」——用来把不同量纲的分数拉到同一尺度。
#
# 为什么需要：GitHub 的 points 是 star 数（中位 11811），HF 是 likes（中位 1044），
# HN 是投票数（中位 144）。三者放一起比，GitHub 永远赢。
# 基准取「这个源的正常水平」，超过基准才算「本来源里突出」。
PTS_BASELINE = {
    'GitHub': 3000,        # 3k 星算正常，1 万星才算突出
    'Hacker News': 150,    # 150 分算正常
    'HF Trending': 400,    # 400 likes 算正常
    'HF Daily Papers': 8,  # 每日论文 likes 很少，8 算正常
    'Lobsters': 30,
}

# 工位各自的条数区间（下界只做提示，不做硬拦——好料少的时候报 2 条比凑数强）
SLOT_RANGE = {
    'deepdive': (3, 5),
    'koubo': (3, 5),
    'zone': (3, 8),
    'paper': (3, 5),
    'daily': (5, 8),
}

# ---------------------------------------------------------------- 价值判断

# 大厂主线动作 —— 命中直接给高分，不看热度
BIG_MOVE = re.compile(
    r'\b(launch|launches|releases?|announc|introduc|unveil|open-?sourc|'
    r'acqui|acquisition|raises?|valuation|IPO|shuts?down|deprecat|'
    r'outage|breach|lawsuit|ban|regulat)' , re.I)

# 一线机构名 —— 出现即加权
BIG_ENTITY = re.compile(
    r'\b(OpenAI|Anthropic|DeepMind|Google|Meta|Microsoft|Nvidia|NVIDIA|'
    r'DeepSeek|Alibaba|Qwen|ByteDance|Tencent|Baidu|Moonshot|Zhipu|MiniMax|'
    r'Mistral|xAI|Tesla|Amazon|Apple|Hugging\s?Face|Cohere|Stability)\b', re.I)

# 论文的「突破性信号」—— 论文桶里 227 条同分（arXiv 没有热度分），
# 不给判据就纯按日期随机排，JEPA 这种真突破会被三条增量改进的噪音挤掉。
# 实测：合成 228 条 arXiv 噪音里，JEPA 一条都没进候选，就是因为论文桶全是同分。
PAPER_BREAK = re.compile(
    r'\b(solve[sd]?|solving|breaks?|beats?|outperform|state-of-the-art|SOTA|'
    r'first|novel paradigm|no longer|instead of|without|surpass|'
    r'prove[sd]?|theorem|conjecture|disprove|emergent|scaling law|'
    r'bottleneck|may be solved|open problem|breakthrough|'
    r'surpris|unexpected|contradict|refut)', re.I)

# 论文的「增量噪音」信号 —— 这类占 arXiv 绝大多数，写了也没人看
PAPER_INCR = re.compile(
    r'\b(incremental|a study of|an empirical study|'
    r'improving .{0,30} with|towards? better|revisiting|'
    r'a survey|survey of|benchmark(ing)? .{0,20}$)', re.I)

# 噪音：清单、合集、招聘、纯教程
NOISE = re.compile(
    r'(awesome-|curated list|a list of|cheat ?sheet|roadmap for|'
    r'hiring|we are hiring|ask hn|show hn.*feedback)', re.I)

# 开发日志 / 版本发布笔记 —— 只对 vendor 面生效。
#
# 2026-12-16 第三轮自检：Simon Willison 的 everything feed 里，
# 「Using Fly Sprites as a sandboxed…（Advent Day 15）」和
# 「datasette-agent-sandbox-sprites 0.1a0」两条占住了 vendor 配额，
# 把 deepdive/koubo 的位置顶掉。它们是开发日志，不是「今天发生的新闻」。
# 判据只认结构：how-to 开头、Advent 系列、小写包名 + 版本号结尾。
# 不认某个作者/某个域名——换个人写同样的东西，一样拦。
DEV_LOG = re.compile(
    r'^(?:using|how to|building|creating|writing|making|adding|setting up)\b'
    r'|\(advent day \d+\)'
    r'|^[a-z0-9][a-z0-9._-]{2,}\s+\d+\.\d+', re.I)


def norm_url(u):
    """URL 归一化 —— 去掉追踪参数，统一协议和大小写。"""
    if not u:
        return ''
    try:
        p = urlparse(u.strip())
    except Exception:
        return u.strip().lower()
    q = parse_qs(p.query)
    keep = {k: v for k, v in q.items()
            if not k.lower().startswith(('utm_', 'ref', 'fbclid', 'gclid', 'source'))}
    query = '&'.join('%s=%s' % (k, v[0]) for k, v in sorted(keep.items()))
    host = (p.netloc or '').lower().replace('www.', '')
    scheme = 'https'
    path = (p.path or '/').rstrip('/')
    return urlunparse((scheme, host, path, '', query, ''))


def norm_title(t):
    """标题归一化 —— 小写、去标点、取前 40 字。"""
    if not t:
        return ''
    t = re.sub(r'[^\w\u4e00-\u9fff]+', '', t.lower())
    return t[:40]


ARXIV_ID = re.compile(r'(\d{4}\.\d{4,5})')

# 实体+数字指纹 —— 防「同一件事两家媒体各写一遍」
NUM_TOKEN = re.compile(r'(\d+(?:\.\d+)?)\s*(倍|亿|万|%|x|billion|million|times)')


def fingerprints(it):
    """四个指纹，任一命中即判重。"""
    fps = []
    u = norm_url(it.get('url') or '')
    if u:
        fps.append('url:' + u)
    title = it.get('title') or ''
    nt = norm_title(title)
    if nt:
        fps.append('title:' + nt)
    m = ARXIV_ID.search(it.get('url') or '') or ARXIV_ID.search(title)
    if m:
        fps.append('arxiv:' + m.group(1))
    # 实体+数字
    ents = set(x.lower() for x in BIG_ENTITY.findall(title))
    nums = set(m.group(1) for m in NUM_TOKEN.finditer(title))
    if ents and nums:
        fps.append('ent:' + '+'.join(sorted(ents)) + '+' + '+'.join(sorted(nums)))
    return fps


def load_recent_seen(days=7):
    """读最近 N 天已经发过 / 已经被选过的指纹，用于跨天去重。"""
    seen = {}
    today = datetime.now(CST).date()
    for d in range(1, days + 1):
        day = (today - timedelta(days=d)).isoformat()
        for sub in ('slots', 'brief'):
            fp = os.path.join(ROOT, 'data', sub, day + '.json')
            if not os.path.exists(fp):
                continue
            try:
                j = json.load(open(fp, encoding='utf-8'))
            except Exception:
                continue
            # slots: {slot: [item...]}   brief: {candidates: [item...]}
            arr = []
            if isinstance(j, dict):
                for k, v in j.items():
                    if isinstance(v, list) and v and isinstance(v[0], dict):
                        arr.extend(v)
            for it in arr:
                for f in fingerprints(it):
                    if f not in seen:
                        seen[f] = '%s/%s' % (sub, day)
    return seen


def value_score(it, now):
    """价值分 = 影响 × 新鲜 × (1 + 独家)。热度只作小幅加权，不作主判据。"""
    title = it.get('title') or ''
    summary = it.get('summary') or ''

    if NOISE.search(title):
        return -1.0, 'noise'
    # 开发日志 / 版本发布笔记：只对 vendor 面生效，不作为新闻/深度稿素材
    if it.get('face') == 'vendor' and DEV_LOG.search(title):
        return -1.0, 'devlog'

    # 影响：0.5 基线，大厂主线动作 +0.5，一线实体 +0.3
    impact = 0.5
    if BIG_MOVE.search(title):
        impact += 0.5
    # repo 桶不给机构名加权。HF 趋势榜的标题里必然带发布方（Qwen/DeepSeek/baidu），
    # 等于「名字上榜就 +0.3」——谁家名字在词表里谁赢，不是热度赢。
    # 实测：LTX-2.5（15810 likes，当日最高）输给 Qwen4-35B（9937），差的就是这 0.3。
    # repo 桶唯一的信号是 likes / star，就该让热度说话。
    if it.get('face') != 'repo' and BIG_ENTITY.search(title + ' ' + summary[:120]):
        impact += 0.3

    # 论文桶专项：arXiv 没有热度分，227 条全是同分，不给判据就看不出哪条重要。
    # 实测：JEPA 这种真突破会被三条「incremental improvement」挤掉。
    if it.get('face') == 'paper':
        if PAPER_BREAK.search(title):
            impact += 0.6
        if PAPER_INCR.search(title):
            impact -= 0.4

    # 热度加成：**必须按来源归一化**。
    #
    # 踩过的坑：GitHub 的 points 是 star 数（中位 11811），HF likes 只有几百到几千，
    # arXiv 干脆没有 points。三者放同一个 log 里比，GitHub 碾压一切——
    # 实测 Qwen4-35B（9937 likes，今日趋势第 1）和 DeepSeek-V4.1-Flash（2860）
    # 被 1047 星的普通仓库挤出 repo 桶，这是第二次犯「同一把尺子量不同东西」的错。
    #
    # 解法：每个来源先除以自己的基准值，再取 log。这样「本来源里相对突出」才算突出。
    pts = it.get('points')
    if isinstance(pts, int) and pts > 0:
        import math
        src = it.get('source') or ''
        baseline = PTS_BASELINE.get(src, 100)
        ratio = max(pts / float(baseline), 1.0)
        impact += min(0.6, math.log10(ratio) / 2.0)

    # 新鲜：按天衰减
    fresh = 0.4
    d = it.get('date') or ''
    try:
        dt = datetime.strptime(d, '%Y-%m-%d').replace(tzinfo=CST)
        age_h = (now - dt).total_seconds() / 3600
        if age_h <= 36:
            fresh = 1.0
        elif age_h <= 72:
            fresh = 0.7
        else:
            fresh = 0.4
    except Exception:
        fresh = 0.6

    return impact * fresh, 'ok'


def _is_new_item(it, now):
    """这条料是不是「今天的新东西」，而不是一个老项目的日常更新。

    为什么需要：ollama/ollama 19 万星，pushed_at 天天变，稳坐 repo 桶第一。
    它确实每天都有提交，但那不是「今天的大事」。把它和「DeepSeek-V4.1 今天发布」
    放一起比星数，新发布永远输。19 万星是两年攒的，不是今天挣的。

    判据：
    - HF Trending：当日快照，本身就是「今天在榜」→ 新
    - HF Daily Papers：每日更新 → 新
    - arXiv：只要在时间窗内就是新论文 → 新
    - GitHub：只有时间窗内**创建**的仓库算新（created_at，不是 pushed_at）
    - 新闻/媒体/官方：时间窗内即新
    """
    src = it.get('source') or ''
    if src in ('HF Trending', 'HF Daily Papers'):
        return True
    if src.startswith('arXiv'):
        return True
    if src == 'GitHub':
        created = it.get('created_at') or ''
        if not created:
            return False          # 没拿到创建时间，保守当老项目
        try:
            dt = datetime.strptime(created[:10], '%Y-%m-%d').replace(tzinfo=CST)
            return (now - dt) <= timedelta(days=GH_WINDOW_DAYS)
        except Exception:
            return False
    return True


def triage(pool=None, pool_date=None, write=False, verbose=True):
    """主函数：一部料池 → 分桶配额 → 候选 + 工位分配。"""
    today = pool_date or datetime.now(CST).strftime('%Y-%m-%d')
    if pool is None:
        fp = os.path.join(POOL_DIR, today + '.json')
        pool = json.load(open(fp, encoding='utf-8'))
    items = pool.get('items') or []
    now = datetime.now(CST)

    seen = load_recent_seen(7)
    dropped = []
    scored = []

    for it in items:
        # 第 0 层：跨天去重
        hit = None
        for f in fingerprints(it):
            if f in seen:
                hit = (f, seen[f])
                break
        if hit:
            dropped.append(dict(it, reason='dup_of:' + hit[0], seen_in=hit[1]))
            continue
        # 第 0.5 层：GitHub 价值闸门（2026-12-16 第三轮）
        #
        # 配额只决定「取几条」，不决定「谁能进桶」。上一轮把 repo 配额抬到 8，
        # 结果 all-uncensored-ai / sleepytoken / AI-Xue 三条差料照样占住 zone，
        # DeepSeek-V4.1-Flash（HF 趋势第 1）还是被挤出去。
        # 所以闸门必须放在入桶之前：判据和 fetch_gh 共用 gh_repo_reject，
        # 既拦新抓的，也拦已经在池子里的历史条目。
        if it.get('source') == 'GitHub':
            why = gh_repo_reject(it.get('title') or '', '', it.get('points') or 0)
            if why:
                dropped.append(dict(it, reason='repo_junk:' + why))
                continue
        # 「是不是今天的新东西」—— 老仓库/老项目不算新，不能靠积累的星数霸榜
        it['_is_new'] = _is_new_item(it, now)
        # 第 1 层：价值分
        sc, why = value_score(it, now)
        if sc < 0:
            dropped.append(dict(it, reason=why))
            continue
        scored.append(dict(it, _score=round(sc, 3)))

    # 第 2 层：分桶配额
    candidates = []
    used = set()
    bucket_report = {}
    dropped_ids = set()

    def bucket_sort_key(x):
        """桶内排序：先看「是不是今天的新东西」，再看价值分，最后看原始热度。

        踩过的坑：ollama/ollama 19 万星，pushed_at 天天更新，稳坐 repo 桶第一，
        把 DeepSeek-V4.1-Flash（2860 likes，今日趋势第 1）和 Qwen4-35B（9937）
        全挤出去。19 万星是**积累了两年**的结果，跟「今天发布的新模型」
        不是一种东西，不能同框比。
        判据：HF 趋势榜是当日快照（fresh=True）；GitHub 只有时间窗内建的仓库算新。

        第三项 points 是 2026-12-16 第二轮补的：热度加成分被 min(0.6, …) 封顶，
        1600 likes 以上全部同分，LTX-2.5（15810，当日最高）和 587 likes 的条目
        并列，谁进谁出全看字典序。并列时必须回到原始热度分高下。
        """
        is_new = bool(x.get('_is_new'))
        return (0 if is_new else 1, -x['_score'], -(x.get('points') or 0))

    for name, cn, quota, pred, slots in BUCKETS:
        if len(candidates) >= CAP:
            break
        arr = [x for x in scored if id(x) not in used and pred(x)]
        arr.sort(key=bucket_sort_key)
        # 老项目兜底规则：如果这个桶里有足够多的「今天的新东西」，
        # 老项目（ollama 19 万星那种）一条都不进。
        # 实测：合成池里只有 1 条新模型时，ollama 靠 19 万星还是被选上了——
        # 因为配额 3、新的只有 1 条。规则改成：新料够数就把老的清空，
        # 不够才用老的填，但老的永远排在新料后面（bucket_sort_key 已保证）。
        #
        # 阈值用「该桶首个工位的区间下界」而不是 quota（2026-12-16 第二轮）：
        # repo 配额从 3 抬到 6 之后，按 quota 判会让「5 条新料 + 1 条 ollama」
        # 通过——新料明明够填满一个正常专区（下界 3），老项目还是挤进来占位。
        # 判据应该是「新料够不够撑起这个桶」，不是「够不够填满配额」。
        fill_floor = min(quota, SLOT_RANGE[slots[0]][0])
        fresh_arr = [x for x in arr if x.get('_is_new')]
        if len(fresh_arr) >= fill_floor:
            arr = fresh_arr

        # repo 桶内部再按来源分位：HF 趋势模型和 GitHub 仓库不是一种东西。
        #
        # 实测：配额 3、按 _score 排，选出来是 Qwen4 / baidu-Unlimited-SVG /
        # DeepSeek-V4.1，全靠 HF；而 Lightricks/LTX-2.5（15810 likes，当日最高）
        # 被挤掉。同时 GitHub 一条都进不来。
        # HF 看 likes、GitHub 看 star，量纲不同，混排必然偏。
        # 规则：repo 桶内先按来源轮流取（round-robin），保证两边都有位置。
        if name == 'repo':
            # 轮转的**起始顺序必须沿用 arr 已经排好的顺序**（新料在前）。
            # 踩过的坑：原来这里写 sorted(by_src)，按来源名字母序轮转——
            # 'GitHub' < 'HF Trending'，于是 GitHub 永远先手，把 bucket_sort_key
            # 刚判出来的「新料在前」整个覆盖掉。回测里 ollama（2023 年建）又排到了
            # DeepSeek-V4.1-Flash（今日趋势第 1）前面。按首次出现顺序轮转才既公平、又守序。
            by_src = defaultdict(list)
            src_order = []
            for x in arr:
                s = x.get('source') or '?'
                if s not in by_src:
                    src_order.append(s)
                by_src[s].append(x)
            rr = []
            while len(rr) < len(arr):
                added = False
                for src in src_order:
                    if by_src[src]:
                        rr.append(by_src[src].pop(0))
                        added = True
                if not added:
                    break
            arr = rr

        take = arr[:quota]
        for x in take:
            used.add(id(x))
            x['_bucket'] = name
            x['_slots'] = slots
            candidates.append(x)
        for x in arr[quota:]:
            # 一条料可能同时符合两个桶（比如 HF 论文也算 paper 又算 repo），
            # 前面的桶已经收过它就跳过；重复记 dropped 会让「丢弃数 > 总数」，查半天。
            if id(x) in dropped_ids:
                continue
            dropped_ids.add(id(x))
            dropped.append(dict(x, reason='bucket_full:' + name))
        bucket_report[name] = {
            'cn': cn, 'quota': quota, 'had': len(arr),
            'took': len(take), 'top': take[0]['title'][:50] if take else None,
        }

    # 第 3 层：工位分配（每工位硬上限 8）
    #
    # 一个条目可以挂多个工位（主人：「适合口播的内容和博客的信息筛选，深度稿撰写
    # 都可以是一样的」）。但第一版让 deepdive/koubo 都挂了 8 条，超了 3-5 区间。
    # 原因是一条料挂了 3 个工位，每个工位都往上限堆。
    # 解法：每个工位按自己的口味排序后**截到区间上界**，不是截到 SLOT_CAP。
    slots_out = defaultdict(list)
    for x in candidates:
        for s in x['_slots']:
            slots_out[s].append(x)

    for s in list(slots_out):
        lo, hi = SLOT_RANGE[s]
        arr = slots_out[s]

        # 每个工位有自己的口味 —— 不能直接按 _score 排。
        #
        # 实测踩坑：直接按 _score 排，deepdive 选出的是「论文 + Show HN」，
        # 而 Anthropic IPO、OpenAI Skydive、Perplexity 350 亿估值一条没进。
        # 原因是论文桶的 PAPER_BREAK 加分把论文分数抬到 1.3，压过新闻的 0.78。
        # 但深度稿要的是「能写出我的判断」的大事，不是论文。
        def slot_key(x):
            b = x.get('_bucket')
            t = x.get('title') or ''
            base = x['_score']
            if s == 'deepdive':
                # 深度稿：大事优先（一线厂动作/巨额融资/重大发布），论文次之
                if b == 'vendor':
                    base += 1.2
                elif b == 'biz':
                    base += 0.8
                elif b == 'hn' and BIG_MOVE.search(t):
                    base += 0.7
                elif b == 'paper':
                    base -= 0.5      # 论文有专用的 paper 工位，这里不抢
                if NOISE.search(t):
                    base -= 2.0
                # 自荐帖（Show HN / Ask HN）没有「我的判断」可写，不适合深度稿
                if re.search(r'^(show hn|ask hn)', t, re.I):
                    base -= 1.5
            elif s == 'koubo':
                # 口播：一句话说得清 + 反常识。公告类最好，论文不适合口播
                if b in ('vendor', 'cn', 'biz'):
                    base += 0.9
                elif b == 'paper':
                    base -= 1.0      # 论文没法口播
                if NOISE.search(t):
                    base -= 2.0
                # 「Show HN」这类自荐帖口播价值低
                if re.search(r'^(show hn|ask hn)', t, re.I):
                    base -= 0.6
            elif s == 'zone':
                # 专区：只要模型/仓库，按热度（likes/star）排
                if b != 'repo':
                    base -= 2.0
            elif s == 'paper':
                # 论文工位：只要论文
                if b != 'paper':
                    base -= 2.0
            elif s == 'daily':
                # 日报：要覆盖面广，不要全是一类
                pass
            return -base

        arr = sorted(arr, key=slot_key)
        slots_out[s] = arr[:min(hi, SLOT_CAP)]

    if verbose:
        print('== 甄别 %s ==' % today)
        print('  料池 %d 条 → 候选 %d 条 → 丢弃 %d 条' % (len(items), len(candidates), len(dropped)))
        print()
        print('-- 分桶配额 --')
        for name, cn, quota, _, _ in BUCKETS:
            r = bucket_report.get(name) or {}
            print('  %-10s 配额%-2d 有%-3d 取%-2d  %s' % (
                r.get('cn', cn), r.get('quota', quota), r.get('had', 0),
                r.get('took', 0), (r.get('top') or '')[:42]))
        print()
        print('-- 工位分配（上限 %d）--' % SLOT_CAP)
        for s in ('deepdive', 'koubo', 'zone', 'paper', 'daily'):
            lo, hi = SLOT_RANGE[s]
            n = len(slots_out.get(s) or [])
            flag = '' if lo <= n <= hi else ' ⚠️ 低于下界'
            print('  %-9s %d 条（区间 %d-%d）%s' % (s, n, lo, hi, flag))
        print()
        # 终审三项
        print('-- 终审 --')
        # 只看「真被配额挤掉」的高分料。noise 和 dup 不算配额问题——
        # 第一版把 [noise]、[dup_of] 也计入，报出「38 条 ≥500 分配额定错了」，
        # 实际里面有 3932 分的面试题库清单和一堆判重，纯误报。
        #
        # 2026-12-16 第二轮再修一次：原来只按「≥500 分 + bucket_full」计数，
        # 但配额大于工位容量时，超出的部分**本来就没地方放**——repo 配额 8、
        # zone 上限 8，再给 20 条也一样只发 8 条。把这批算成「配额定错」是假警报。
        # 现在按每个桶的真实容量算：容量 = min(配额, 它所有工位的区间上界之和)。
        # 只有「配额低于真实容量、且高分料被砍」才是真问题。
        BUCKET_BY_NAME = {b[0]: b for b in BUCKETS}
        cap_of = {}
        for name, cn, quota, pred, slots in BUCKETS:
            slot_cap = sum(SLOT_RANGE[s][1] for s in slots)
            cap_of[name] = min(quota, slot_cap)

        high_by_bucket = defaultdict(list)
        for x in dropped:
            reason = str(x.get('reason') or '')
            if not reason.startswith('bucket_full'):
                continue
            if not (isinstance(x.get('points'), int) and x['points'] >= 500):
                continue
            b = reason.split(':', 1)[-1]
            high_by_bucket[b].append(x)

        quota_wrong, at_capacity = [], []
        for b, arr in high_by_bucket.items():
            quota = (BUCKET_BY_NAME.get(b) or (None, None, 0))[2]
            if quota < cap_of.get(b, quota):
                quota_wrong.extend(arr)      # 配额卡在容量之内 = 真砍掉了
            else:
                at_capacity.extend(arr)      # 配额已放到工位容量，再抬也没用

        print('  被配额挤掉的 ≥500 分: %d 条 %s' % (
            len(quota_wrong),
            '⚠️ 配额可能定错了' if len(quota_wrong) > 3 else '✅'))
        if quota_wrong:
            for x in quota_wrong[:5]:
                print('     %5s分 %s [%s]' % (x.get('points'), x['title'][:48], x.get('reason')))
        if at_capacity:
            # 这一项不是告警：配额已经放到工位能装下的最大值，再多的料本来也发不出去。
            print('  工位已满（配额=容量，不属配额问题）: %d 条' % len(at_capacity))
            for x in at_capacity[:3]:
                print('     %5s分 %s [%s]' % (x.get('points'), x['title'][:48], x.get('reason')))
        hn_top = max([x.get('points') or 0 for x in candidates if x.get('_bucket') == 'hn'] or [0])
        print('  HN 桶最高分: %d %s' % (hn_top, '✅' if hn_top >= 200 else '（当天可能真没大事，或抓漏）'))
        over = [s for s in slots_out if len(slots_out[s]) > SLOT_CAP]
        print('  超 8 条的工位: %s' % (over or '✅ 无'))

    if write:
        os.makedirs(BRIEF_DIR, exist_ok=True)
        os.makedirs(SLOT_DIR, exist_ok=True)
        def clean(x):
            return {k: v for k, v in x.items() if not k.startswith('_')
                    or k in ('_score', '_bucket', '_slots')}
        bfp = os.path.join(BRIEF_DIR, today + '.json')
        json.dump({
            'date': today,
            'counts': {'pool': len(items), 'candidates': len(candidates), 'dropped': len(dropped)},
            'by_bucket': bucket_report,
            'candidates': [clean(x) for x in candidates],
            'dropped': [clean(x) for x in dropped],
        }, open(bfp, 'w', encoding='utf-8'), ensure_ascii=False, indent=1)

        sfp = os.path.join(SLOT_DIR, today + '.json')
        json.dump({s: [clean(x) for x in arr] for s, arr in slots_out.items()},
                  open(sfp, 'w', encoding='utf-8'), ensure_ascii=False, indent=1)
        print()
        print('已写入 %s' % bfp)
        print('已写入 %s' % sfp)

    return {
        'candidates': candidates, 'dropped': dropped,
        'slots': dict(slots_out), 'buckets': bucket_report,
    }


def explain(url, date=None):
    """查某条为什么没被选上。"""
    date = date or datetime.now(CST).strftime('%Y-%m-%d')
    fp = os.path.join(BRIEF_DIR, date + '.json')
    if not os.path.exists(fp):
        print('没有 %s 的甄别记录，先跑 triage.py --write' % date)
        return
    j = json.load(open(fp, encoding='utf-8'))
    key = norm_url(url)
    for section in ('candidates', 'dropped'):
        for it in j.get(section) or []:
            if norm_url(it.get('url') or '') == key:
                print('【%s】%s' % ('已选' if section == 'candidates' else '未选', it.get('title')))
                print('  桶: %s' % (it.get('_bucket') or '-'))
                print('  分: %s' % (it.get('_score') or '-'))
                print('  理由: %s' % (it.get('reason') or '入选'))
                return
    print('这条不在当天料池里')


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--write', action='store_true')
    ap.add_argument('--date')
    ap.add_argument('--explain')
    a = ap.parse_args()
    if a.explain:
        explain(a.explain, a.date)
        return
    triage(pool_date=a.date, write=a.write, verbose=True)


if __name__ == '__main__':
    main()
