#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""FDE 专区案例采集：腾讯云 ADP 博客 + 海外一手源 -> 候选清单

设计原则（主人定的规矩）：
  - 只收能查到原文的。抓不到原文的，一律不进候选。
  - 脚本只负责「抓 + 粗筛 + 取正文」，不负责下判断、不写文案。
    判断「这条算不算 FDE 案例」由 cron 里的 agent 做，脚本不越界。
  - 不估算、不编数字。抓到的原文原样带出来，agent 只能引用原文里有的。

用法:
  python3 scripts/fde_scout.py               # 打印候选，不改任何文件
  python3 scripts/fde_scout.py --json        # 输出 JSON（给 cron 用）
  python3 scripts/fde_scout.py --days 30     # 只看近 30 天的

输出结构:
  {
    "generated": "2026-12-05T01:20:00+08:00",
    "sources": [{"name": "...", "ok": true, "found": 9, "error": null}],
    "candidates": [
      {"source":"腾讯云 ADP 博客", "level":"A", "title":"...", "url":"...",
       "date":"2026-12-03", "summary":"...", "body_excerpt":"...",
       "has_fde_keyword": true, "slug":"..."}
    ],
    "known_urls_count": 19
  }
"""
import sys, os, json, re, time, argparse, urllib.request, urllib.error
from datetime import datetime, timezone, timedelta

CST = timezone(timedelta(hours=8))
UA = ('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 '
      '(KHTML, like Gecko) Chrome/130.0 Safari/537.36')
HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.normpath(os.path.join(HERE, '..'))
FDE_JSON = os.path.join(ROOT, 'data', 'fde.json')

ADP_BASE = 'https://adp.tencent.com'
ADP_LIST = ADP_BASE + '/zh/blog'
ADP_SITEMAP = ADP_BASE + '/sitemap.xml'

# FDE 相关的关键词：标题/摘要命中任何一个，就认为值得 agent 看一眼
FDE_KW = re.compile(
    r'FDE|前沿部署|部署工程师|field engineer|forward.deployed|'
    r'交付工程|驻场|现场工程|解决方案工程|客户成功工程|'
    r'AI\s*落地|智能体交付|场景落地|最后一公里|最后一公里|'
    r'agent\s*交付|POC|概念验证|落地实施', re.I)

# 明显无关的（产品版本更新、纯模型发布）——降低 agent 的阅读负担
NOISE = re.compile(
    r'更新：|release\s*notes|版本更新|发布说明|'
    r'接入腾讯云 ADP$|已接入|上线通知|价格调整|'
    r'限额|配额调整|维护通知|故障|下线通知', re.I)


def fetch(url, timeout=25, accept='text/html'):
    req = urllib.request.Request(url, headers={
        'User-Agent': UA,
        'Accept': accept,
        'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
    })
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return r.read().decode('utf-8', 'ignore')


def next_data(html):
    """从 Next.js 页面里抠出 __NEXT_DATA__ 的 JSON"""
    m = re.search(r'id="__NEXT_DATA__"[^>]*>(.*?)</script>', html, re.S)
    if not m:
        return None
    try:
        return json.loads(m.group(1))
    except Exception:
        return None


def adp_sitemap():
    """腾讯云 ADP 博客全量：从 sitemap 拿所有文章 URL + 最后修改日期

    这是主通道。列表页只渲染最新 9 篇，sitemap 有全部 61 篇，
    而且能拿到 lastmod，比翻页靠谱得多。
    只有 URL 和日期，标题/摘要要进详情页才有（由 adp_body 补）。
    """
    out = []
    try:
        h = fetch(ADP_SITEMAP, accept='application/xml,text/xml')
        pairs = re.findall(r'<loc>([^<]+)</loc>\s*<lastmod>([^<]*)</lastmod>', h)
        for u, d in pairs:
            if '/zh/blog/' not in u:
                continue
            slug = u.rstrip('/').split('/zh/blog/')[-1]
            if not slug:
                continue
            out.append({
                'source': '腾讯云 ADP 博客',
                'level': 'A',
                'title': '',            # 待详情页补
                'url': u,
                'slug': slug,
                'date': (d or '')[:10],
                'summary': '',
                'body_excerpt': '',
                'category': '',
            })
    except Exception as e:
        return out, f'{type(e).__name__}: {e}'
    return out, None


def adp_list():
    """腾讯云 ADP 博客列表（备用通道，sitemap 挂了才用）

    只渲染最新 9 篇，够覆盖每天的新增。
    """
    out = []
    try:
        h = fetch(ADP_LIST)
        d = next_data(h)
        if not d:
            return out, '页面结构变了，没找到 __NEXT_DATA__'
        pp = d['props']['pageProps']
        for a in (pp.get('articles') or []):
            slug = a.get('canonical_slug') or ''
            if not slug:
                continue
            ts = a.get('publish_date') or a.get('created_at') or 0
            try:
                dt = datetime.fromtimestamp(int(ts), CST).strftime('%Y-%m-%d')
            except Exception:
                dt = ''
            title = (a.get('title') or a.get('name') or '').strip()
            desc = (a.get('description') or '').strip()
            out.append({
                'source': '腾讯云 ADP 博客',
                'level': 'A',
                'title': title,
                'url': f'{ADP_BASE}/zh/blog/{slug}',
                'slug': slug,
                'date': dt,
                'summary': desc,
                'body_excerpt': '',
                'category': a.get('category') or '',
            })
    except Exception as e:
        return out, f'{type(e).__name__}: {e}'
    return out, None


def adp_body(url):
    """取腾讯云 ADP 某篇文章的正文纯文本 + 元信息

    返回 (正文纯文本, {'title':..., 'date':..., 'author':...})
    抓不到就返回 ('', {})，绝不抛异常打断整个采集。
    """
    meta = {}
    try:
        h = fetch(url)
        d = next_data(h)
        if not d:
            return '', meta
        bd = d['props']['pageProps'].get('blogData') or {}
        meta['title'] = (bd.get('title') or bd.get('name') or '').strip()
        meta['author'] = (bd.get('author') or '').strip()
        ts = bd.get('created_at') or 0
        try:
            meta['date'] = datetime.fromtimestamp(int(ts), CST).strftime('%Y-%m-%d')
        except Exception:
            meta['date'] = ''
        content = bd.get('content') or []
        chunks = []
        if isinstance(content, list):
            for blk in content:
                if isinstance(blk, dict):
                    c = blk.get('content')
                    if isinstance(c, dict):
                        chunks.append(c.get('body') or '')
                    elif isinstance(c, str):
                        chunks.append(c)
                elif isinstance(blk, str):
                    chunks.append(blk)
        elif isinstance(content, str):
            chunks.append(content)
        txt = '\n'.join(chunks)
        txt = re.sub(r'!\[[^\]]*\]\([^)]*\)', '', txt)      # 去图片
        txt = re.sub(r'\[([^\]]*)\]\([^)]*\)', r'\1', txt)  # 链接留文字
        txt = re.sub(r'\n{3,}', '\n\n', txt)
        return txt.strip(), meta
    except Exception:
        return '', meta


def github_fde_guide():
    """GitHub《FDE 指南》最近的提交：作为「有新版可复核」的信号

    ⚠️ 这本书整本只有一个 repo URL，而 data/fde.json 里已经有好几条 src
    指向它。所以这个源不能用 url 去重（会被全部滤掉），改用「提交 SHA」
    判断是否有新提交，并把 sha 写进候选里让 agent 自己判断。
    """
    out = []
    try:
        url = ('https://api.github.com/repos/xdash/'
               'FDE-the-Guidance-Book-of-Forward-Deployed-Engineer/commits?per_page=5')
        d = json.loads(fetch(url, accept='application/vnd.github+json'))
        for c in d:
            msg = (c.get('commit', {}).get('message') or '').split('\n')[0].strip()
            date = (c.get('commit', {}).get('author', {}).get('date') or '')[:10]
            sha = (c.get('sha') or '')[:8]
            if not msg:
                continue
            out.append({
                'source': 'GitHub《FDE 指南》',
                'level': 'A',
                'title': f'《FDE 指南》更新：{msg[:60]}',
                'url': 'https://github.com/xdash/FDE-the-Guidance-Book-of-Forward-Deployed-Engineer',
                'slug': '',
                'sha': sha,
                'date': date,
                'summary': msg,
                'body_excerpt': '',
                'category': 'method',
                'dedupe_by': 'sha',      # 这一条按 sha 去重，不按 url
            })
    except Exception as e:
        return out, f'{type(e).__name__}: {e}'
    return out, None


def load_known():
    """已经收录过的 url，避免重复"""
    try:
        d = json.load(open(FDE_JSON, encoding='utf-8'))
    except Exception:
        return set()
    urls = set()
    for sec in ('domestic', 'overseas', 'method'):
        for x in (d.get(sec) or []):
            u = (x.get('src') or '').strip()
            if u:
                urls.add(u.rstrip('/'))
    return urls


STATE_PATH = os.path.join(ROOT, 'data', 'fde_seen.json')


def load_known_sha():
    """已经处理过的 GitHub 提交 sha（存在 data/fde_seen.json）"""
    try:
        d = json.load(open(STATE_PATH, encoding='utf-8'))
        return set(d.get('commits') or [])
    except Exception:
        return set()


def save_seen_sha(shas):
    """把处理过的 sha 记下来。保留最近 200 个，别无限涨。"""
    old = load_known_sha()
    merged = list(dict.fromkeys(list(shas) + sorted(old)))[:200]
    try:
        os.makedirs(os.path.dirname(STATE_PATH), exist_ok=True)
        json.dump({'commits': merged,
                   'updated': datetime.now(CST).isoformat(timespec='seconds')},
                  open(STATE_PATH, 'w', encoding='utf-8'), ensure_ascii=False, indent=2)
    except Exception as e:
        print(f'⚠️ 写 {STATE_PATH} 失败: {e}', file=sys.stderr)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--json', action='store_true', help='输出 JSON')
    ap.add_argument('--days', type=int, default=45, help='只看近 N 天的（默认 45）')
    ap.add_argument('--no-body', action='store_true', help='不抓正文（快，但 agent 看不到细节）')
    ap.add_argument('--mark-seen', action='store_true',
                    help='把本次 GitHub 候选的 sha 记为已处理（cron 收工后调用，防重复打扰）')
    a = ap.parse_args()

    cutoff = (datetime.now(CST) - timedelta(days=a.days)).strftime('%Y-%m-%d')
    known = load_known()
    sources, cands = [], []

    # 1) 腾讯云 ADP 博客：优先 sitemap（全量 61 篇），失败退回列表页（最新 9 篇）
    rows, err = adp_sitemap()
    chan = 'sitemap'
    if err or not rows:
        rows2, err2 = adp_list()
        if rows2:
            rows, err, chan = rows2, err2, '列表页'
    sources.append({'name': f'腾讯云 ADP 博客({chan})', 'ok': err is None,
                    'found': len(rows), 'error': err})
    for r in rows:
        if r['date'] and r['date'] < cutoff:
            continue
        if r['url'].rstrip('/') in known:
            continue
        cands.append(r)

    # 2) GitHub FDE 指南（按 sha 去重，不按 url）
    rows, err = github_fde_guide()
    sources.append({'name': 'GitHub《FDE 指南》', 'ok': err is None, 'found': len(rows), 'error': err})
    known_sha = load_known_sha()
    for r in rows:
        if r['date'] and r['date'] < cutoff:
            continue
        if r.get('sha') and r['sha'] in known_sha:
            continue
        cands.append(r)

    # 3) 补标题 + 打标签 + 抓正文
    #
    # sitemap 通道来的条目只有 slug，没标题没摘要。slug 本身信息量就不小
    # （why-fde-matters / hotel-ai-agent-practice / retail-ai-assistant），
    # 所以先用 slug 粗筛一遍：明显是版本发布、纯产品更新的直接跳过，
    # 别为了它们去抓 60 个详情页。
    SLUG_NOISE = re.compile(
        r'release-notes|model-launch|hunyuan-hy4|deepseek|glm-5|step-5|'
        r'preview-support|plugin|-support$|users-adp-agent-tutorial', re.I)

    out = []
    for c in cands:
        slug = c.get('slug') or ''
        # 没有标题 = 来自 sitemap，先用 slug 粗筛
        if not c['title'] and slug:
            if SLUG_NOISE.search(slug):
                continue
            # slug 里带实践/案例/FDE/方案 这类词的，优先抓
            slug_hint = re.search(
                r'fde|practice|case|solution|why-|gaps|delivery|deploy|'
                r'enterprise|agents?-practice|methodology|implement', slug, re.I)
            if not slug_hint:
                continue
        blob = f"{c['title']} {c['summary']} {slug}"
        c['has_fde_keyword'] = bool(FDE_KW.search(blob))
        c['looks_noise'] = bool(NOISE.search(c['title']))

        # 抓正文：顺带把标题补上（sitemap 通道只有 slug）
        if c['source'].startswith('腾讯云 ADP') and slug and not a.no_body:
            body, meta = adp_body(c['url'])
            if meta.get('title') and not c['title']:
                c['title'] = meta['title']
            if meta.get('date') and not c['date']:
                c['date'] = meta['date'][:10]
            c['body_excerpt'] = body[:3000]
            c['body_len'] = len(body)
            if not c['summary'] and body:
                c['summary'] = body[:160].replace('\n', ' ')
            # 正文里再判一次关键词（标题没提但正文讲了 FDE 的，也算）
            if not c['has_fde_keyword'] and FDE_KW.search(f"{c['title']} {body}"):
                c['has_fde_keyword'] = True

        if not c['title']:
            continue          # 标题都没拿到，没法核对，直接丢
        out.append(c)

    # 只留「像 FDE 的」和「不吵的」，按日期倒序
    keep = [c for c in out if c['has_fde_keyword'] or not c['looks_noise']]
    keep.sort(key=lambda x: x['date'] or '', reverse=True)

    result = {
        'generated': datetime.now(CST).isoformat(timespec='seconds'),
        'sources': sources,
        'candidates': keep,
        'known_urls_count': len(known),
    }

    if a.json:
        if a.mark_seen:
            shas = [c['sha'] for c in keep if c.get('sha')]
            if shas:
                save_seen_sha(shas)
        print(json.dumps(result, ensure_ascii=False, indent=2))
        return 0

    print(f"采集时间 {result['generated']}")
    for s in sources:
        mark = '✅' if s['ok'] else '❌'
        print(f"  {mark} {s['name']}: {s['found']} 条" + (f" ({s['error']})" if s['error'] else ''))
    print(f"  已收录 {len(known)} 条原文链接，本次候选 {len(keep)} 条\n")
    for i, c in enumerate(keep, 1):
        tag = '🎯' if c['has_fde_keyword'] else '  '
        print(f"{tag} [{i}] {c['date']} | {c['source']}")
        print(f"      {c['title'][:70]}")
        print(f"      {c['url']}")
        if c.get('body_len'):
            print(f"      正文 {c['body_len']} 字")
        print()
    if not keep:
        print('  （本次没有新候选。这是正常的——FDE 不是天天有新案例。）')
    return 0


if __name__ == '__main__':
    sys.exit(main())
