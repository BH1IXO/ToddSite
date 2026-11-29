'use strict';
// 后台 GEO 自检：调用 scripts/geo_audit.py，把它的 JSON 结果原样返回。
// 只允许审本机（默认）或本站正式地址（?target=live），不接受任意 URL，避免被当成请求转发器。
const { execFile } = require('child_process');
const path = require('path');
const { SITE_URL } = require('./seo');

let running = null; // 同一时刻只跑一次，并发请求共用同一份结果

function run(root, port, target) {
  if (running) return running;
  const live = target === 'live';
  const base = live ? SITE_URL : 'http://127.0.0.1:' + port;
  const script = path.join(root, 'scripts', 'geo_audit.py');
  const env = Object.assign({}, process.env, { PYTHONIOENCODING: 'utf-8' });
  running = new Promise(ok => {
    execFile('python3', ['-I', script, base, '--json'], { timeout: 90000, maxBuffer: 4 * 1024 * 1024, env }, (err, out) => {
      running = null;
      if (err && !out) {
        const miss = err.code === 'ENOENT';
        return ok({ status: miss ? 501 : 500, body: { error: miss ? '服务器上没有 python3，无法运行 GEO 自检' : 'GEO 自检运行失败：' + String(err.message).slice(0, 200) } });
      }
      try {
        const r = JSON.parse(out);
        ok({ status: 200, body: Object.assign({ target: live ? 'live' : 'local', at: new Date().toISOString() }, r) });
      } catch (e) {
        ok({ status: 500, body: { error: 'GEO 自检输出不是合法 JSON' } });
      }
    });
  });
  return running;
}

module.exports = { run };
