// 课程讲次页端到端测试：起一个真实的 server.js（随机密码、随机端口、临时读者名单），走 HTTP 验证。
// 重点：没留邮箱时，锁住的节一个字都不能出现在页面里；留了邮箱，20 讲全文都能读。
// 用法：node test/course.test.js
'use strict';
const assert = require('assert'), fs = require('fs'), os = require('os'), path = require('path'), crypto = require('crypto'), net = require('net');
const { spawn } = require('child_process');
const ROOT = path.join(__dirname, '..'), SERVER = path.join(ROOT, 'server.js');
const DATA = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'course-vibe-coding.json'), 'utf-8'));
const sleep = ms => new Promise(r => setTimeout(r, ms));
const freePort = () => new Promise(ok => { const s = net.createServer().listen(0, () => { const p = s.address().port; s.close(() => ok(p)); }); });
const text = h => String(h || '').replace(/<[^>]+>/g, '\n').split('\n').map(s => s.trim()).filter(s => s.length >= 12);

(async () => {
  const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'course-e2e-')), PORT = await freePort();
  const srv = spawn(process.execPath, [SERVER], {
    env: Object.assign({}, process.env, { ADMIN_PASSWORD: crypto.randomBytes(16).toString('hex'), PORT: String(PORT), COURSE_READERS_FILE: path.join(TMP, 'readers.jsonl'), COURSE_SECRET_FILE: path.join(TMP, 'secret'), LOGIN_LOG_FILE: path.join(TMP, 'login.log') }),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = ''; srv.stdout.on('data', d => out += d); srv.stderr.on('data', d => out += d);
  const B = 'http://127.0.0.1:' + PORT;
  const get = async (p, cookie) => { const r = await fetch(B + p, { headers: cookie ? { Cookie: cookie } : {}, redirect: 'manual' }); return { status: r.status, headers: r.headers, body: await r.text() }; };
  try {
    for (let i = 0; i < 50 && !out.includes('localhost:' + PORT); i++) await sleep(100);
    assert.strictEqual(DATA.lessons.length, 20, '数据应有 20 讲');

    // 1) 课程清单：vibe-coding 的 20 张卡片都是链接，带封面和字数
    const list = await get('/courses');
    assert.strictEqual(list.status, 200);
    for (const l of DATA.lessons) {
      assert(list.body.includes(`href='/courses/vibe-coding/${l.no}'`), '卡片链接 ' + l.no);
      assert(new RegExp(`/course-img/cover/${String(l.no).padStart(2, '0')}(-01)?\\.jpg`).test(list.body), '封面 ' + l.no);
    }
    assert(list.body.includes('全文 8,543 字 · 前 3,209 字免费'), '第 1 讲字数说明');

    // 2) 没留邮箱：只有免费的节；锁住的节的正文一段都不能出现
    // 页面里合法出现的文字：所有免费的节、所有节标题（目录里列出）、讲次标题。锁住的内容若恰好是其中的子串，不算泄露
    const allowed = DATA.lessons.flatMap(l => [l.title].concat(l.sections.map(s => s.title), l.sections.filter(s => s.free).map(s => s.html))).join('\n');
    for (const l of DATA.lessons) {
      const r = await get('/courses/vibe-coding/' + l.no);
      assert.strictEqual(r.status, 200, '讲次页 ' + l.no);
      assert.strictEqual(r.headers.get('vary'), 'Cookie');
      assert(/private/.test(r.headers.get('cache-control')), 'private 缓存');
      assert(r.body.includes(`<link rel='canonical' href='https://aiucc.cn/courses/vibe-coding/${l.no}'>`), 'canonical ' + l.no);
      assert(/<meta name='description' content='[^']{20,}'>/.test(r.body), 'description ' + l.no);
      assert(r.body.includes('<title>第 ' + l.no + ' 讲 '), 'title ' + l.no);
      assert(r.body.includes("id='gate-f'"), '应有留邮箱表单 ' + l.no);
      for (const s of l.sections) {
        if (s.free) { for (const t of text(s.html).slice(0, 3)) assert(r.body.includes(t.replace(/&/g, '&amp;').slice(0, 8)) || r.body.includes(t.slice(0, 8)), '免费内容应在 ' + l.no + '：' + t.slice(0, 20)); continue; }
        for (const t of text(s.html)) if (!allowed.includes(t)) assert(!r.body.includes(t), '第 ' + l.no + ' 讲锁住的内容泄露：' + t.slice(0, 30));
      }
      if (l.refs) assert(!r.body.includes("id='refs'"), '参考文献也属于锁住的部分');
    }

    // 3) 邮箱不对 → 400，不发凭证
    const bad = await fetch(B + '/api/course/unlock', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 'nope', course: 'vibe-coding', lesson: 1 }) });
    assert.strictEqual(bad.status, 400); assert(!bad.headers.get('set-cookie'));
    // 蜜罐 → 假装成功，不发凭证
    const hp = await fetch(B + '/api/course/unlock', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 'bot@example.com', website: 'x' }) });
    assert.strictEqual(hp.status, 200); assert(!hp.headers.get('set-cookie'));
    // 伪造的 cookie 不算数
    const fake = await get('/courses/vibe-coding/1', 'cr=v1.' + 'a'.repeat(18) + '.' + 'b'.repeat(32));
    assert(fake.body.includes("id='gate-f'"), '伪造凭证不应解锁');

    // 4) 留邮箱 → 拿到 cookie → 20 讲全文都在
    const ok = await fetch(B + '/api/course/unlock', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: ' Reader@Example.com ', course: 'vibe-coding', lesson: 3 }) });
    assert.strictEqual(ok.status, 200);
    const ck = String(ok.headers.get('set-cookie') || '').split(';')[0];
    assert(/^cr=v1\./.test(ck), '应种下读者 cookie');
    for (const l of DATA.lessons) {
      const r = await get('/courses/vibe-coding/' + l.no, ck);
      assert(!r.body.includes("id='gate-f'"), '已解锁不应再有表单 ' + l.no);
      for (const s of l.sections) for (const t of text(s.html).slice(0, 2)) assert(r.body.includes(t.slice(0, 8)), '全文缺内容 ' + l.no + '：' + t.slice(0, 20));
      if (l.refs) assert(r.body.includes("id='refs'"), '参考文献 ' + l.no);
    }
    // 表单直接提交（没有 JS）→ 303 回讲次页并种 cookie
    const form = await fetch(B + '/api/course/unlock', { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'email=b%40example.com&course=vibe-coding&lesson=5&website=' });
    assert.strictEqual(form.status, 303); assert.strictEqual(form.headers.get('location'), '/courses/vibe-coding/5'); assert(/cr=v1\./.test(form.headers.get('set-cookie')));
    // 名单：同一邮箱只记一次，统一小写
    await fetch(B + '/api/course/unlock', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 'reader@example.com' }) });
    const rows = fs.readFileSync(path.join(TMP, 'readers.jsonl'), 'utf-8').trim().split('\n').map(JSON.parse);
    assert.deepStrictEqual(rows.map(x => x.email), ['reader@example.com', 'b@example.com']);
    assert.strictEqual((await fetch(B + '/api/admin/course-readers')).status, 401, '读者名单要登录才能看');

    // 5) sitemap 收录 20 讲；其他页面照常
    const sm = await get('/sitemap.xml');
    for (const l of DATA.lessons) assert(sm.body.includes('<loc>https://aiucc.cn/courses/vibe-coding/' + l.no + '</loc>'), 'sitemap ' + l.no);
    for (const p of ['/', '/blog', '/music', '/inference', '/compute', '/support', '/chat', '/k12']) assert.strictEqual((await get(p)).status, 200, p);
    assert.strictEqual((await get('/courses/vibe-coding/21')).status, 404);
    assert.strictEqual((await get('/courses/vibe-coding')).status, 301);
    console.log('course e2e ok');
  } catch (e) {
    console.error(out); throw e;
  } finally { srv.kill(); }
})().catch(e => { console.error(e); process.exit(1); });
