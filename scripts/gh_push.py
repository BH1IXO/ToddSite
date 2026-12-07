#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""用 GitHub REST API 提交 ToddSite 改动（github.com 太慢，一律走 api.github.com）。"""
import os, sys, json, base64, urllib.request, urllib.error

REPO = 'BH1IXO/ToddSite'
PAT = open(os.path.expanduser('~/.hermes/scripts/aiucc_secrets/gh_pat.txt')).read().strip()
API = 'https://api.github.com'


def call(method, path, body=None):
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(API + path, data=data, method=method)
    req.add_header('Authorization', 'Bearer ' + PAT)
    req.add_header('Accept', 'application/vnd.github+json')
    req.add_header('X-GitHub-Api-Version', '2022-11-28')
    if data:
        req.add_header('Content-Type', 'application/json')
    try:
        with urllib.request.urlopen(req, timeout=180) as r:
            return json.loads(r.read().decode())
    except urllib.error.HTTPError as e:
        body = e.read().decode()[:600]
        raise SystemExit(f'{method} {path} -> {e.code}: {body}')


def commit(files, message):
    ref = call('GET', f'/repos/{REPO}/git/refs/heads/main')
    parent = ref['object']['sha']
    print('parent', parent, flush=True)

    # 1) 上传 blob
    entries = []
    for repo_path, local in files:
        raw = open(local, 'rb').read()
        blob = call('POST', f'/repos/{REPO}/git/blobs',
                    {'content': base64.b64encode(raw).decode(), 'encoding': 'base64'})
        entries.append({'path': repo_path, 'mode': '100644', 'type': 'blob', 'sha': blob['sha']})
        print(f'  blob {repo_path} {len(raw)//1024}KB', flush=True)

    base_tree = call('GET', f'/repos/{REPO}/git/commits/{parent}')['tree']['sha']
    tree = call('POST', f'/repos/{REPO}/git/trees', {'base_tree': base_tree, 'tree': entries})
    print('tree', tree['sha'], flush=True)

    c = call('POST', f'/repos/{REPO}/git/commits',
             {'message': message, 'tree': tree['sha'], 'parents': [parent]})
    print('commit', c['sha'], flush=True)
    call('PATCH', f'/repos/{REPO}/git/refs/heads/main', {'sha': c['sha'], 'force': False})
    print('PUSHED', c['sha'], flush=True)
    return c['sha']


if __name__ == '__main__':
    root = '/Users/p/Documents/ToddSite'
    files = []
    for line in sys.stdin.read().split('\n'):
        line = line.strip()
        if not line:
            continue
        files.append((line, os.path.join(root, line)))
    print(f'{len(files)} 个文件', flush=True)
    if not files:
        raise SystemExit('⛔ 待推清单为空，什么也没推。检查清单是不是漏传了。')

    # 🔍 漏推检测（12-07 加）：git 里有改动、却没列在待推清单里的文件，明确警告。
    # 本地 git 已有基线提交后，git status 是唯一可信的「改了什么」真相。
    # 漏列 = 静默漏推 = 线上跑旧代码，这个坑踩过两次（lib/pages.js、ingest.js）。
    try:
        import subprocess as _sp
        listed = {f[0] for f in files}
        st = _sp.run(['git', 'status', '--porcelain'], cwd=root,
                     capture_output=True, text=True, timeout=60)
        missed = []
        for ln in st.stdout.split('\n'):
            if not ln.strip():
                continue
            path = ln[3:].strip().strip('"')
            if ' -> ' in path:
                path = path.split(' -> ')[-1]
            if path and path not in listed:
                missed.append(path)
        if missed:
            print('\n⚠️  以下文件有改动但不在本次推送清单里（如果是故意不推可忽略）：', flush=True)
            for m in missed[:20]:
                print('     ' + m, flush=True)
            if len(missed) > 20:
                print(f'     …还有 {len(missed) - 20} 个', flush=True)
            print('', flush=True)
    except Exception as e:
        print(f'（漏推检测跳过：{e}）', flush=True)

    # 🔒 提交前闸门：待提交文件里有内部备注痕迹就拒绝上传（主人硬性要求）
    import subprocess
    gate = subprocess.run(
        ['python3', os.path.join(root, 'scripts', 'predeploy_gate.py'), '--files'] + [f[1] for f in files],
        capture_output=True, text=True)
    print(gate.stdout, flush=True)
    if gate.returncode != 0:
        raise SystemExit('⛔ 内容闸门未通过，已阻止提交。改完再传。')

    commit(files, sys.argv[1] if len(sys.argv) > 1 else 'update')
