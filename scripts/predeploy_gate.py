#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
上线前内容闸门 —— 提交前必须跑，不过不许推。

用途：堵住「博客/课程正文里混进内部选题备注」这类事故。
主人明确要求：只要检出内部备注痕迹，就不许上传，改完再传。

用法：
    python3 /Users/p/Documents/ToddSite/scripts/predeploy_gate.py          # 扫待提交文件
    python3 scripts/predeploy_gate.py --all                                # 扫全部内容
    python3 scripts/predeploy_gate.py --files a.json b.md                  # 指定文件

退出码：0 通过；1 检出违规（不许提交）
"""
import sys, os, re, json, glob

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))

# 一律不许出现在对外内容里的内部备注痕迹
BANNED = [
    # 主人明确三次点名的那条
    "为什么适合口播",
    "适合口播",
    "不适合口播",
    # 同类的内部选题/运营备注
    "选题理由",
    "选题思路",
    "选题备注",
    "热度判断",
    "这条能爆",
    "这条会爆",
    "流量密码",
    "先说结论，这条",       # 「先说结论」本身正常，紧跟"这条"才是备注口吻
    "备注：这条",
    "内部备注",
    "不要发",
    "暂不发布",
    # 讲稿痕迹（书稿正文禁"讲稿"二字）
    "讲稿",
    # 提示语残留（用精确匹配，避免误伤正文里的示例代码）
    "【待补】", "【待定】", "此处插入", "这里放图", "配图建议",
    "<!-- TODO", "<!-- FIXME", "TBD：这条", "暂未定稿",
]

# 正则型规则：更精确的语义特征，避免误伤
BANNED_RE = [
    # 只在正文段落里喊人做事的口吻，才算备注残留
    (re.compile(r"(为什么|为何).{0,6}(适合|不适合).{0,4}口播"), "选题理由残留"),
    (re.compile(r"本篇.{0,8}(选题|角度|热度|流量)"), "选题备注残留"),
    (re.compile(r"(这段|这条|本篇).{0,6}(能爆|会爆|有流量|值得发)"), "运营备注残留"),
    (re.compile(r"^\s*(备注|笔记)[：:].{0,40}$", re.M), "备注行残留"),
]

# 这些路径属于内部笔记，不检查
SKIP_DIRS = {"node_modules", ".git", "logs", ".Archive_2026"}
SKIP_FILES = {"predeploy_gate.py"}

# 只检查对外内容
CHECK_EXT = {".json", ".md", ".html", ".txt", ".js"}


def iter_files(paths):
    for p in paths:
        if os.path.isdir(p):
            for dp, dns, fns in os.walk(p):
                dns[:] = [d for d in dns if d not in SKIP_DIRS]
                for fn in fns:
                    if os.path.splitext(fn)[1] in CHECK_EXT and fn not in SKIP_FILES:
                        yield os.path.join(dp, fn)
        elif os.path.isfile(p):
            yield p


def scan(files):
    hits = []
    for f in files:
        rel = os.path.relpath(f, ROOT)
        if any(s in rel.split(os.sep) for s in SKIP_DIRS):
            continue
        # 闸门自身和提交脚本里的黑名单字面量不算违规
        if os.path.basename(rel) in SKIP_FILES or rel.startswith('scripts' + os.sep):
            continue
        try:
            t = open(f, encoding="utf-8", errors="ignore").read()
        except Exception:
            continue
        for b in BANNED:
            idx = 0
            while True:
                i = t.find(b, idx)
                if i < 0:
                    break
                line = t.count("\n", 0, i) + 1
                snippet = t[max(0, i - 60):i + len(b) + 60].replace("\n", " ")
                hits.append((rel, line, b, snippet))
                idx = i + len(b)
                if len([h for h in hits if h[0] == rel]) > 20:
                    break
        for rx, label in BANNED_RE:
            for m in rx.finditer(t):
                i = m.start()
                line = t.count("\n", 0, i) + 1
                snippet = t[max(0, i - 60):m.end() + 60].replace("\n", " ")
                hits.append((rel, line, label + "｜" + m.group(0)[:30], snippet))
    return hits


def main():
    args = sys.argv[1:]
    if "--all" in args:
        targets = [os.path.join(ROOT, "data"), os.path.join(ROOT, "public"), os.path.join(ROOT, "lib")]
    elif "--files" in args:
        i = args.index("--files")
        targets = args[i + 1:]
    else:
        # 默认扫 data/ 和 public/（对外内容全部所在地）
        targets = [os.path.join(ROOT, "data"), os.path.join(ROOT, "public")]

    files = list(iter_files(targets))
    hits = scan(files)

    if not hits:
        print(f"✅ 内容闸门通过：扫描 {len(files)} 个文件，未发现内部备注痕迹")
        return 0

    print(f"❌ 内容闸门拦截：发现 {len(hits)} 处违规，禁止提交！\n")
    cur = None
    for rel, line, b, snip in hits:
        if rel != cur:
            print(f"\n▌ {rel}")
            cur = rel
        print(f"  L{line}  [{b}]")
        print(f"        ...{snip}...")
    print("\n" + "=" * 60)
    print("改完这些再提交。主人明令：检出即不许上传。")
    return 1


if __name__ == "__main__":
    sys.exit(main())
