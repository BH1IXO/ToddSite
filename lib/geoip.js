// IP 归属地查询：零依赖，带内存缓存
//
// 为什么要缓存：访客会反复访问，同一个 IP 不该每次打接口。
// 而且 ipwho.is 虽然不限速，但被我们刷爆了对谁都不好。
//
// 缓存策略：
//   - 正面结果缓存 24 小时（城市归属很少变）
//   - 失败结果缓存 10 分钟（网络抖动别立刻重试）
//   - 缓存上限 5000 条，超了先清过期的
//   - 内网 / 保留地址直接返回空，不打接口
'use strict';

const https = require('https');
const net = require('net');

const OK_TTL = 24 * 3600e3;
const FAIL_TTL = 10 * 60e3;
const MAX_ENTRIES = 5000;

// 内网 / 保留地址：查了也没意义
function isPrivate(ip) {
  if (!ip) return true;
  const v = net.isIP(ip);
  if (v === 0) return true;
  if (v === 4) {
    const p = ip.split('.').map(Number);
    if (p[0] === 10) return true;
    if (p[0] === 127) return true;
    if (p[0] === 0) return true;
    if (p[0] === 169 && p[1] === 254) return true;
    if (p[0] === 172 && p[1] >= 16 && p[1] <= 31) return true;
    if (p[0] === 192 && p[1] === 168) return true;
    if (p[0] === 100 && p[1] >= 64 && p[1] <= 127) return true;
    return false;
  }
  const low = ip.toLowerCase();
  if (low === '::1' || low === '::') return true;
  if (/^f[cd]/.test(low)) return true; // fc00::/7 唯一本地地址
  if (/^fe[89ab]/.test(low)) return true; // fe80::/10 链路本地
  return false;
}

function create(opts) {
  opts = opts || {};
  const ttlOk = opts.ttlOk || OK_TTL;
  const ttlFail = opts.ttlFail || FAIL_TTL;
  const timeout = opts.timeout || 5000;
  const cache = new Map(); // ip -> { exp, geo }
  const pending = new Map(); // ip -> Promise，同一个 IP 并发查只打一次

  function put(ip, geo, ttl) {
    if (cache.size >= MAX_ENTRIES) {
      const now = Date.now();
      for (const [k, v] of cache) {
        if (v.exp <= now) cache.delete(k);
        if (cache.size < MAX_ENTRIES * 0.8) break;
      }
      // 还是满就丢最早的
      if (cache.size >= MAX_ENTRIES) {
        const first = cache.keys().next().value;
        if (first) cache.delete(first);
      }
    }
    cache.set(ip, { exp: Date.now() + ttl, geo });
  }

  function fetchGeo(ip) {
    return new Promise(resolve => {
      const url = 'https://ipwho.is/' + encodeURIComponent(ip) + '?lang=zh-CN&fields=success,country,region,city';
      const req = https.get(url, { timeout }, res => {
        let body = '';
        res.setEncoding('utf-8');
        res.on('data', c => { if (body.length < 8192) body += c; });
        res.on('end', () => {
          try {
            const d = JSON.parse(body);
            if (!d || d.success !== true) return resolve({ ok: false, city: '', region: '', country: '' });
            // 国内站点主要看省市，国外访客就显示国家
            const city = String(d.city || '').slice(0, 40);
            const region = String(d.region || '').slice(0, 40);
            const country = String(d.country || '').slice(0, 40);
            const label = country === '中国' && (region || city)
              ? [region, city].filter(Boolean).join(' · ')
              : [country, region || city].filter(Boolean).join(' · ');
            resolve({ ok: true, city, region, country, label: label.slice(0, 60) });
          } catch (e) {
            resolve({ ok: false, city: '', region: '', country: '' });
          }
        });
      });
      req.on('timeout', () => { req.destroy(); resolve({ ok: false, city: '', region: '', country: '' }); });
      req.on('error', () => resolve({ ok: false, city: '', region: '', country: '' }));
    });
  }

  // 同步读缓存（热路径用）——返回 null 表示还没查到
  function peek(ip) {
    const hit = cache.get(ip);
    if (!hit) return null;
    if (hit.exp <= Date.now()) { cache.delete(ip); return null; }
    return hit.geo;
  }

  // 异步取归属地；缓存命中立即返回
  function lookup(ip) {
    if (isPrivate(ip)) return Promise.resolve({ ok: false, city: '', region: '', country: '', label: '内网' });
    const hit = cache.get(ip);
    if (hit && hit.exp > Date.now()) return Promise.resolve(hit.geo);
    if (pending.has(ip)) return pending.get(ip);
    const p = fetchGeo(ip).then(geo => {
      put(ip, geo, geo.ok ? ttlOk : ttlFail);
      pending.delete(ip);
      return geo;
    });
    pending.set(ip, p);
    return p;
  }

  // 后台预热：拿到未知 IP 时不阻塞请求，异步查完下次就有
  function warm(ip) {
    if (isPrivate(ip) || peek(ip)) return;
    lookup(ip).catch(() => {});
  }

  return { lookup, peek, warm, isPrivate, _cache: cache };
}

module.exports = { create, isPrivate };
