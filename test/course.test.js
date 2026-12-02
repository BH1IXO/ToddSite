// 课程讲次页端到端测试：起一个真实的 server.js（随机密码、随机端口、临时账号和申请记录），走 HTTP 验证。
// 重点：
//   1) 没开通时每讲只下发开头三成，后面的正文一句都不能出现在页面里，后面的插图也取不到；
//   2) 页面上没有"免费""收费"（课程正文里本来就有的除外）、没有留邮箱表单，结尾是小字"想读全文，可以请作者喝杯咖啡"+申请按钮；
//   3) 读者注册登录（手机号+微信号+密码，scrypt 加盐、签名 cookie）→ 在锁住的讲次点申请按钮提交申请 → 后台同意后只能读这一讲，
//      其他讲、其他课的同号讲次仍然锁着；拒绝后立刻读不了；微信登录两个路由先返回"暂未开通"；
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
    env: Object.assign({}, process.env, { ADMIN_PASSWORD: PASS, PORT: String(PORT), USERS_FILE: path.join(TMP, 'users.json'), LESSON_REQUESTS_FILE: path.join(TMP, 'requests.json'), COURSE_SECRET_FILE: path.join(TMP, 'secret'), LOGIN_LOG_FILE: path.join(TMP, 'login.log') }),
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
        assert(r.body.includes("<p class='gate-t'>想读全文，可以请作者喝杯咖啡</p>"), '请作者喝杯咖啡应是小字提示 ' + id + ' ' + l.no);
        assert(!/<h2[^>]*>想读全文/.test(r.body), '请作者喝杯咖啡不应再是大标题');
        assert(r.body.includes(`<a class='gate-btn' href='/login?next=${encodeURIComponent(`/courses/${id}/${l.no}#more`)}'>申请</a>`), '没登录时申请按钮引导去登录');
        assert(!r.body.includes('待填'), 'contact 没填时不显示"待填"之类的占位');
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

    // 4) 读者账号 + 按讲申请
    const post = (p, body, cookie, token) => req(p, { method: 'POST', body, cookie, token });
    const ckOf = r => String(r.headers.get('set-cookie') || '').split(';')[0];
    const json = r => JSON.parse(r.body);
    // 微信登录占位、登录页
    for (const p of ['/auth/wechat', '/auth/wechat/callback']) { const r = await req(p); assert.strictEqual(r.status, 200, p); assert(r.body.includes('暂未开通'), p); }
    const lp = await req('/login'); assert.strictEqual(lp.status, 200); assert(lp.body.includes('微信号') && lp.body.includes('/auth/wechat'));
    // 没登录不能申请
    assert.strictEqual((await post('/api/lesson-requests', { course: 'web3-pm', lesson: 3 })).status, 401, '没登录不能申请');
    // 注册校验：手机号、微信号必填，密码至少 8 位
    assert.strictEqual((await post('/api/user/register', { phone: '13800138000', wechat: '', password: 'longenough' })).status, 400, '微信号必填');
    assert.strictEqual((await post('/api/user/register', { phone: '', wechat: 'wx1', password: 'longenough' })).status, 400, '手机号必填');
    assert.strictEqual((await post('/api/user/register', { phone: '12345', wechat: 'wx1', password: 'longenough' })).status, 400, '手机号格式');
    assert.strictEqual((await post('/api/user/register', { phone: '13800138000', wechat: 'wx1', password: 'short' })).status, 400, '密码太短');
    // 不是 JSON 的请求不收（防跨站表单）
    const form = await fetch(B + '/api/user/register', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'phone=13800138000&wechat=x&password=longenough' });
    assert.strictEqual(form.status, 415, '表单提交应被拒');
    // 注册成功：发登录 cookie（HttpOnly），返回打码手机号
    const PW_A = 'reader-pass-' + crypto.randomBytes(4).toString('hex');
    const ra1 = await post('/api/user/register', { phone: '+86 138-0013-8000', wechat: 'wx_reader_a', password: PW_A });
    assert.strictEqual(ra1.status, 200, ra1.body);
    assert.strictEqual(json(ra1).user.phone, '138****8000');
    assert(/^us=[a-f0-9]{12}\.[a-z0-9]+\.[A-Za-z0-9_-]{22}$/.test(ckOf(ra1)), '登录 cookie：' + ckOf(ra1));
    assert(/HttpOnly/.test(ra1.headers.get('set-cookie')) && /SameSite=Lax/.test(ra1.headers.get('set-cookie')));
    assert.strictEqual((await post('/api/user/register', { phone: '13800138000', wechat: 'x', password: 'whatever-123' })).status, 409, '同一手机号不能重复注册');
    // 密码加盐存，不落明文
    const udb = JSON.parse(fs.readFileSync(path.join(TMP, 'users.json'), 'utf-8')).users;
    assert.strictEqual(udb.length, 1); assert.strictEqual(udb[0].phone, '13800138000'); assert.strictEqual(udb[0].wechat, 'wx_reader_a');
    assert(/^scrypt\$\d+\$\d+\$\d+\$[A-Za-z0-9+/=]{20,}\$[A-Za-z0-9+/=]{40,}$/.test(udb[0].pw), '密码应以 scrypt 加盐存');
    assert(!fs.readFileSync(path.join(TMP, 'users.json'), 'utf-8').includes(PW_A), '不能存明文密码');
    // 登录：错密码 401，对的 200
    assert.strictEqual((await post('/api/user/login', { phone: '13800138000', password: 'wrong-password' })).status, 401);
    assert.strictEqual((await post('/api/user/login', { phone: '13900000000', password: PW_A })).status, 401, '没注册的手机号');
    const la = await post('/api/user/login', { phone: '13800138000', password: PW_A });
    assert.strictEqual(la.status, 200);
    const A = ckOf(la);
    assert.strictEqual(json(await req('/api/user/me', { cookie: A })).user.wechat, 'wx_reader_a');
    assert.strictEqual(json(await req('/api/user/me')).user, null);
    // 改过签名的 cookie 不认
    assert.strictEqual(json(await req('/api/user/me', { cookie: A.slice(0, -3) + 'AAA' })).user, null, '伪造 cookie');
    // 登录后看锁住的讲次：申请按钮可点，显示登录账号
    let pg3 = await req('/courses/web3-pm/3', { cookie: A });
    assert(pg3.body.includes("id='gate-apply' data-course='web3-pm' data-lesson='3'"), '登录后有申请按钮');
    assert(pg3.body.includes('已登录 138****8000'));
    // 申请：不存在的讲次 400；第 3 讲 → 待处理；重复点不重复建
    assert.strictEqual((await post('/api/lesson-requests', { course: 'web3-pm', lesson: 99 }, A)).status, 400);
    assert.strictEqual((await post('/api/lesson-requests', { course: 'nope', lesson: 1 }, A)).status, 400);
    const ap = await post('/api/lesson-requests', { course: 'web3-pm', lesson: 3 }, A);
    assert.strictEqual(ap.status, 200); assert.strictEqual(json(ap).status, 'pending'); assert(!isNaN(Date.parse(json(ap).at)));
    assert.strictEqual(json(await post('/api/lesson-requests', { course: 'web3-pm', lesson: 3 }, A)).fresh, false, '重复申请不新建');
    pg3 = await req('/courses/web3-pm/3', { cookie: A });
    assert(pg3.body.includes('已申请') && !pg3.body.includes("id='gate-apply'"), '已申请状态');
    assert(pg3.body.includes('想读全文') && !pg3.body.includes('已开通全文'), '待处理时仍然锁着');
    // 后台申请列表：要后台登录；能看到谁、哪门课、哪一讲、什么时候、状态
    assert.strictEqual((await req('/api/admin/lesson-requests')).status, 401);
    assert.strictEqual((await post('/api/admin/lesson-requests/0123456789', { action: 'approve' })).status, 401);
    const token = JSON.parse((await req('/api/login', { method: 'POST', body: { password: PASS } })).body).token;
    assert(token, '登录拿 token');
    let lr = json(await req('/api/admin/lesson-requests', { token }));
    assert.strictEqual(lr.list.length, 1); assert.strictEqual(lr.pending, 1); assert.strictEqual(lr.users, 1);
    const q = lr.list[0];
    assert.strictEqual(q.phone, '138****8000'); assert.strictEqual(q.wechat, 'wx*******_a'); assert.strictEqual(q.course, 'web3-pm'); assert.strictEqual(q.lesson, 3);
    assert.strictEqual(q.courseTitle, DATA['web3-pm'].course.title); assert.strictEqual(q.lessonTitle, C.lesson(DATA['web3-pm'], 3).title);
    assert.strictEqual(q.status, 'pending'); assert(!isNaN(Date.parse(q.at)));
    const decide = (id, action) => post('/api/admin/lesson-requests/' + id, { action }, null, token);
    assert.strictEqual((await decide(q.id, 'bogus')).status, 400);
    assert.strictEqual((await decide('ffffffffff', 'approve')).status, 404);
    // 同意 → 只能读第 3 讲全文；第 2、4 讲和 vibe-coding 第 3 讲仍然锁着（课程 + 讲次都要对上）
    assert.strictEqual((await decide(q.id, 'approve')).status, 200);
    const l3 = C.lesson(DATA['web3-pm'], 3), full3 = await req('/courses/web3-pm/3', { cookie: A });
    assert(full3.body.includes('已开通全文') && !full3.body.includes('想读全文'), '同意后能读第 3 讲');
    assert.strictEqual(flat(lbody(full3.body)), l3.secs.flatMap(s => [s.title.replace(/\s+/g, '')].concat(s.blocks.map(blockText))).join(''), '第 3 讲全文一字不差');
    for (const [cid, no] of [['web3-pm', 2], ['web3-pm', 4], ['vibe-coding', 3]]) assert((await req(`/courses/${cid}/${no}`, { cookie: A })).body.includes('想读全文'), `${cid} 第 ${no} 讲应仍然锁着`);
    assert((await req('/courses/web3-pm/3')).body.includes('想读全文'), '没登录的人仍然锁着');
    // 插图：第 3 讲后面的图能取到，别的讲后面的图仍然取不到
    const fig3 = figs.find(f => f[1].no === 3 && !f[1].open), figX = figs.find(f => f[1].no !== 3 && !f[1].open);
    if (fig3) assert.strictEqual((await req('/web3-img/' + fig3[0] + '.png', { cookie: A })).status, 200, '已开通讲次的插图');
    assert.strictEqual((await req('/web3-img/' + figX[0] + '.png', { cookie: A })).status, 404, '其他讲的插图仍然取不到');
    // 另一个读者读不了 A 的讲次
    const rb = await post('/api/user/register', { phone: '13900139000', wechat: 'wx_reader_b', password: 'reader-b-pass' });
    const Bk = ckOf(rb);
    assert((await req('/courses/web3-pm/3', { cookie: Bk })).body.includes('想读全文'), '授权只给申请的那个人');
    // 拒绝 → 立刻读不了，显示可以再申请；再申请回到待处理
    assert.strictEqual(json(await decide(q.id, 'reject')).status, 'rejected');
    pg3 = await req('/courses/web3-pm/3', { cookie: A });
    assert(pg3.body.includes('想读全文') && pg3.body.includes('上次申请没有通过') && pg3.body.includes("id='gate-apply'"), '拒绝后锁回并可再申请');
    assert.strictEqual(json(await post('/api/lesson-requests', { course: 'web3-pm', lesson: 3 }, A)).status, 'pending');
    lr = json(await req('/api/admin/lesson-requests', { token }));
    assert.strictEqual(lr.list.length, 1, '同一人同一讲只有一条记录'); assert.strictEqual(lr.list[0].status, 'pending');
    // 退出登录：cookie 清掉
    const lo = await post('/api/user/logout', {}, A);
    assert(/^us=;/.test(String(lo.headers.get('set-cookie'))) && /Max-Age=0/.test(lo.headers.get('set-cookie')));
    // 旧的按设备开通链接和 cookie 作废
    assert.strictEqual((await req('/read/0123456789.' + 'A'.repeat(22))).status, 410, '旧开通链接已停用');
    assert.strictEqual((await req('/api/admin/reader-grants', { token })).status, 404, '旧开通接口已删除');
    assert(/(^|, )ra=;/.test(String((await req('/courses/web3-pm/1', { cookie: 'ra=x' })).headers.get('set-cookie') || '')), '旧的 ra cookie 应被清掉');

    // 全文原样：读者 A 申请 web3-pm 全部 12 讲、读者 B 申请 vibe-coding 全部 20 讲，后台全部同意
    const approveAll = async (ck, cid) => {
      for (const l of DATA[cid].lessons) assert.strictEqual((await post('/api/lesson-requests', { course: cid, lesson: l.no }, ck)).status, 200);
      for (const x of json(await req('/api/admin/lesson-requests', { token })).list) if (x.course === cid && x.status !== 'approved') assert.strictEqual((await decide(x.id, 'approve')).status, 200);
    };
    await approveAll(A, 'web3-pm');
    let imgs = 0;
    for (const l of DATA['web3-pm'].lessons) {
      const r = await req('/courses/web3-pm/' + l.no, { cookie: A });
      assert(!r.body.includes('想读全文'), '已开通不应再有咖啡框 ' + l.no);
      assert(r.body.includes('已开通全文'));
      const want = l.secs.flatMap(s => [s.title.replace(/\s+/g, '')].concat(s.blocks.map(blockText))).join('');
      assert.strictEqual(flat(lbody(r.body)), want, 'web3-pm 第 ' + l.no + ' 讲全文应与数据一字不差');
      imgs += (r.body.match(/<img src='\/web3-img\//g) || []).length;
    }
    assert.strictEqual(imgs, 115, '115 张插图都应插入正文');
    assert.strictEqual((await req('/web3-img/' + lockedFig[0] + '.png', { cookie: A })).status, 200, '开通后插图能取到');
    assert((await req('/courses/vibe-coding/1', { cookie: A })).body.includes('想读全文'), '开通范围只限申请过的讲次');
    await approveAll(Bk, 'vibe-coding');
    const raw = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'course-vibe-coding.json'), 'utf-8'));
    for (const l of raw.lessons) {
      const r = await req('/courses/vibe-coding/' + l.no, { cookie: Bk });
      assert(!r.body.includes('想读全文'), 'vibe-coding 全文 ' + l.no);
      const pg = r.body.replace(/>\s+</g, '><');
      for (const s of l.sections) assert(pg.includes(s.html.replace(/>\s+</g, '><').trim()), 'vibe-coding 第 ' + l.no + ' 讲正文应原样输出：' + s.title);
      if (l.refs) assert(r.body.includes("id='refs'"), '参考文献 ' + l.no);
    }
    lr = json(await req('/api/admin/lesson-requests', { token }));
    assert.strictEqual(lr.approved, 32); assert.strictEqual(lr.users, 2);

    // 5) sitemap 收录两门课；其他页面照常
    const sm = await req('/sitemap.xml');
    for (const id of COURSES) for (const l of DATA[id].lessons) assert(sm.body.includes(`<loc>https://aiucc.cn/courses/${id}/${l.no}</loc>`), 'sitemap ' + id + ' ' + l.no);
    assert(!sm.body.includes('/read/') && !sm.body.includes('/login'), '开通链接、登录页不进 sitemap');
    for (const p of ['/', '/blog', '/music', '/inference', '/compute', '/support', '/chat', '/k12', '/admin', '/login']) assert.strictEqual((await req(p)).status, 200, p);
    assert.strictEqual((await req('/courses/vibe-coding/21')).status, 404);
    assert.strictEqual((await req('/courses/web3-pm/13')).status, 404);
    assert.strictEqual((await req('/courses/web3-pm')).status, 301);
    console.log('course e2e ok');
  } catch (e) {
    console.error(out); throw e;
  } finally { srv.kill(); }
})().catch(e => { console.error(e); process.exit(1); });
