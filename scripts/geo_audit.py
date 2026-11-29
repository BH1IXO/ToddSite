#!/usr/bin/env python3
"""
GEO 自检：站点的自我诊断（自进化 L2 层）

设计原则：
- 只报告事实，不编数字
- 检查项对应真实可改的东西，不是玄学评分
- 输出 JSON，后台面板和 cron 都能吃

用法:
  python3 scripts/geo_audit.py                    # 查线上
  python3 scripts/geo_audit.py http://127.0.0.1:3000
  python3 scripts/geo_audit.py --json             # 只输出 JSON
"""
import json
import re
import sys
import urllib.request
import urllib.error
from html.parser import HTMLParser

BASE = sys.argv[1] if len(sys.argv) > 1 and sys.argv[1].startswith('http') else 'https://aiucc.cn'
UA = 'Mozilla/5.0 (compatible; GEOAudit/1.0)'


def get(path, timeout=20):
    url = BASE.rstrip('/') + path
    req = urllib.request.Request(url, headers={'User-Agent': UA})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return r.status, r.read().decode('utf-8', 'replace'), dict(r.headers)
    except urllib.error.HTTPError as e:
        return e.code, '', {}
    except Exception as e:
        return 0, str(e), {}


class Text(HTMLParser):
    """抠出可见文字 + 统计结构元素"""

    def __init__(self):
        super().__init__()
        self.skip = 0
        self.text = []
        self.h = []
        self.li = 0
        self.a = []
        self.meta = {}
        self.canonical = None
        self.jsonld = []
        self._in_jsonld = False

    def handle_starttag(self, tag, attrs):
        d = dict(attrs)
        if tag in ('script', 'style', 'noscript'):
            if tag == 'script' and d.get('type') == 'application/ld+json':
                self._in_jsonld = True
                self.jsonld.append('')
            else:
                self.skip += 1
        elif tag in ('h1', 'h2', 'h3'):
            self.h.append(tag)
        elif tag == 'li':
            self.li += 1
        elif tag == 'a' and d.get('href'):
            self.a.append(d['href'])
        elif tag == 'meta':
            k = d.get('property') or d.get('name')
            if k:
                self.meta[k] = d.get('content', '')
        elif tag == 'link' and d.get('rel') == 'canonical':
            self.canonical = d.get('href')

    def handle_endtag(self, tag):
        if tag in ('script', 'style', 'noscript'):
            if self._in_jsonld:
                self._in_jsonld = False
            else:
                self.skip = max(0, self.skip - 1)

    def handle_data(self, data):
        if self._in_jsonld and self.jsonld:
            self.jsonld[-1] += data
        elif self.skip == 0:
            t = data.strip()
            if t:
                self.text.append(t)


def audit():
    out = {'base': BASE, 'checks': [], 'score': 0, 'max': 0}

    def add(key, name, ok, detail, weight=1, fixable=False):
        out['checks'].append({
            'key': key, 'name': name, 'ok': bool(ok),
            'detail': detail, 'weight': weight, 'fixable': fixable,
        })
        out['max'] += weight
        if ok:
            out['score'] += weight

    # ---------- 首页 ----------
    st, home, hdr = get('/')
    add('home.status', '首页可访问', st == 200, f'HTTP {st}', 1)

    p = Text()
    if home:
        p.feed(home)
    body = ' '.join(p.text)
    cn = len(re.findall(r'[\u4e00-\u9fff]', body))

    add('home.ssr_text', '首页有服务端可见正文',
        cn >= 200,
        f'服务端可见中文 {cn} 字（爬虫看到的就是这些；低于 200 说明主要靠 JS 渲染）',
        3, True)

    add('home.h1', '首页有 h1 语义标题',
        'h1' in p.h, f'标题层级: {p.h.count("h1")} 个 h1 / {p.h.count("h2")} 个 h2', 2, True)

    add('home.list', '首页有语义列表',
        p.li >= 3, f'li 元素 {p.li} 个', 1, True)

    # ---------- meta ----------
    add('meta.canonical', '首页有 canonical',
        bool(p.canonical), p.canonical or '缺失', 2, True)

    og_need = ['og:title', 'og:description', 'og:image', 'og:url', 'og:type']
    og_have = [k for k in og_need if p.meta.get(k)]
    add('meta.og', '首页有完整 Open Graph',
        len(og_have) == len(og_need),
        f'{len(og_have)}/{len(og_need)}: ' + ', '.join(og_have), 2, True)

    desc = p.meta.get('description') or p.meta.get('og:description') or ''
    placeholder = ('页面简介', 'lorem', 'TODO', '待填', '示例')
    bad = any(x in desc for x in placeholder)
    add('meta.description', '首页有真实 description',
        len(desc) >= 30 and not bad,
        (f'{len(desc)} 字' + ('（疑似占位符）' if bad else '')) if desc else '缺失',
        2, True)

    oi = p.meta.get('og:image')
    if oi:
        path = re.sub(r'^https?://[^/]+', '', oi) or '/'
        st2, _, _ = get(path)
        add('meta.og_image', 'og:image 真的存在', st2 == 200, f'{oi} → HTTP {st2}', 2, True)
    else:
        add('meta.og_image', 'og:image 真的存在', False, '未配置', 2, True)

    # ---------- JSON-LD ----------
    ld_ok, ld_types = False, []
    for blk in p.jsonld:
        try:
            d = json.loads(blk)
            items = d if isinstance(d, list) else [d]
            for it in items:
                t = it.get('@type')
                if t:
                    ld_types.append(t if isinstance(t, str) else ','.join(t))
            ld_ok = True
        except Exception:
            ld_ok = False
    add('schema.jsonld', '首页有合法 JSON-LD',
        ld_ok and bool(ld_types), f'类型: {", ".join(ld_types) or "无"}', 3, True)
    add('schema.person', '有 Person 结构化数据',
        any('Person' in t for t in ld_types), f'{ld_types}', 2, True)

    # ---------- sitemap ----------
    st, sm, _ = get('/sitemap.xml')
    urls = re.findall(r'<loc>\s*([^<\s]+)\s*</loc>', sm) if sm else []
    add('sitemap.exists', 'sitemap.xml 存在', st == 200, f'HTTP {st}', 3, True)
    add('sitemap.urls', 'sitemap 有实质内容', len(urls) >= 5, f'{len(urls)} 条 URL', 2, True)

    # sitemap 是否覆盖文章
    st_b, blog, _ = get('/blog')
    post_links = set()
    if blog:
        for href in re.findall(r'href=[\'"](/post/[^\'"]+)[\'"]', blog):
            post_links.add(href)
    sm_paths = set(re.sub(r'^https?://[^/]+', '', u) for u in urls)
    if post_links:
        covered = len(post_links & sm_paths)
        add('sitemap.posts', 'sitemap 覆盖博客文章',
            covered >= len(post_links) * 0.9,
            f'{covered}/{len(post_links)} 篇在 sitemap 里', 2, False)

    # ---------- 主要页面 meta ----------
    pages = ['/blog', '/courses', '/inference', '/support']
    missing = []
    for pg in pages:
        st3, h3, _ = get(pg)
        if st3 != 200:
            missing.append(f'{pg}(HTTP {st3})')
            continue
        q = Text()
        q.feed(h3)
        lack = []
        if not q.meta.get('description'):
            lack.append('description')
        if not q.canonical:
            lack.append('canonical')
        if not (q.meta.get('og:title') and q.meta.get('og:image')):
            lack.append('og')
        if lack:
            missing.append(f'{pg}({",".join(lack)})')
    add('pages.meta', '主要页面都有 meta',
        not missing, '缺: ' + '; '.join(missing) if missing else '全部齐备', 2, True)

    # ---------- 内链 ----------
    internal = [a for a in p.a if a.startswith('/') or a.startswith(BASE)]
    add('crawl.internal_links', '首页内链充足',
        len(internal) >= 10, f'{len(internal)} 条内链', 1, True)

    # ---------- robots ----------
    st, rb, _ = get('/robots.txt')
    has_sm = 'sitemap' in (rb or '').lower()
    add('robots.sitemap', 'robots.txt 指向 sitemap',
        st == 200 and has_sm,
        f'HTTP {st}' + ('，含 Sitemap 指令' if has_sm else '，无 Sitemap 指令'),
        2, True)

    out['percent'] = round(out['score'] / out['max'] * 100) if out['max'] else 0
    out['grade'] = ('A' if out['percent'] >= 90 else 'B' if out['percent'] >= 75
                    else 'C' if out['percent'] >= 60 else 'D' if out['percent'] >= 40 else 'F')
    out['failed'] = [c for c in out['checks'] if not c['ok']]
    out['fixable'] = [c['key'] for c in out['failed'] if c['fixable']]
    return out


def main():
    r = audit()
    if '--json' in sys.argv:
        print(json.dumps(r, ensure_ascii=False, indent=2))
        return
    print(f'GEO 自检 · {r["base"]}')
    print(f'得分 {r["score"]}/{r["max"]}  ({r["percent"]}%)  等级 {r["grade"]}\n')
    for c in r['checks']:
        print(f'  {"✓" if c["ok"] else "✗"} {c["name"]:28s} {c["detail"]}')
    if r['failed']:
        print(f'\n缺口 {len(r["failed"])} 项，其中 {len(r["fixable"])} 项可自动修')
    else:
        print('\n全部通过')


if __name__ == '__main__':
    main()
