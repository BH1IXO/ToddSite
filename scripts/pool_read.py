#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
料池只读工具：给下游任务（口播选题 / 每日简报 / 巡检）看今天抓了什么。
只读 data/pool/<date>.json，不采集、不写文件、不联网。

用法:
  python3 scripts/pool_read.py                 # 今天（北京时间）的料池摘要
  python3 scripts/pool_read.py --json          # 原样输出完整 JSON
  python3 scripts/pool_read.py --date 2026-12-10
  python3 scripts/pool_read.py --filter deep   # 只列适合写深度稿的
  python3 scripts/pool_read.py --filter video  # 只列适合口播的
"""
import sys, os, re, json
from datetime import datetime

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT, 'scripts'))

# 时区等基础件从 daily_pipeline 拿，不重复造
from daily_pipeline import CST, POOL_DIR  # noqa: E402

# ---- 粗筛规则（简单规则，不做模型判断；选择权留给下游）----
DIGIT = re.compile(r'\d')

# deep：来源属于论文 / 技术博客 / 代码托管 / HN
DEEP_SOURCE = re.compile(r'arxiv|blog|github|hacker\s*news|\bhn\b', re.I)
DEEP_URL_HOST = re.compile(r'(^|\.)(arxiv\.org|github\.com)$|blog\.', re.I)
DEEP_MIN_TITLE = 25     # 标题长度 > 25 字（正式标题，不是「AI 又有突破了」）
DEEP_MIN_SUMMARY = 80   # 摘要长度 > 80 字（不是一句话标题党）
DEEP_SCORE_MIN = 3      # 多信号加权，够 3 分才算深度稿素材

# ---- 关键实体 / 热度权重（2026-12-15 加）----
# 起因：Astra 这类大新闻只有 30 字摘要，被「摘要不够长」的信号拉低到 2 分，
# 直接挡在深度稿门外，而一线厂的重大发布恰恰是最该被写的。
# 规则不是放宽字数闸门，而是承认「谁做的」本身就是一个强信号。
ENTITY_WEIGHT = (
    # 一线模型厂 / 芯片厂：单独命中就够格写深度稿（+3）
    (re.compile(r'openai|gpt-?[456]|gpt-?5\.5|astra|sora|chatgpt', re.I), 3, 'OpenAI 系'),
    (re.compile(r'英伟达|nvidia|黄仁勋|jensen\s*huang|blackwell|rubin', re.I), 3, '英伟达系'),
    (re.compile(r'谷歌|google|deepmind|gemini|tpu', re.I), 3, '谷歌系'),
    (re.compile(r'deepseek|深度求索', re.I), 3, 'DeepSeek'),
    (re.compile(r'anthropic|claude', re.I), 3, 'Anthropic 系'),
    (re.compile(r'meta|llama', re.I), 2, 'Meta 系'),
    (re.compile(r'perplexity|xai|grok|mistral|qwen|通义|kimi|月之暗面|minimax|智谱|商汤|字节|bytedance|豆包', re.I), 2, '二线大厂/国产'),
    (re.compile(r'amd|intel|tsmc|台积电|摩尔线程|昇腾|寒武纪|华为', re.I), 2, '算力链'),
)
# 热度词：本身不代表重要，但配合实体命中说明是「大事」而不是边角料
HEAT_WORDS = re.compile(
    r'发布|开源|上线|推出|首发|融资|估值|上市|收购|关停|裁员|起诉|监管|禁令|封禁|'
    r'突破|刷新|登顶|第一|反超|暴跌|暴涨|离职|解散|调查|认罚|判决', re.I)


def entity_score(item):
    """关键实体 + 热度加权。返回 (分数, 命中说明列表)。

    这部分是加分项，不是替代品：来源信号、数字信号照旧算，
    但一线厂的重大动作即使摘要很短也要能被捞进深度稿候选。
    """
    text = title_of(item) + ' ' + summary_of(item)
    total, hits = 0, []
    for pat, w, label in ENTITY_WEIGHT:
        if pat.search(text):
            total += w
            hits.append(label)
    if hits and HEAT_WORDS.search(text):
        total += 1
        hits.append('大事')
    return total, hits

# video：话题性关键词 + 媒体名单
VIDEO_KEYWORDS = ('发布', '开源', '融资', '裁员', '起诉', '监管', '翻车',
                  '暴涨', '暴跌', '首发', '停运', '被收购',
                  '上线', '推出', '降价', '涨价', '开源了', '被曝', '回应',
                  '叫停', '禁止', '封禁', '实测', '对比', '爆了', '刷屏', '翻倍')
VIDEO_MEDIA = re.compile(r'techcrunch|the verge|36氪|量子位|机器之心|infoq|钛媒体|爱范儿|虎嗅', re.I)

# 跳过原因归类（对应 pickup() 里写的理由）
SKIP_BUCKETS = (
    ('分', '分数低于阈值'),
    ('写过', '已写过'),
    ('重复', '重复'),
)


def die(msg, code=2):
    print(msg, file=sys.stderr)
    sys.exit(code)


def parse_args(argv):
    date = None
    as_json = False
    flt = None
    i = 0
    while i < len(argv):
        a = argv[i]
        if a == '--json':
            as_json = True
        elif a == '--date':
            if i + 1 >= len(argv):
                die('--date 要 YYYY-MM-DD')
            date = argv[i + 1]
            i += 1
        elif a.startswith('--date='):
            date = a.split('=', 1)[1]
        elif a == '--filter':
            if i + 1 >= len(argv):
                die('--filter 要 deep 或 video')
            flt = argv[i + 1]
            i += 1
        elif a.startswith('--filter='):
            flt = a.split('=', 1)[1]
        elif a in ('-h', '--help'):
            print(__doc__.strip())
            sys.exit(0)
        else:
            die('未知参数：%s' % a)
        i += 1

    if flt is not None and flt not in ('deep', 'video'):
        die('--filter 只支持 deep 或 video（收到：%s）' % flt)
    if date is None:
        date = datetime.now(CST).strftime('%Y-%m-%d')
    elif not (re.fullmatch(r'\d{4}-\d{2}-\d{2}', date) and _valid(date)):
        die('--date 要 YYYY-MM-DD')
    return date, as_json, flt


def _valid(s):
    try:
        datetime.strptime(s, '%Y-%m-%d')
        return True
    except ValueError:
        return False


def load(date):
    fp = os.path.join(POOL_DIR, date + '.json')
    if not os.path.isfile(fp):
        die('今天还没有料池，先跑 daily_pipeline.py\n（找的是 %s）' % fp, 1)
    try:
        with open(fp, encoding='utf-8') as f:
            return json.load(f)
    except json.JSONDecodeError as e:
        die('料池文件坏了，解析失败：%s\n%s' % (fp, e), 2)
    except Exception as e:
        die('料池读不了：%s\n%s' % (fp, e), 2)


def summary_of(item):
    """摘要在不同源里叫法不同：RSS/arXiv 是 snippet，将来也可能叫 summary。"""
    for k in ('snippet', 'summary', 'description', 'abstract'):
        v = item.get(k)
        if v:
            return str(v)
    return ''


def title_of(item):
    return (item.get('title') or '').strip()


def source_of(item):
    return (item.get('source') or '').strip()


def deep_score(item):
    """深度稿素材打分：多信号加权，避免单一硬门槛误杀（arXiv 标题/摘要常无数字）。

    2026-12-15 起加入关键实体权重：一线厂（OpenAI/英伟达/谷歌/DeepSeek/Anthropic）
    的重大动作单独命中就够格，不再因为日报摘要只有 30 字而被挡在门外。
    """
    t, s = title_of(item), summary_of(item)
    src, url = source_of(item), (item.get('url') or '')
    score = 0
    # 信号1：来自学术/技术博客源（最强信号，单独就够）
    if DEEP_SOURCE.search(src):
        score += 2
    else:
        m = re.match(r'https?://([^/]+)/?', url)
        if m and DEEP_URL_HOST.search(m.group(1)):
            score += 2
    # 信号2：标题够长（有信息量的正式标题，不是「AI 又有突破了」）
    if len(t) > DEEP_MIN_TITLE:
        score += 1
    # 信号3：文本里有数字（有具体数据）
    if DIGIT.search(t + ' ' + s):
        score += 1
    # 信号4：摘要够长（不是一句话标题党）
    if len(s) > DEEP_MIN_SUMMARY:
        score += 1
    # 信号5：关键实体 + 热度（谁做的也是信号，不只是字数和来源）
    e, _ = entity_score(item)
    score += e
    return score


def is_deep(item):
    return deep_score(item) >= DEEP_SCORE_MIN


def is_video(item):
    text = title_of(item) + ' ' + summary_of(item)
    if any(k in text for k in VIDEO_KEYWORDS):
        return True
    return bool(VIDEO_MEDIA.search(source_of(item)))


def skip_bucket(reason):
    r = reason or ''
    for needle, label in SKIP_BUCKETS:
        if needle in r:
            return label
    return r.strip() or '未说明'


def site_status(gap):
    last = (gap or {}).get('lastPostDate') or ''
    if not last:
        return ''
    days = (gap or {}).get('daysSinceLastPost')
    if days is None:
        return '站点状态：最新一篇 %s' % last
    if days == 0:
        return '站点状态：最新一篇 %s（今天）' % last
    return '站点状态：最新一篇 %s（%d 天前）' % (last, days)


def render(data, flt=None):
    items = data.get('items') or []
    skipped = data.get('skipped') or []
    counts = data.get('counts') or {}
    fetched = counts.get('fetched')
    usable = counts.get('usable', len(items))
    nskip = counts.get('skipped', len(skipped))
    date = data.get('date') or ''

    head = '料池 %s · 抓 %s 条 · 可用 %s 条 · 跳过 %s 条' % (
        date, '?' if fetched is None else fetched, usable, nskip)
    lines = [head]

    st = site_status(data.get('gap'))
    if st:
        lines.append(st)

    shown = items
    label = '【可用素材】'
    if flt == 'deep':
        shown = [it for it in items if is_deep(it)]
        label = '【可用素材 · 适合深度稿 %d 条】' % len(shown)
    elif flt == 'video':
        shown = [it for it in items if is_video(it)]
        label = '【可用素材 · 适合口播 %d 条】' % len(shown)

    lines.append('')
    lines.append(label)
    if not shown:
        lines.append('  （没有命中的素材）' if flt else '  （今天没有可用素材）')
    for i, it in enumerate(shown, 1):
        tag = ' · %d分' % deep_score(it) if flt == 'deep' else ''
        lines.append('%d. [%s] — %s%s · %s' % (
            i, title_of(it) or '(无标题)', source_of(it) or '未知来源', tag,
            it.get('url') or ''))

    # 跳过原因分布（--filter 时也照样给，方便判断筛掉了什么）
    dist = {}
    for sk in skipped:
        b = skip_bucket(sk.get('reason'))
        dist[b] = dist.get(b, 0) + 1
    if dist:
        lines.append('')
        lines.append('【跳过原因分布】')
        for reason, n in sorted(dist.items(), key=lambda kv: (-kv[1], kv[0])):
            lines.append('  %s：%d 条' % (reason, n))

    return '\n'.join(lines)


def main():
    date, as_json, flt = parse_args(sys.argv[1:])
    data = load(date)

    if as_json:
        print(json.dumps(data, ensure_ascii=False, indent=1))
        return

    if not isinstance(data, dict):
        die('料池文件格式不对：顶层不是一个对象', 2)
    if 'items' not in data or not isinstance(data.get('items'), list):
        data['items'] = []  # 缺字段当空数组，不崩
    if not isinstance(data.get('skipped'), list):
        data['skipped'] = []

    print(render(data, flt))


if __name__ == '__main__':
    main()
