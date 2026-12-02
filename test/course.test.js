// 课程讲次页端到端测试：起一个真实的 server.js（随机密码、随机端口、临时开通记录），走 HTTP 验证。
// 重点：
//   1) 没开通时每讲只下发开头三成，后面的正文一句都不能出现在页面里，后面的插图也取不到；
//   2) 页面上没有"免费""收费"（课程正文里本来就有的除外）、没有留邮箱表单，结尾是"想读全文，可以请作者喝杯咖啡"+联系方式；
//   3) 作者在后台生成开通链接 → 对方打开、点按钮 → 这台设备能读全文；设备上限、停用、恢复、清空设备都生效；
//   4) 全文模式下正文原样输出（不改字），web3-pm 的 115 张插图都按 [FIG:x_y] 标记插进去；第 8 讲有时效提示。
// 用法：node test/course.test.js
'use strict';
const assert = require('assert'), fs = require('fs'), os = require('os'), path = require('path'), crypto = require('crypto'), net = require('net');
const { spawn } = require('child_process');
const ROOT = path.join(__dirname, '..'), SERVER = path.join(ROOT, 'server.js');
const C = require('../lib/course');
const COURSES = ['vibe-coding', 'web3-pm'];
const DATA = Object.fromEntries(COURSES.map(id => [id, C.load(ROOT, id)]));
const sleep = ms => new Promise(r => setTimeout(r, ms));
const freePort = () => new Promise(ok => { const s = net.createServer().listen(0, () => { const p = s.address().port; s.close(() => ok(p)); }); });
const decode = s => String(s).replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&');
// 页面/块 → 纯文本（去标签、解实体、去空白），用来比对"有没有出现"
const flat = h => decode(String(h).replace(/<[^>]+>/g, '')).replace(/\s+/g, '');
const blockText = b => (b.t === 'h' ? flat(b.html) : b.text.replace(/\[FIG:[^\]]+\]/g, '').replace(/\s+/g, ''));
// 切成句子片段（≥14 字），用于检查泄露
const pieces = t => t.split(/[。！？!?；;\n]/).map(s => s.trim()).filter(s => s.length >= 14);
const lbody = html => { const a = html.indexOf("<div class='lbody'>"), b = html.indexOf("<nav class='pager'"); return html.slice(a, b); };

(async () => {
  const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'course-e2e-')), PORT = await freePort(), PASS = crypto.randomBytes(16).toString('hex');
  const srv = spawn(process.execPath, [SERVER], {
    env: Object.assign({}, process.env, { ADMIN_PASSWORD: PASS, PORT: String(PORT), READER_GRANTS_FILE: path.join(TMP, 'grants.json'), COURSE_SECRET_FILE: path.join(TMP, 'secret'), LOGIN_LOG_FILE: path.join(TMP, 'login.log') }),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = ''; srv.stdout.on('data', d => out += d); srv.stderr.on('data', d => out += d);
  const B = 'http://127.0.0.1:' + PORT;
  const req = async (p, o) => { o = o || {}; const r = await fetch(B + p, { method: o.method || 'GET', headers: Object.assign({}, o.cookie ? { Cookie: o.cookie } : {}, o.token ? { 'X-Token': o.token } : {}, o.body ? { 'Content-Type': 'application/json' } : {}), body: o.body ? JSON.stringify(o.body) : undefined, redirect: 'manual' }); return { status: r.status, headers: r.headers, body: await r.text() }; };
  try {
    for (let i = 0; i < 50 && !out.includes('localhost:' + PORT); i++) await sleep(100);
    assert.strictEqual(DATA['vibe-coding'].lessons.length, 20, 'vibe-coding 应有 20 讲');
    assert.strictEqual(DATA['web3-pm'].lessons.length, 12, 'web3-pm 应有 12 讲');

    // 1) 课程清单：两门课每讲都是链接
    const list = await req('/courses');
    assert.strictEqual(list.status, 200);
    for (const id of COURSES) for (const l of DATA[id].lessons) assert(list.body.includes(`href='/courses/${id}/${l.no}'`), '卡片链接 ' + id + ' ' + l.no);
    assert(!/免费|收费/.test(list.body), '课程清单不应出现免费/收费');

    // 2) 没开通：只有开头三成，后面的正文一句都不出现
    for (const id of COURSES) {
      const d = DATA[id];
      // 页面里合法出现的文字：所有讲的开头三成、讲次标题、课程名。锁住的句子若恰好也在其中，不算泄露
      const allowed = d.lessons.flatMap(l => [l.title].concat(l.open.map(s => s.title), l.open.flatMap(s => s.blocks).map(blockText))).join('\n');
      for (const l of d.lessons) {
        const ratio = l.openChars / l.total;
        assert(ratio > 0.25 && ratio <= 0.3, `${id} 第 ${l.no} 讲放出比例 ${ratio}`);
        const r = await req(`/courses/${id}/${l.no}`, { cookie: 'cr=v1.' + 'a'.repeat(18) + '.' + 'b'.repeat(32) });
        assert.strictEqual(r.status, 200, id + ' 讲次页 ' + l.no);
        assert.strictEqual(r.headers.get('vary'), 'Cookie');
        assert(/private/.test(r.headers.get('cache-control')), 'private 缓存');
        assert(/^cr=;/.test(String(r.headers.get('set-cookie') || '')), '旧的留邮箱 cookie 应被清掉');
        assert(r.body.includes(`<link rel='canonical' href='https://aiucc.cn/courses/${id}/${l.no}'>`), 'canonical');
        assert(r.body.includes('想读全文，可以请作者喝杯咖啡'), '应有请作者喝杯咖啡 ' + id + ' ' + l.no);
        assert(r.body.includes('联系方式待填'), 'contact 没填时应显示联系方式待填');
        assert(!/gate-f|type='email'|\/api\/course\/unlock|留邮箱|留个邮箱/.test(r.body), '不应再有留邮箱表单');
        // 免费/收费：网站自己的文字（导航、面包屑、字数行、咖啡框、开通提示）里不能有；课程正文、节标题里原本就有的不算
        const openTxt = l.open.flatMap(s => s.blocks).map(blockText).join('\n');
        const ui = r.body.replace(/<head>[\s\S]*<\/head>/, '').replace(/<ol>[\s\S]*?<\/ol><\/nav>/, '')
          .replace(/<section class='sec [\s\S]*?<\/section>(?=<section|<\/div>)/g, '').replace(/<h1>[\s\S]*?<\/h1>/, '').replace(/<nav class='pager'[\s\S]*?<\/nav>/, '');
        assert(ui.includes("class='gate'") && ui.includes("class='lmeta'"), '界面文字检查范围');
        assert(!/免费|收费/.test(ui), `${id} 第 ${l.no} 讲网站文字里出现了免费/收费`);
        const page = flat(r.body), body = flat(lbody(r.body));
        // 开头三成都在
        for (const t of pieces(openTxt)) assert(body.includes(t), `${id} 第 ${l.no} 讲开头内容缺失：${t.slice(0, 20)}`);
        // 后面的一句都不在（整页，含 meta、JSON-LD）
        const openSet = new Set(l.open.flatMap(s => s.blocks));
        const lockedTxt = l.secs.flatMap(s => s.blocks).filter(b => !openSet.has(b)).map(blockText).join('\n');
        let leaks = 0;
        for (const t of pieces(lockedTxt)) if (!allowed.includes(t) && page.includes(t)) { leaks++; assert.fail(`${id} 第 ${l.no} 讲锁住的内容泄露：${t.slice(0, 30)}`); }
        assert(!r.body.includes("id='refs'"), '参考文献属于后面的部分');
        assert(!r.body.includes('[FIG:'), '不应出现插图标记原文');
        // 后面的节标题也不在目录里
        const openTitles = new Set(l.open.map(s => s.title));
        for (const s of l.secs) if (s.title && !openTitles.has(s.title) && !allowed.includes(s.title.replace(/\s+/g, ''))) assert(!r.body.includes('>' + s.title.replace(/&/g, '&amp;') + '<'), '后面的节标题不应下发：' + s.title);
        // 第 8 讲（web3-pm）有时效提示，其他讲没有
        const hasNotice = r.body.includes("class='notice'");
        assert.strictEqual(hasNotice, id === 'web3-pm' && l.no === 8, `${id} 第 ${l.no} 讲时效提示`);
        if (hasNotice) assert(/2022 年 11 月[^<]*核实最新政策/.test(r.body), '时效提示文字');
      }
    }
    // 后面的插图取不到，开头的插图能取到
    const figs = [...DATA['web3-pm'].figs.entries()];
    assert.strictEqual(figs.length, 115, '应识别出 115 张插图');
    const openFig = figs.find(f => f[1].open), lockedFig = figs.find(f => !f[1].open);
    assert.strictEqual((await req('/web3-img/' + openFig[0] + '.png')).status, 200, '开头三成里的插图应能取到');
    assert.strictEqual((await req('/web3-img/' + lockedFig[0] + '.png')).status, 404, '后面的插图不应能取到');

    // 3) 留邮箱的接口都已删除
    assert.strictEqual((await req('/api/course/unlock', { method: 'POST', body: { email: 'a@example.com' } })).status, 404, '留邮箱接口应已删除');
    assert.strictEqual((await req('/api/admin/course-readers')).status, 404, '读者名单接口应已删除');

    // 4) 后台开通
    assert.strictEqual((await req('/api/admin/reader-grants')).status, 401, '开通接口要登录');
    assert.strictEqual((await req('/api/admin/reader-grants', { method: 'POST', body: { note: 'x' } })).status, 401, '开通接口要登录');
    const token = JSON.parse((await req('/api/login', { method: 'POST', body: { password: PASS } })).body).token;
    assert(token, '登录拿 token');
    assert.strictEqual((await req('/api/admin/reader-grants', { method: 'POST', token, body: { note: '', course: 'web3-pm' } })).status, 400, '没写备注不让开');
    assert.strictEqual((await req('/api/admin/reader-grants', { method: 'POST', token, body: { note: 'x', course: 'nope' } })).status, 400, '不存在的课程');
    const g = JSON.parse((await req('/api/admin/reader-grants', { method: 'POST', token, body: { note: '测试读者', course: 'web3-pm', max: 1 } })).body);
    assert(/^https:\/\/aiucc\.cn\/read\/[a-f0-9]{10}\.[A-Za-z0-9_-]{22}$/.test(g.link), '开通链接格式：' + g.link);
    // 伪造/改过的链接无效
    assert.strictEqual((await req('/read/' + g.id + '.' + 'A'.repeat(22))).status, 404, '伪造链接');
    // 打开链接只显示说明，不占名额
    const land = await req(g.path);
    assert.strictEqual(land.status, 200); assert(land.body.includes('在这台设备上开通')); assert(!land.headers.get('set-cookie'));
    const land2 = await req(g.path); assert.strictEqual(land2.status, 200, 'GET 多次也不占名额');
    // 点按钮开通
    const act = await req(g.path, { method: 'POST' });
    assert.strictEqual(act.status, 303); assert.strictEqual(act.headers.get('location'), '/courses/web3-pm/1');
    const ra = String(act.headers.get('set-cookie') || '').split(';')[0];
    assert(/^ra=[a-f0-9]{10}\.[a-f0-9]{10}\.[A-Za-z0-9_-]{22}$/.test(ra), '设备凭证 cookie：' + ra);
    assert(/HttpOnly/.test(act.headers.get('set-cookie')));
    // 同一设备再打开链接：显示已开通
    assert((await req(g.path, { cookie: ra })).body.includes('已开通'));
    // 名额 1：第二台设备开不了
    assert.strictEqual((await req(g.path, { method: 'POST' })).status, 403, '设备数已满');
    // 全文：每讲所有正文都在、原样输出，插图都在，没有咖啡框
    let imgs = 0;
    for (const l of DATA['web3-pm'].lessons) {
      const r = await req('/courses/web3-pm/' + l.no, { cookie: ra });
      assert(!r.body.includes('想读全文'), '已开通不应再有咖啡框 ' + l.no);
      assert(r.body.includes('已开通全文'));
      const want = l.secs.flatMap(s => [s.title.replace(/\s+/g, '')].concat(s.blocks.map(blockText))).join('');
      const got = flat(lbody(r.body));
      assert.strictEqual(got, want, 'web3-pm 第 ' + l.no + ' 讲全文应与数据一字不差');
      imgs += (r.body.match(/<img src='\/web3-img\//g) || []).length;
    }
    assert.strictEqual(imgs, 115, '115 张插图都应插入正文');
    assert.strictEqual((await req('/web3-img/' + lockedFig[0] + '.png', { cookie: ra })).status, 200, '开通后插图能取到');
    // 只开了 web3-pm：vibe-coding 仍然只有开头
    assert((await req('/courses/vibe-coding/1', { cookie: ra })).body.includes('想读全文'), '开通范围只限所选课程');
    // 停用 → 立刻读不了；恢复 → 又能读；清空设备 → 这台设备失效，名额空出来
    const op = a => req('/api/admin/reader-grants/' + g.id, { method: 'POST', token, body: { action: a } });
    assert.strictEqual((await op('revoke')).status, 200);
    assert((await req('/courses/web3-pm/2', { cookie: ra })).body.includes('想读全文'), '停用后应读不了');
    assert.strictEqual((await req(g.path)).status, 410, '停用后链接显示已停用');
    await op('restore');
    assert(!(await req('/courses/web3-pm/2', { cookie: ra })).body.includes('想读全文'), '恢复后又能读');
    await op('reset');
    assert((await req('/courses/web3-pm/2', { cookie: ra })).body.includes('想读全文'), '清空设备后这台设备失效');
    assert.strictEqual((await req(g.path, { method: 'POST' })).status, 303, '清空后名额空出来');
    assert.strictEqual((await op('bogus')).status, 400);
    // 全部课程的开通：vibe-coding 全文原样（每节 HTML 原样输出）、参考文献在
    const all = JSON.parse((await req('/api/admin/reader-grants', { method: 'POST', token, body: { note: '全部', course: '*' } })).body);
    const ck2 = String((await req(all.path, { method: 'POST' })).headers.get('set-cookie') || '').split(';')[0];
    const raw = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'course-vibe-coding.json'), 'utf-8'));
    for (const l of raw.lessons) {
      const r = await req('/courses/vibe-coding/' + l.no, { cookie: ck2 });
      assert(!r.body.includes('想读全文'), 'vibe-coding 全文 ' + l.no);
      const pg = r.body.replace(/>\s+</g, '><');
      for (const s of l.sections) assert(pg.includes(s.html.replace(/>\s+</g, '><').trim()), 'vibe-coding 第 ' + l.no + ' 讲正文应原样输出：' + s.title);
      if (l.refs) assert(r.body.includes("id='refs'"), '参考文献 ' + l.no);
    }
    const gl = JSON.parse((await req('/api/admin/reader-grants', { token })).body);
    assert.strictEqual(gl.list.length, 2); assert.strictEqual(gl.list[0].note, '全部');
    assert.strictEqual((await op('delete')).status, 200);
    assert.strictEqual((await req(g.path)).status, 404, '删除后链接无效');

    // 5) sitemap 收录两门课；其他页面照常
    const sm = await req('/sitemap.xml');
    for (const id of COURSES) for (const l of DATA[id].lessons) assert(sm.body.includes(`<loc>https://aiucc.cn/courses/${id}/${l.no}</loc>`), 'sitemap ' + id + ' ' + l.no);
    assert(!sm.body.includes('/read/'), '开通链接不进 sitemap');
    for (const p of ['/', '/blog', '/music', '/inference', '/compute', '/support', '/chat', '/k12', '/admin']) assert.strictEqual((await req(p)).status, 200, p);
    assert.strictEqual((await req('/courses/vibe-coding/21')).status, 404);
    assert.strictEqual((await req('/courses/web3-pm/13')).status, 404);
    assert.strictEqual((await req('/courses/web3-pm')).status, 301);
    console.log('course e2e ok');
  } catch (e) {
    console.error(out); throw e;
  } finally { srv.kill(); }
})().catch(e => { console.error(e); process.exit(1); });
