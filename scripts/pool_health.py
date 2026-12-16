#!/usr/bin/env python3
"""料池自检（2026-12-16 建）

【为什么需要它】
连续漏了 Skydive（HN 1666 分）、JEPA 论文集群（一天 7 篇）、DeepSeek-v4.1（2324 分），
三次都是主人先发现、我才去查。料池每天安静地产出 5-9 条，从不报错。
问题不在于它偶尔出错，而在于「它失血的时候，没有任何东西会出声」。

这个脚本的职责：每天抓完料之后，用几条硬指标给自己量体温，
只要有一项掉到基线的一半以下，就大声报出来。

用法：
  python3 scripts/pool_health.py                    # 检查今天
  python3 scripts/pool_health.py --date 2026-12-16  # 检查指定日期
  python3 scripts/pool_health.py --json             # 机器可读

退出码：0 健康 / 1 有告警（供 cron 判断）
"""
import os, sys, json, glob, argparse

POOL_DIR = os.path.normpath(os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'data', 'pool'))

# 基线（来自 2026-12-10 ~ 12-16 实测，重构前的真实水位）
# 重构后目标：fetched 应稳定在 300+（HN 163 + arXiv 135 + 中文源 20+）
MIN_FETCHED = 120        # 抓回来的原始条数下限
MIN_PER_SOURCE = {'Hacker News': 15, 'arXiv': 30}   # 关键来源各自的条数下限
MIN_ITEMS = 8            # 最终入池条数下限
MAX_HN_TOP_SHARE = 0.0   # 占位，未用


def load_pool(date):
    p = os.path.join(POOL_DIR, '%s.json' % date)
    if not os.path.exists(p):
        return None, p
    return json.load(open(p, encoding='utf-8')), p


def prev_pools(date, n=7):
    """取该日期之前最近的 n 个料池，用来算滚动基线。"""
    files = sorted(glob.glob(os.path.join(POOL_DIR, '*.json')))
    got = []
    for f in files:
        d = os.path.basename(f)[:10]
        if d >= date:
            continue
        try:
            got.append((d, json.load(open(f, encoding='utf-8'))))
        except Exception:
            pass
    return got[-n:]


def check(date):
    j, path = load_pool(date)
    warns, info = [], {}

    if j is None:
        return {'date': date, 'ok': False, 'fatal': True,
                'warns': ['今天没有料池文件：%s —— 抓料工位根本没跑成' % path],
                'info': {}}

    items = j.get('items') if isinstance(j, dict) else j
    items = items or []
    counts = j.get('counts') or {}

    # ---- 指标 1：抓回来多少条（最重要的失血指标）----
    fetched = counts.get('fetched')
    info['fetched'] = fetched
    if fetched is None:
        # 老格式没有 counts，用 usable+skipped 反推
        fetched = (counts.get('usable') or 0) + (counts.get('skipped') or 0)
        info['fetched_derived'] = fetched
    if fetched is not None and fetched < MIN_FETCHED:
        warns.append('只抓回 %d 条原始素材（下限 %d）—— 抓取通道可能大面积失效'
                     % (fetched, MIN_FETCHED))

    # ---- 指标 2：关键来源各自的条数 ----
    src_cnt = {}
    for it in items:
        s = it.get('source') or '?'
        key = 'Hacker News' if s == 'Hacker News' else ('arXiv' if s.startswith('arXiv') else s)
        src_cnt[key] = src_cnt.get(key, 0) + 1
    info['by_source'] = src_cnt
    for src, floor in MIN_PER_SOURCE.items():
        got = src_cnt.get(src, 0)
        if got < floor:
            warns.append('%s 只进了 %d 条（下限 %d）—— 这个来源今天可能整条断了'
                         % (src, got, floor))

    # ---- 指标 3：最终入池条数 ----
    info['items'] = len(items)
    if len(items) < MIN_ITEMS:
        warns.append('最终入池只有 %d 条（下限 %d）' % (len(items), MIN_ITEMS))

    # ---- 指标 4：和前几天比，是否断崖 ----
    prev = prev_pools(date, 5)
    if prev:
        pv = []
        for d, pj in prev:
            c = (pj.get('counts') or {}) if isinstance(pj, dict) else {}
            f = c.get('fetched')
            if f is None:
                f = (c.get('usable') or 0) + (c.get('skipped') or 0)
            pv.append(f)
        pv = [x for x in pv if x]
        if pv and fetched is not None:
            avg = sum(pv) / len(pv)
            info['prev_avg_fetched'] = round(avg, 1)
            if avg > 0 and fetched < avg * 0.5:
                warns.append('抓取量只有前 %d 天均值的一半以下（今天 %d vs 均值 %.0f）—— 断崖式下跌'
                             % (len(pv), fetched, avg))

    # ---- 指标 5：有没有出现「HN 高分大事」但没进池的情况（事后核对用）----
    # 这条靠的是外部证据：如果今天池子里最高分的 HN 条目 < 200 分，
    # 而当天 HN 实际有 500 分以上的 AI 新闻，说明高分通道出了问题。
    hn = [it for it in items if (it.get('source') == 'Hacker News')]
    if hn:
        top = max((it.get('points') or 0) for it in hn)
        info['hn_top_points'] = top
        if top < 200:
            warns.append('池子里 HN 最高只有 %d 分 —— 今天可能有高分大事没捞到' % top)

    return {'date': date, 'ok': not warns, 'warns': warns, 'info': info}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--date', default=None)
    ap.add_argument('--json', action='store_true')
    a = ap.parse_args()

    import datetime
    date = a.date or datetime.datetime.now(datetime.timezone(datetime.timedelta(hours=8))).strftime('%Y-%m-%d')
    r = check(date)

    if a.json:
        print(json.dumps(r, ensure_ascii=False, indent=1))
    else:
        if r.get('fatal'):
            print('[FATAL] %s' % r['warns'][0])
        elif r['ok']:
            i = r['info']
            print('[OK] %s 料池健康：抓回 %s 条，入池 %s 条，来源 %s'
                  % (date, i.get('fetched', '?'), i.get('items', '?'),
                     json.dumps(i.get('by_source', {}), ensure_ascii=False)))
        else:
            print('[WARN] %s 料池有 %d 项异常：' % (date, len(r['warns'])))
            for w in r['warns']:
                print('  - %s' % w)
            print('  指标：%s' % json.dumps(r['info'], ensure_ascii=False))

    sys.exit(0 if r['ok'] else 1)


if __name__ == '__main__':
    main()
