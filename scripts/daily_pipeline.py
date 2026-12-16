#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
每日资讯流水线：采集 -> 去重 -> 挑料 -> 落草稿

设计原则（重要）：
1. 只采不发。产出是 data/drafts/YYYY-MM-DD.json，人过目后再灌进博客。
   自动发布的成本远高于漏发一天。
2. 已有的不发。跟线上 /api/posts 比对标题和链接，今天已经写过的直接跳过。
3. 挑料有门槛。HN 分数太低的不要（凑数不如不发），中文源优先。
4. 全部失败也要留痕。产出里写明「今天没抓到东西」和原因，
   让网站自己知道「我几天没更新了」——这是自诊断的基础。

用法:
  python3 scripts/daily_pipeline.py              # 采集并落草稿
  python3 scripts/daily_pipeline.py --days 3     # 看最近 3 天
  python3 scripts/daily_pipeline.py --print      # 只打印不写文件
"""
import sys, os, json, re, urllib.request, urllib.error
from datetime import datetime, timezone, timedelta

CST = timezone(timedelta(hours=8))
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT, 'scripts'))
DRAFT_DIR = os.path.join(ROOT, 'data', 'drafts')
POOL_DIR = os.path.join(ROOT, 'data', 'pool')
POOL_VERSION = 1
SITE = 'https://aiucc.cn'

# HN 分数门槛：低于这个数的多是「刚发出来还没人看」，写了也没人关心
HN_MIN_POINTS = 5

# ---- 实体豁免（2026-12-15 加）----
# 起因：Nvidia 开源 SoloSpec 权重那条 HN 只有 2 分，按老规则被「太早期」拦掉，
# 但一线厂的正式开源发布不该按社区热度决定写不写。热度是「有没有人看」，
# 实体是「谁做的」——后者不该被前者一票否决。
EXEMPT_ENTITIES = re.compile(
    r'openai|gpt-?[456]|gpt-?5\.5|astra|sora|chatgpt|'
    r'英伟达|nvidia|黄仁勋|jensen\s*huang|blackwell|rubin|'
    r'谷歌|google|deepmind|gemini|tpu|'
    r'deepseek|深度求索|'
    r'anthropic|claude|'
    r'meta|llama|'
    r'perplexity|xai|grok|mistral|qwen|通义|kimi|月之暗面|minimax|智谱|商汤|字节|bytedance|豆包|'
    r'amd|intel|tsmc|台积电|摩尔线程|昇腾|寒武纪|华为',
    re.I)
# 但要有「动作」才算，纯转述/纯评论不豁免。中英双语都要覆盖——
# 英文源写 open-sources / releases / launches，中文源写 开源 / 发布，缺一半就漏。
EXEMPT_ACTION = re.compile(
    r'发布|开源|上线|推出|首发|融资|估值|上市|收购|关停|裁员|起诉|监管|禁令|封禁|'
    r'突破|刷新|登顶|反超|暴跌|暴涨|离职|解散|调查|认罚|判决|模型|权重|版本|'
    r'open[-\s]?sources?|releas\w+|launch\w+|announc\w+|introduc\w+|unveil\w+|'
    r'ships?\b|debut\w*|acquir\w+|raise[sd]?\b|valuation|release[sd]?\b|weights?|checkpoint',
    re.I)


def entity_exempt(n):
    """一线厂的正式动作，即使 HN 分数低也不按「太早期」跳过。"""
    text = (n.get('title') or '') + ' ' + (n.get('summary') or '')
    return bool(EXEMPT_ENTITIES.search(text) and EXEMPT_ACTION.search(text))
# 中文源不看分数，全收（它们本身就是国内 AI 圈已经筛过一轮的）
CN_SOURCES = ('量子位', 'InfoQ')
# 列表接口不带 link，最近多少篇补抓详情做链接去重
LINK_BACKFILL = 40


def http_json(url, timeout=25):
    req = urllib.request.Request(url, headers={'User-Agent': 'aiucc-pipeline/1.0'})
    return json.loads(urllib.request.urlopen(req, timeout=timeout).read().decode('utf-8'))


def fetch_live_posts():
    """拉线上已发布的文章，用来去重。拉不到就退回本地 data/posts。"""
    try:
        arr = http_json(SITE + '/api/posts?tag=all')
        if isinstance(arr, list) and arr:
            posts = [{'id': x.get('id'), 'title': x.get('title') or '', 'link': x.get('link') or '',
                      'date': x.get('date') or '', 'tag': x.get('tag')} for x in arr]
            # 列表接口不返回 link，链接去重会失效；最近 N 篇补抓详情拿 link
            posts.sort(key=lambda p: p.get('date') or '', reverse=True)
            for p in posts[:LINK_BACKFILL]:
                if p['link'] or not p.get('id'):
                    continue
                try:
                    d = http_json(SITE + '/api/posts/' + p['id'])
                    p['link'] = (d or {}).get('link') or ''
                except Exception:
                    pass
            return posts
    except Exception as e:
        print('[warn] 拉线上文章失败: %s' % e, file=sys.stderr)
    # 兜底：本地
    out = []
    pdir = os.path.join(ROOT, 'data', 'posts')
    if os.path.isdir(pdir):
        for f in os.listdir(pdir):
            if not f.endswith('.json'):
                continue
            try:
                p = json.load(open(os.path.join(pdir, f), encoding='utf-8'))
                out.append({'id': p.get('id'), 'title': p.get('title') or '', 'link': p.get('link') or '',
                            'date': p.get('date') or '', 'tag': p.get('tag')})
            except Exception:
                pass
    return out


def already_written(item, existing):
    """这条是不是已经写过了：链接相同，或标题高度相似。
    注意：中文源（量子位/InfoQ）是转述，url 是转载页、线上存的是原始出处，
    所以链接永远对不上；这类靠「标题里的核心实体」判定。"""
    def norm(s):
        return ''.join(ch for ch in (s or '').lower() if ch.isalnum())
    u, t = (item.get('url') or '').strip(), norm(item.get('title'))
    # 强特征实体：名字/型号/关键词，命中 2 个以上就认为是同一件事
    keys = entity_keys(item.get('title'))
    for p in existing:
        if u and p.get('link') and p['link'].strip() == u:
            return p
        pt = norm(p.get('title'))
        if t and pt and (t in pt or pt in t) and min(len(t), len(pt)) >= 12:
            return p
        if keys:
            hit = keys & entity_keys(p.get('title'))
            if len(hit) >= 2:
                return p
    return None


# 标题里能当"同一件事"判据的实体词
_ENTITIES = ('deepseek', 'claude', 'gpt', 'gemini', 'llama', 'qwen', 'kimi', 'minimax',
             'transformer', 'loop', '循环', 'kv', '预训练', 'pretrain', 'loss', 'mfu',
             'triton', 'cuda', 'gpu', 'blackwell', 'h100', 'h200', 'gb200', 'b200',
             'flops', 'flash', 'moe', 'rsi', '对齐', '推理', '微调', '蒸馏', '量化',
             'anthropic', 'openai', 'meta', 'nvidia', '英伟达', '字节', '阿里', '腾讯')


def entity_keys(title):
    s = (title or '').lower()
    return {k for k in _ENTITIES if k in s}


def collect(days):
    """抓料 —— 走 fetch_all（六个面一起抓）。

    2026-12-16 改：原来走 inference_news.collect()（HN 7 组查询 + arXiv 只 cs.DC
    + 2 个中文 RSS，实测一天只抓回 15 条）。现在走 fetch_all，15 个来源、
    一天 359 条。fetch_all 是唯一抓料入口，所有工位共用它写的料池。
    """
    import fetch_all as FA
    hours = max(24, int(days) * 24)
    items = FA.fetch_all(hours=hours)
    now = datetime.now(CST)
    # 字段对齐老接口：daily_pipeline 下游要 source/points/title/url/summary/date
    news = []
    for it in items:
        news.append({
            'title': it.get('title') or '',
            'url': it.get('url') or '',
            'source': it.get('source') or '',
            'points': it.get('points'),
            'summary': it.get('summary') or '',
            'date': it.get('date') or '',
            'face': it.get('face') or '',
        })
    return news, now


def pickup(news, existing):
    """挑料：分「能用」和「跳过」两拨，每条都记理由，凑数不如不发。"""
    keep, skip = [], []
    for n in news:
        src = n.get('source', '')
        pts = n.get('points')
        reason = ''
        if already_written(n, existing):
            reason = '已经写过'
        elif src not in CN_SOURCES and isinstance(pts, int) and pts < HN_MIN_POINTS:
            if entity_exempt(n):
                reason = ''   # 一线厂的正式动作，热度低也照收（2026-12-15）
            else:
                reason = 'Hacker News 只有 %d 分，太早期' % pts
        if reason:
            skip.append({'title': n.get('title'), 'source': src, 'date': n.get('date'),
                         'url': n.get('url'), 'points': pts, 'reason': reason})
        else:
            keep.append(n)
    return keep, skip


def gap_report(existing, today):
    """自诊断：上一次更新是哪天，空了几天。网站得知道自己停更了。"""
    dates = sorted({p.get('date') for p in existing if p.get('date')}, reverse=True)
    last = dates[0] if dates else ''
    gap = None
    if last:
        try:
            d1 = datetime.strptime(last, '%Y-%m-%d').replace(tzinfo=CST)
            d2 = datetime.strptime(today, '%Y-%m-%d').replace(tzinfo=CST)
            gap = (d2 - d1).days
        except Exception:
            pass
    return {'lastPostDate': last, 'daysSinceLastPost': gap,
            'stale': gap is not None and gap > 1}


def write_pool(draft):
    """料池落盘：draft 原样复制一份到 data/pool/<date>.json，另加 poolVersion / writtenAt。
    下游（口播选题、每日简报）读这里，不必各自再抓一遍料。
    只追加这一份，draft 的格式与写入逻辑保持不变。"""
    os.makedirs(POOL_DIR, exist_ok=True)
    pool = dict(draft)
    pool['poolVersion'] = POOL_VERSION
    pool['writtenAt'] = datetime.now(CST).isoformat()
    fp = os.path.join(POOL_DIR, draft['date'] + '.json')
    tmp = fp + '.tmp'
    with open(tmp, 'w', encoding='utf-8') as f:
        json.dump(pool, f, ensure_ascii=False, indent=1)
    os.replace(tmp, fp)
    return fp


def main():
    days = int(sys.argv[sys.argv.index('--days') + 1]) if '--days' in sys.argv else 2
    print_only = '--print' in sys.argv
    now = datetime.now(CST)
    today = now.strftime('%Y-%m-%d')

    print('== 采集（最近 %d 天）==' % days, file=sys.stderr)
    news, _ = collect(days)
    print('   抓到 %d 条' % len(news), file=sys.stderr)

    print('== 去重 ==', file=sys.stderr)
    existing = fetch_live_posts()
    print('   线上已有 %d 篇' % len(existing), file=sys.stderr)

    keep, skip = pickup(news, existing)
    print('   可用 %d 条，跳过 %d 条' % (len(keep), len(skip)), file=sys.stderr)

    gap = gap_report(existing, today)
    if gap['stale']:
        print('   [注意] 距上次更新已 %s 天（最后 %s）' % (gap['daysSinceLastPost'], gap['lastPostDate']), file=sys.stderr)

    draft = {
        'date': today,
        'generatedAt': now.isoformat(),
        'windowDays': days,
        'counts': {'fetched': len(news), 'usable': len(keep), 'skipped': len(skip)},
        'gap': gap,
        'items': keep,
        'skipped': skip,
        'note': ('今天没抓到可用的料。' if not keep else ''),
    }

    if print_only:
        print(json.dumps(draft, ensure_ascii=False, indent=1))
        return

    os.makedirs(DRAFT_DIR, exist_ok=True)
    fp = os.path.join(DRAFT_DIR, today + '.json')
    tmp = fp + '.tmp'
    with open(tmp, 'w', encoding='utf-8') as f:
        json.dump(draft, f, ensure_ascii=False, indent=1)
    os.replace(tmp, fp)
    pool_fp = write_pool(draft)
    print('\n草稿已写入 %s' % fp)
    print('料池已写入 %s' % pool_fp)
    print('可用 %d 条：' % len(keep))
    for n in keep:
        print('  · [%s] %s' % (n.get('source'), (n.get('title') or '')[:70]))
    if not keep:
        print('  （今天没有值得写的，不凑数）')

    # 抓完立刻自检（2026-12-16 加）
    # 原因：连续三次漏掉大事（Skydive 1666 分 / JEPA 集群 / DeepSeek-v4.1 2324 分），
    # 每次都是主人先发现。抓料不出错的时候没人管，失血的时候也没人喊——
    # 那就让它在写完料池的那一刻自己量一次体温。
    try:
        import subprocess, sys as _sys
        hfp = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'pool_health.py')
        r = subprocess.run([_sys.executable, hfp, '--date', today], capture_output=True, text=True)
        print('\n---- 料池自检 ----')
        print((r.stdout or '').strip())
        if r.returncode != 0:
            print('!! 自检未通过，今天这份料可能不全，别当成全部。')
    except Exception as e:
        print('[warn] 自检没跑起来: %s' % e)


if __name__ == '__main__':
    main()
