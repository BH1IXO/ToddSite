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
import sys, os, json, urllib.request, urllib.error
from datetime import datetime, timezone, timedelta

CST = timezone(timedelta(hours=8))
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT, 'scripts'))
DRAFT_DIR = os.path.join(ROOT, 'data', 'drafts')
SITE = 'https://aiucc.cn'

# HN 分数门槛：低于这个数的多是「刚发出来还没人看」，写了也没人关心
HN_MIN_POINTS = 5
# 中文源不看分数，全收（它们本身就是国内 AI 圈已经筛过一轮的）
CN_SOURCES = ('量子位', 'InfoQ')


def http_json(url, timeout=25):
    req = urllib.request.Request(url, headers={'User-Agent': 'aiucc-pipeline/1.0'})
    return json.loads(urllib.request.urlopen(req, timeout=timeout).read().decode('utf-8'))


def fetch_live_posts():
    """拉线上已发布的文章，用来去重。拉不到就退回本地 data/posts。"""
    try:
        arr = http_json(SITE + '/api/posts?tag=all')
        if isinstance(arr, list) and arr:
            return [{'id': x.get('id'), 'title': x.get('title') or '', 'link': x.get('link') or '',
                     'date': x.get('date') or '', 'tag': x.get('tag')} for x in arr]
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
    """这条是不是已经写过了：链接相同，或标题高度相似。"""
    def norm(s):
        return ''.join(ch for ch in (s or '').lower() if ch.isalnum())
    u, t = (item.get('url') or '').strip(), norm(item.get('title'))
    for p in existing:
        if u and p.get('link') and p['link'].strip() == u:
            return p
        pt = norm(p.get('title'))
        if t and pt and (t in pt or pt in t) and min(len(t), len(pt)) >= 12:
            return p
    return None


def collect(days):
    import inference_news as IN
    news, now = IN.collect(days)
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
    print('\n草稿已写入 %s' % fp)
    print('可用 %d 条：' % len(keep))
    for n in keep:
        print('  · [%s] %s' % (n.get('source'), (n.get('title') or '')[:70]))
    if not keep:
        print('  （今天没有值得写的，不凑数）')


if __name__ == '__main__':
    main()
