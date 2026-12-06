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
HN_QUERIES = ['LLM inference', 'vLLM', 'SGLang', 'KV cache', 'speculative decoding', 'LLM serving', 'quantization inference']
RSS = {'量子位': 'https://www.qbitai.com/feed', 'InfoQ': 'https://www.infoq.cn/feed'}
# 两个中文源是综合科技流，只留 AI 相关；HN 与 arXiv 是按关键词/分类取的，各自有守卫
RSS_GUARD = re.compile(r'(?<![A-Za-z])AI(?![A-Za-z])|大模型|LLM|模型|推理|算力|GPU|芯片|显存|部署|加速|量化|token|智能体|Agent', re.I)
ARX_GUARD = re.compile(r'llm|language model|inference|serving|kv cache|speculative|decoding|quantiz|gpu|throughput|latency|transformer|attention|token', re.I)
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
    ns = {'a': 'http://www.w3.org/2005/Atom'}
    u = 'https://export.arxiv.org/api/query?search_query=cat:cs.DC&sortBy=submittedDate&sortOrder=descending&max_results=60'
    out = []
    for e in ET.fromstring(get(u, 30)).findall('a:entry', ns):
        t = clean(e.findtext('a:title', '', ns))
        s = clean(e.findtext('a:summary', '', ns))
        pub = (e.findtext('a:published', '', ns) or '')[:10]
        link = (e.findtext('a:id', '', ns) or '').strip()
        if t and pub and link and ARX_GUARD.search(t + ' ' + s):
            out.append({'title': t, 'date': pub, 'source': 'arXiv cs.DC', 'url': link, 'snippet': s[:160]})
    return out


def norm(t):
    return ''.join(c for c in t.lower() if c.isalnum())


# 相关性过滤：HN 看标题关键词；arXiv 只看标题且排除纯训练论文；中文源只看标题并剔除会议宣传
HN_KEEP = re.compile(r'inference|vllm|sglang|kv[ -]?cache|speculative|decod|serving|quantiz|llama\.cpp|gguf|tok/s|token|gpu|\bmoe\b|\bmtp\b|latency|throughput|tensorrt|mlx|ollama|engine|trainium|\btpu\b', re.I)
ARX_KEEP = re.compile(r'llm|language model|inference|serving|kv[ -]?cache|speculative|decod|\bmoe\b|mixture-of-experts|quantiz|attention|context parallelism|tensor[- ]core', re.I)
ARX_TRAIN = re.compile(r'training', re.I)
ARX_INF = re.compile(r'inference|serving|decod', re.I)
CN_KEEP = re.compile(r'推理|算力|GPU|显存|昇腾|芯片|TPU|token|部署|加速|量化|集群|vLLM|SGLang|KV|并行|延迟|吞吐', re.I)
CN_JUNK = re.compile(r'确认出席|AICon|大会|峰会|报名|前瞻|直播')
CAPS = {'Hacker News': 18, 'arXiv cs.DC': 10}  # 每个来源最多条数，避免单一来源刷屏


def keep(it):
    s, t = it['source'], it['title']
    if s == 'Hacker News':
        return bool(HN_KEEP.search(t)) and not re.search(r'malware|hidden', t, re.I)
    if s == 'arXiv cs.DC':
        tt = re.sub(r'preserv\w*', ' ', t, flags=re.I)  # Preserving 里含 serving，会误命中
        if re.search(r'alphafold|protein|genom|epidemic', tt, re.I):
            return False
        return bool(ARX_KEEP.search(tt)) and not (ARX_TRAIN.search(tt) and not ARX_INF.search(tt))
    return bool(CN_KEEP.search(t)) and not CN_JUNK.search(t)


def merge(items, start, today):
    seen, out, cnt = set(), [], {}
    for it in sorted(items, key=lambda x: (x.get('points', 0), x['date']), reverse=True):
        k = norm(it['title'])
        if not k or not keep(it) or it['date'] < start or it['date'] > today or k in seen or it['url'] in seen:
            continue
        s = it['source']
        if cnt.get(s, 0) >= CAPS.get(s, 999):
            continue
        cnt[s] = cnt.get(s, 0) + 1
        seen.add(k)
        seen.add(it['url'])
        out.append(it)
    out.sort(key=lambda x: (x['date'], x.get('points', 0)), reverse=True)
    return out


def collect(days=14):
    now = datetime.now(CST)
    since = now - timedelta(days=days)
    jobs = [('Hacker News', partial(fetch_hn, since)), ('量子位', partial(fetch_rss, '量子位', RSS['量子位'])),
            ('InfoQ', partial(fetch_rss, 'InfoQ', RSS['InfoQ'])), ('arXiv cs.DC', fetch_arxiv)]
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
