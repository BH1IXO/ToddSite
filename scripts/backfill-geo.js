#!/usr/bin/env node
// 历史 IP 归属地回填：扫描 data/stats/*.jsonl，把 g 为空的 pv 事件补上归属地。
// 原理：不修改原始行，只在当天文件末尾追加 geofix 事件（和线上逻辑一致），
//      聚合时 aggDay 会把 g 补到该 IP 上，并同步修正城市分布。
//
// 用法：
//   node scripts/backfill-geo.js            # 干跑，只看要补多少
//   node scripts/backfill-geo.js --write    # 真写
//   node scripts/backfill-geo.js --write --days 60
'use strict';
const fs = require('fs');
const path = require('path');
const https = require('https');

const ROOT = path.resolve(__dirname, '..');
const DIR = path.join(ROOT, 'data', 'stats');
const WRITE = process.argv.includes('--write');
const daysArg = process.argv.indexOf('--days');
const DAYS = daysArg > 0 ? parseInt(process.argv[daysArg + 1], 10) || 365 : 365;

function fetchGeo(ip) {
  return new Promise(resolve => {
    const url = 'https://ipwho.is/' + encodeURIComponent(ip) + '?lang=zh-CN&fields=success,country,region,city';
    const req = https.get(url, { timeout: 8000 }, res => {
      let body = '';
      res.setEncoding('utf-8');
      res.on('data', c => { if (body.length < 8192) body += c; });
      res.on('end', () => {
        try {
          const d = JSON.parse(body);
          if (!d || d.success !== true) return resolve(null);
          const city = String(d.city || '').slice(0, 40);
          const region = String(d.region || '').slice(0, 40);
          const country = String(d.country || '').slice(0, 40);
          const label = country === '中国' && (region || city)
            ? [region, city].filter(Boolean).join(' · ')
            : [country, region || city].filter(Boolean).join(' · ');
          resolve({ label: label.slice(0, 60), city, region, country });
        } catch (e) { resolve(null); }
      });
    });
    req.on('timeout', () => { req.destroy(); resolve(null); });
    req.on('error', () => resolve(null));
  });
}

function isPrivate(ip) {
  const net = require('net');
  const v = net.isIP(ip);
  if (v === 0) return true;
  if (v === 4) {
    const p = ip.split('.').map(Number);
    if (p[0] === 10 || p[0] === 127 || p[0] === 0) return true;
    if (p[0] === 169 && p[1] === 254) return true;
    if (p[0] === 172 && p[1] >= 16 && p[1] <= 31) return true;
    if (p[0] === 192 && p[1] === 168) return true;
    if (p[0] === 100 && p[1] >= 64 && p[1] <= 127) return true;
    return false;
  }
  const low = ip.toLowerCase();
  if (low === '::1' || low === '::') return true;
  if (/^f[cd]/.test(low) || /^fe[89ab]/.test(low)) return true;
  return false;
}

(async () => {
  if (!fs.existsSync(DIR)) { console.error('找不到 ' + DIR); process.exit(1); }

  const cutoff = Date.now() - DAYS * 86400e3;
  const files = fs.readdirSync(DIR).filter(f => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(f)).sort();
  console.log(`扫描 ${files.length} 个日文件，范围 ${DAYS} 天，模式=${WRITE ? '写入' : '干跑'}\n`);

  // 第一遍：找出「有 IP 但 g 为空」的 pv 事件，按 ip 去重
  const needIp = new Map(); // ip -> { vids:Set, files:Set, n }
  const alreadyFix = new Map(); // ip -> label（已经补过的）
  const privateIps = new Set();

  for (const f of files) {
    const day = f.slice(0, 10);
    if (new Date(day + 'T00:00:00Z').getTime() < cutoff) continue;
    const txt = fs.readFileSync(path.join(DIR, f), 'utf-8');
    for (const line of txt.split('\n')) {
      if (!line) continue;
      let e; try { e = JSON.parse(line); } catch (x) { continue; }
      if (e.k === 'geofix' && e.ip && e.g) { if (!alreadyFix.has(e.ip)) alreadyFix.set(e.ip, e.g); continue; }
      if (e.k !== 'pv' || !e.ip) continue;
      if (e.g && e.g.trim()) continue;   // 已经有归属地，跳过
      if (privateIps.has(e.ip)) continue;
      if (isPrivate(e.ip)) { privateIps.add(e.ip); continue; }
      let x = needIp.get(e.ip);
      if (!x) { x = { vids: new Set(), files: new Set(), n: 0 }; needIp.set(e.ip, x); }
      x.n++;
      if (e.v) x.vids.add(e.v);
      x.files.add(day);
    }
  }

  console.log(`内网/保留地址（跳过）: ${privateIps.size} 个`);
  console.log(`已经补过的 IP: ${alreadyFix.size} 个`);
  const todo = [...needIp.keys()].filter(ip => !alreadyFix.has(ip));
  console.log(`需要补的 IP: ${todo.length} 个\n`);

  if (!todo.length) { console.log('没有需要补的，收工。'); return; }
  if (privateIps.size) console.log('内网 IP 列表:', [...privateIps].slice(0, 10).join(', '), '\n');

  // 第二遍：逐个查归属地
  const results = [];
  for (let i = 0; i < todo.length; i++) {
    const ip = todo[i];
    const g = await fetchGeo(ip);
    const meta = needIp.get(ip);
    if (g) {
      results.push({ ip, g, meta });
      console.log(`  [${i + 1}/${todo.length}] ${ip.padEnd(18)} → ${g.label}  (${meta.n} 次访问, ${meta.vids.size} 访客)`);
    } else {
      console.log(`  [${i + 1}/${todo.length}] ${ip.padEnd(18)} → 查询失败，跳过`);
    }
    await new Promise(r => setTimeout(r, 700)); // 别把接口刷爆
  }

  console.log(`\n查到 ${results.length} / ${todo.length} 个归属地`);

  if (!WRITE) {
    console.log('\n干跑结束。加 --write 才会真的写入。');
    // 预览城市分布变化
    const dist = {};
    for (const r of results) dist[r.g.label] = (dist[r.g.label] || 0) + r.meta.vids.size;
    console.log('\n预计补上的城市分布（按访客数）:');
    Object.entries(dist).sort((a, b) => b[1] - a[1]).forEach(([k, v]) => console.log(`  ${k}: ${v}`));
    return;
  }

  // 写入：每个 IP 追加到它最近一次出现的那个日文件
  let written = 0;
  for (const r of results) {
    const targetDay = [...r.meta.files].sort().pop();
    const fp = path.join(DIR, targetDay + '.jsonl');
    const vid = [...r.meta.vids][0] || '';
    const row = {
      t: Date.now(), k: 'geofix', v: vid, p: '', r: '',
      ip: r.ip, g: r.g.label,
      gs: { c: r.g.city, r: r.g.region, n: r.g.country },
    };
    fs.appendFileSync(fp, JSON.stringify(row) + '\n');
    written++;
  }
  console.log(`\n✅ 已写入 ${written} 条 geofix 事件`);
  console.log('重启服务后（pm2 restart toddsite）后台就能看到归属地了。');
})();
