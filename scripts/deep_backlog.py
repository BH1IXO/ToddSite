#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""深度稿候补队列（backlog）—— 被闸门拦下的条目不再躺在 blocked.jsonl 里烂掉。

## 为什么要有这个东西
2026-12-15 之前的状态：日报写作工位写出 30 字的摘要，深度闸门一句「总字数 34 < 1400」
就把条目扔进 data/drafts/blocked.jsonl，然后谁也不再回头看。结果是一线厂的大事
（OpenAI Astra、OpenAI 解散数学团队、Perplexity 350 亿估值）全部沉在文件里，
线上从 12-10 起基本没有新内容。

## 它做什么
1. `refresh`  —— 读 blocked.jsonl，按「关键实体 + 热度」打分，把够格的条目挪进
                 data/drafts/deep_backlog.json（去重，记录首次拦下的日期和累计次数）
2. `list`     —— 打印今天该写的候补，按分数降序
3. `done SLUG` —— 标记某条已写成稿，从候补里移除（保留在 done 列表里防重复）

## 和 pool_read.py 的关系
pool_read 负责「当天的料池」，本脚本负责「历史上被误杀的料」。
两者共同构成深度稿的选料来源；backlog 的分更高时优先写 backlog。

## 用法
    python3 scripts/deep_backlog.py refresh
    python3 scripts/deep_backlog.py list [--limit 5] [--json]
    python3 scripts/deep_backlog.py done news-2026-12-15-xxx
"""
import json
import os
import re
import sys
from datetime import datetime

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
BLOCKED = os.path.join(ROOT, 'data', 'drafts', 'blocked.jsonl')
BACKLOG = os.path.join(ROOT, 'data', 'drafts', 'deep_backlog.json')

# 与 pool_read.py 的 ENTITY_WEIGHT 保持同口径。这里不 import，
# 是为了让本脚本能独立跑（pool_read 依赖 daily_pipeline）。
ENTITY_WEIGHT = (
    (re.compile(r'openai|gpt-?[456]|gpt-?5\.5|astra|sora|chatgpt', re.I), 3, 'OpenAI'),
    (re.compile(r'英伟达|nvidia|黄仁勋|jensen\s*huang|blackwell|rubin', re.I), 3, '英伟达'),
    (re.compile(r'谷歌|google|deepmind|gemini|tpu', re.I), 3, '谷歌'),
    (re.compile(r'deepseek|深度求索', re.I), 3, 'DeepSeek'),
    (re.compile(r'anthropic|claude', re.I), 3, 'Anthropic'),
    (re.compile(r'meta|llama', re.I), 2, 'Meta'),
    (re.compile(r'perplexity|xai|grok|mistral|qwen|通义|kimi|月之暗面|minimax|智谱|商汤|字节|bytedance|豆包', re.I), 2, '二线/国产'),
    (re.compile(r'amd|intel|tsmc|台积电|摩尔线程|昇腾|寒武纪|华为', re.I), 2, '算力链'),
)
HEAT_WORDS = re.compile(
    r'发布|开源|上线|推出|首发|融资|估值|上市|收购|关停|裁员|起诉|监管|禁令|封禁|'
    r'突破|刷新|登顶|第一|反超|暴跌|暴涨|离职|解散|调查|认罚|判决', re.I)

# 纯口水/纯标题党：即使命中实体也不进候补
NOISE = re.compile(r'^(震惊|重磅|突发|刚刚)|网传|吃瓜|段子', re.I)

MIN_SCORE = 3   # 候补门槛。实体占 2-3 分，所以「Perplexity 估值」这种二线厂 + 热度 = 3 分刚好进


def score(item):
    """标题 + 摘要（blocked 记录里摘要常没有，只有 title）。"""
    text = (item.get('title') or '') + ' ' + (item.get('summary') or '')
    total, hits = 0, []
    for pat, w, label in ENTITY_WEIGHT:
        if pat.search(text):
            total += w
            hits.append(label)
    if hits and HEAT_WORDS.search(text):
        total += 1
        hits.append('大事')
    return total, hits


def load_jsonl(path):
    out = []
    if not os.path.exists(path):
        return out
    with open(path, encoding='utf-8') as f:
        for line in f:
            line = line.strip()
            if not line:
                continue
            try:
                out.append(json.loads(line))
            except json.JSONDecodeError:
                continue
    return out


def load_backlog():
    if not os.path.exists(BACKLOG):
        return {'entries': [], 'done': []}
    with open(BACKLOG, encoding='utf-8') as f:
        d = json.load(f)
    d.setdefault('entries', [])
    d.setdefault('done', [])
    return d


def save_backlog(d):
    os.makedirs(os.path.dirname(BACKLOG), exist_ok=True)
    tmp = BACKLOG + '.tmp'
    with open(tmp, 'w', encoding='utf-8') as f:
        json.dump(d, f, ensure_ascii=False, indent=1)
    os.replace(tmp, BACKLOG)


def key_of(item):
    """去重键：优先 link（同一件事常被不同源报两次，标题会不一样）。"""
    link = (item.get('link') or '').strip()
    if link:
        return 'link:' + re.sub(r'^https?://(www\.)?', '', link).rstrip('/')
    return 'title:' + re.sub(r'\s+', '', (item.get('title') or ''))


def cmd_refresh(args):
    blocked = load_jsonl(BLOCKED)
    d = load_backlog()
    by_key = {key_of(e): e for e in d['entries']}
    done_keys = set(d['done'])
    today = datetime.now().strftime('%Y-%m-%d')
    added, bumped, skipped_done, skipped_low, skipped_noise = 0, 0, 0, 0, 0

    for b in blocked:
        title = (b.get('title') or '').strip()
        if not title:
            continue
        if NOISE.search(title):
            skipped_noise += 1
            continue
        s, hits = score(b)
        if s < MIN_SCORE:
            skipped_low += 1
            continue
        k = key_of(b)
        if k in done_keys:
            skipped_done += 1
            continue
        if k in by_key:
            e = by_key[k]
            e['seen'] = e.get('seen', 1) + 1
            e['lastSeen'] = b.get('at')
            e['score'] = max(e.get('score', 0), s)
            e['hits'] = sorted(set(e.get('hits', []) + hits))
            bumped += 1
        else:
            e = {
                'key': k,
                'title': title,
                'link': b.get('link') or '',
                'chars': b.get('chars') or 0,
                'firstSeen': b.get('at'),
                'lastSeen': b.get('at'),
                'seen': 1,
                'score': s,
                'hits': hits,
            }
            d['entries'].append(e)
            by_key[k] = e
            added += 1

    d['entries'].sort(key=lambda e: (-e.get('score', 0), -(e.get('seen') or 1)))
    d['updatedAt'] = today
    save_backlog(d)
    print('候补队列已刷新：新增 %d · 累计加权重见 %d · 已在 done %d · 分数不足 %d · 噪声 %d'
          % (added, bumped, skipped_done, skipped_low, skipped_noise))
    print('当前候补 %d 条 → %s' % (len(d['entries']), BACKLOG))
    top = d['entries'][:5]
    if top:
        print('\n前 5 条：')
        for e in top:
            print('  %d 分 [%s] %s' % (e['score'], ','.join(e.get('hits') or []), e['title'][:60]))


def cmd_list(args):
    as_json = '--json' in args
    limit = 10
    for i, a in enumerate(args):
        if a == '--limit' and i + 1 < len(args):
            try:
                limit = int(args[i + 1])
            except ValueError:
                pass
        elif a.startswith('--limit='):
            try:
                limit = int(a.split('=', 1)[1])
            except ValueError:
                pass
    d = load_backlog()
    entries = d['entries'][:limit]
    if as_json:
        print(json.dumps(entries, ensure_ascii=False, indent=1))
        return
    if not entries:
        print('候补队列是空的。先跑 refresh，或者今天真的没料。')
        return
    print('待深度化 %d 条（按分数降序，取前 %d）：\n' % (len(d['entries']), len(entries)))
    for i, e in enumerate(entries, 1):
        print('%d. %d 分 [%s]' % (i, e['score'], ','.join(e.get('hits') or [])))
        print('   %s' % e['title'])
        if e.get('link'):
            print('   %s' % e['link'])
        print('   拦下 %d 次 · 首次 %s · 原摘要 %d 字'
              % (e.get('seen', 1), (e.get('firstSeen') or '')[:10], e.get('chars') or 0))
        print()


def cmd_done(args):
    if not args:
        print('用法: deep_backlog.py done <slug 或 key 或 标题片段>', file=sys.stderr)
        sys.exit(2)
    needle = args[0]
    d = load_backlog()
    keep, removed = [], None
    for e in d['entries']:
        if removed is None and (needle == e['key'] or needle in e['key'] or needle in e['title']):
            removed = e
            continue
        keep.append(e)
    if not removed:
        print('没找到匹配 %r 的候补条目' % needle)
        sys.exit(1)
    d['entries'] = keep
    d['done'].append(removed['key'])
    save_backlog(d)
    print('已标记完成并移出候补：%s' % removed['title'][:70])
    print('剩余候补 %d 条' % len(d['entries']))


def main():
    if len(sys.argv) < 2:
        print(__doc__)
        sys.exit(1)
    cmd = sys.argv[1]
    rest = sys.argv[2:]
    if cmd == 'refresh':
        cmd_refresh(rest)
    elif cmd == 'list':
        cmd_list(rest)
    elif cmd == 'done':
        cmd_done(rest)
    else:
        print('未知命令 %r，可选 refresh / list / done' % cmd, file=sys.stderr)
        sys.exit(2)


if __name__ == '__main__':
    main()
