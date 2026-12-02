# Todd个人主页

无依赖的 Node 站点（Node 18+）。站点内容在 `data/site.json`，文章在 `data/posts/*.json`，都通过 `/admin` 用密码在线修改。

## 页面结构

介绍 → 做过的和正在做的（六个方向，项目挂在方向下）→ 课程 → 文章 → 生活 → 合作 → 跟我聊聊（AI 分身对话框）。

## 环境变量

- `ADMIN_PASSWORD` 必填，后台密码，只从环境变量读取，代码里没有默认值；没设置服务直接拒绝启动。建议 16 位以上随机串，少于 12 位启动时会告警。
- `DEEPSEEK_API_KEY` 可选，分身对话用。只在服务端使用，不会出现在网页里。
- `DEEPSEEK_MODEL`、`DEEPSEEK_API_URL` 可选，默认 deepseek-chat 与官方地址。
- `PORT` 默认 3000；`TRUST_PROXY=1` 在反向代理后面时设置（N 层代理写 N）。会取 `X-Forwarded-For` 从右数第 N 个值，所以 nginx 要配 `proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;`。在 nginx 后面却没设它，所有访客都会被当成 127.0.0.1，锁定会波及所有人（日志里会告警）。
- `KB_DIR` 可选，知识库目录，默认 `data/kb`。测试用临时目录时不污染正式数据。
- `REVIEWER_PHONE` 可选，审批员手机号（11 位）。这个手机号注册读者账号后自动获得审批员角色（`role: 'admin'`），可以打开 `/review` 审批阅读申请；还没注册时会记住，等注册那一刻生效。改这个值重启后，新号码下次登录注册时补上角色。
- `REVIEW_FEED_TOKEN` 可选，外部定时任务拉取待处理申请用的密钥。没设置时 `/api/review/pending` 一律返回 503，接口不对外开放。设置后建议用 32 位以上随机串（`openssl rand -hex 24`）。
- `CONTACT_LOG_FILE` 可选，查看完整联系方式的审计日志，默认 `data/logs/contact-view.log`。

## 后台登录防护

- 同一 IP 15 分钟内输错 5 次即锁定 15 分钟；锁定期间连正确密码也不接受。解锁后再被锁，时长依次翻倍（30 分钟、1 小时……最长 24 小时），登录成功或 24 小时内没再被锁则清零。
- 每次尝试（成功、失败、锁定中被拒、退出）都追加一行 JSON 到 `data/logs/admin-login.log`：时间、IP、User-Agent、结果，不记密码和 token。超过 5MB 轮转为 `.1`。查看：`tail -f data/logs/admin-login.log`。
- 会话 token 自登录起 12 小时有效，到期失效需重新登录；退出即作废；同时最多 20 个会话。服务重启后所有会话失效。
- 可调参数（一般不用改）：`LOGIN_MAX_FAILS`（5）、`LOGIN_WINDOW_MINUTES`（15）、`LOGIN_LOCK_MINUTES`（15）、`SESSION_TTL_HOURS`（12）、`LOGIN_LOG_FILE`。
- 测试：`node test/auth.test.js && node test/login.e2e.js`（CI 里也会跑）。

## 博客

后台“文章管理”可新建、编辑、存草稿、删除，正文空行分段，`#` 开头的行是小标题。每篇文章网址是 `/post/ID`。

**分享**：文章底部有“复制链接”（复制后提示“已复制”）、微博、X 三个按钮；支持系统分享面板的触屏设备（多为手机）点微博或 X 时优先调起系统分享面板，用户取消则不再回退。分享区由服务端直出（`lib/share.js`），按钮是真实链接，没有 JS 也能点。

**分享卡片**：每篇已发布文章都有一张 1200x630 的黑白极简卡片（标题、日期、分类），地址 `/og/post/ID.png`，由服务端按文章实时渲染（`lib/card.js`），没有配图的文章也有，后台新发的文章自动有。文章页的 `og:image`、`twitter:image` 和 JSON-LD 的 `image` 都指向它，地址带内容哈希 `?v=`，改标题或日期后社交平台会重新抓取；渲染失败时退回全站默认图 `/og-image.png`。

卡片不依赖系统字体和图像库：`lib/card-raster.js` 自己做抗锯齿光栅化和 PNG 编码，字形来自 `lib/card-fonts/*.bin.gz`（Noto Sans SC、Geist、Geist Mono，均为 OFL 协议，许可证在同目录）。要换字体或补字符：用 fontTools 运行 `python3 -I scripts/build-card-font.py 字符表.txt lib/card-fonts noto=NotoSansSC.ttf@500@all geist=Geist-600.ttf@@latin geistmono=GeistMono-500.ttf@@latin`，字符表里没有的汉字在卡片上会留空。测试：`node test/card.test.js`。

## 课程讲次页

- 每讲一个页面：`/courses/<课程id>/<讲次>`。现有两门：`/courses/vibe-coding/1`–`/20`、`/courses/web3-pm/1`–`/12`。全文在 `data/course-<课程id>.json`，两种格式都认，读入时统一成同一种结构，页面逻辑和模板（`lib/course.js`、`public/lesson.html`）只有一套：
  - HTML 格式（vibe-coding）：`lessons[].sections[{level, title, html}]`，可带 `refs`。
  - 纯文本格式（web3-pm）：`lessons[].secs[{lv, t, x}]`，正文按换行分段；`[FIG:10_1]` 是插图标记，按标记位置插入 `public/web3-img/10_1.png`（插图目录在 `lib/course.js` 的 `FIG_DIRS` 登记，默认 `public/<课程id>-img/`）。
  - 正文原样输出，不改字。数据文件里旧的 `free`/`freeChars`/`freeUpto` 等字段不再使用。
- 封面：`public/course-img/<课程id>/cover/NN.jpg`（或 `NN-01.jpg`）；vibe-coding 沿用老位置 `public/course-img/cover/`。没有封面就不显示。
- 每讲只下发开头三成：按字数累加，切在段落末尾（纯文本段落可切在句末），不超过本讲 30%。后面的正文、节标题、参考文献服务端一律不下发，页面里搜不到；后面的插图直接访问也返回 404。开头之后是一行灰色小字“想读全文，可以请作者喝杯咖啡”、一个“打赏”按钮（见下），以及 `site.json` 里 `contact` 的邮箱、微信（没填就不显示）。
- 单讲提示写在 `lib/course.js` 的 `NOTICES`（目前是 web3-pm 第 8 讲的时效提示），显示在讲次标题下，不改正文。
- `site.json` 里没登记的课程，只要有 `data/course-<id>.json`，`/courses` 也会自动列出。
- 部署：`data/` 下只有 `course-*.json` 会随代码发布并覆盖线上同名文件，其余数据照旧不动。

### 读者账号与按讲申请全文

- 读者账号：`/login` 页面，手机号 + 密码注册登录，注册时手机号和微信号都必填。密码用 scrypt 加盐存（`scrypt$N$r$p$盐$哈希`）；账号在 `data/users.json`（不进仓库，不随部署覆盖），逻辑在 `lib/users.js`。
- 登录状态在 HttpOnly cookie `us` 里（`<用户id>.<到期>.<签名>`，30 天），由服务端密钥签名、不另存会话表，重启和部署后仍有效。签名密钥优先取环境变量 `COURSE_SECRET`，否则首次启动时生成在 `data/course-secret`；换密钥会让所有读者重新登录。
- 申请：读者在锁住的讲次底部点“打赏”（暂不真付款，点一下即提交）→ 记录用户、课程、第几讲、申请时间，状态“待处理”。没登录点打赏会先去登录页，登录后回到原讲次。同一人同一讲只有一条记录，被拒后可再申请。
- 审批：后台 `/admin` →“REQUESTS · 阅读申请”，列出手机号、微信号、哪门课哪一讲、申请时间、状态（待处理/已同意/已拒绝），每条可“同意”“拒绝”；已同意的再拒绝即收回。
- 粒度是讲次：同意后这位读者只能读这一讲的全文（课程 + 讲次两个字段都要对上），同课其他讲、别的课仍然锁着；授权跟账号走，换设备登录同一账号照样能读。记录在 `data/lesson-requests.json`，逻辑在 `lib/course-access.js`。
- 接口：读者 `POST /api/user/register|login|logout`、`GET /api/user/me`、`POST /api/lesson-requests {course, lesson}`（只收 JSON，防跨站表单）；后台（要登录）`GET /api/admin/lesson-requests`、`POST /api/admin/lesson-requests/<id> {action: approve|reject}`。
- 手机号、微信号默认脱敏：申请列表统一返回 `138****5678` 和保留前 2 后 2 的微信号（不足 6 位整串打 `*`），响应里不会出现明文。要看完整联系方式，用 `GET /api/admin/lesson-requests/<id>/contact` 单条查看，每次查看都追加一行审计日志到 `data/logs/contact-view.log`（时间、申请 id、查看者 uid、角色、IP）。读者看自己的 `/api/user/me` 仍返回完整微信号。
- 审批页 `/review`：用读者账号登录（不是 `ADMIN_PASSWORD`），只有 `role` 为 `admin` 或 `reviewer` 的账号能打开，其他人访问页面本身返回 403；未登录跳到 `/login?next=/review`。页面按待处理/已同意/已拒绝筛选，每条可同意或拒绝，点了立即生效。`REVIEWER_PHONE` 指定的手机号注册后自动获得 `role: 'admin'`。老的 `/admin` 密码后台继续可用，两个入口共用同一套接口。
- 外部定时任务（每 10 分钟）拉取新增待处理申请：`GET /api/review/pending?since=<ISO 时间戳>&token=<REVIEW_FEED_TOKEN>`，也可以把 token 放在请求头 `x-review-token`。只返回 `status=pending` 且申请时间严格晚于 `since` 的条目，字段为 `{ id, phoneMasked, wechatMasked, course, courseTitle, lesson, lessonTitle, at, href }`，不含 uid 和明文联系方式。这个接口不认读者/后台登录态，只认 token，站上不做任何主动推送。
- 微信网页授权登录先占位：`/auth/wechat`、`/auth/wechat/callback` 目前返回“暂未开通”，接入步骤写在 `server.js` 对应位置的注释里。
- 原来后台生成专属链接、按设备开通的机制（`/read/...`、cookie `ra`、`data/reader-grants.json`）已停用：旧链接显示“已停用”并引导登录，带旧 cookie 的浏览器会被清掉。原来的留邮箱解锁（cookie `cr`）同样清掉。
- 讲次页响应带 `Cache-Control: private` 和 `Vary: Cookie`。
- 测试：`node test/course.test.js`（CI 里也会跑）：两门课逐讲检查后面的内容一句都不出现；注册登录、申请、同意后只开这一讲、拒绝收回；全文与数据一字不差、115 张插图都在。
- 审批与脱敏测试：`node test/review.test.js`（CI 里也会跑）：普通读者 /review 403、审批员 200；列表脱敏且响应无明文；contact 返回完整值并写审计日志；拉取接口错 token 拒绝、没配 token 503；`/api/user/me` 本人微信号仍完整。

## 分身对话

- 回答前先从知识库检索与问题最相关的几段资料拼进提示词，不再整份倒给模型；知识库为空时自动用网站已公开内容初始化。
- 资料来自知识库（`data/kb/`，不进仓库）：网站正文、已发布文章，以及用命令行写入的档案、经历、观点。
- 限流：每 IP 每分钟 6 条、每天 40 条，全站每天 500 条（成功才计数）。
- 分身的人格（平易近人、诙谐幽默、会反问，附具体对话范例）写在 `lib/soul.md`，`persona()` 每次组装提示词时读取它，改语气只改这个文件，不用动代码；文件缺失时回退到 `persona()` 里内置的简短说法。身份、资料等其余部分的拼装仍在 `server.js` 的 `persona()` 里。「身份与经历要点」（`site.json` 的 `facts`）每次都会带进提示词，问职位、在哪工作时以它为准；课程名、工作方向名会明确告诉模型不是职位。
- 流式输出按整句/整短语往外送（`lib/chunker.js`）：切点只落在标点上，不劈开英文单词和联系方式，每块再过一遍脱敏。测试：`node test/chunker.test.js`。

## 知识库

零依赖，只用 Node 内置模块（Node 18+）。存储和检索按大语料设计，但小数据同样直接可用。

**结构**

- 正文切块（约 700 字一块）追加写入 `data/kb/docs/seg-N.jsonl`，每块在文件里的字节偏移记在 `seg-N.map`，检索时按偏移随机读，不整段扫。
- 检索用 BM25 倒排索引：中文按相邻二字组、英文数字按词，不依赖词典，也不需要向量服务。词表按哈希分 64 个分片，查询只读命中词所在分片。
- 单段到 2 万块或 64MB 自动换新段；批量导入每 32 篇合并写一次索引。删除记墓碑、检索时过滤，`compact` 再真正重写。
- 50MB 合成语料实测：入库约 73 秒，索引约 38MB，常见词检索中位 52ms。

**写入（命令行，自动更新索引，无需表单）**

```bash
# 单条写入（默认走线上 https://aiucc.cn，需要 ADMIN_PASSWORD 环境变量或已有 token）
ADMIN_PASSWORD=… node scripts/kb.js add --title "个人履历" --file 档案.md --kind 履历 --trust chat

# 长文档按二级/三级标题拆成多篇
ADMIN_PASSWORD=… node scripts/kb.js add --title "经历" --file 经历.md --split

# 把网站内容和已发布文章灌入/刷新（同一 id 覆盖，可重复执行）
ADMIN_PASSWORD=… node scripts/kb.js seed

# 验证检索效果
ADMIN_PASSWORD=… node scripts/kb.js search "在世纪互联负责什么" --k 5

# 列表、统计、删除、整理
node scripts/kb.js list | stats | rm <id> | compact
node scripts/kb.js quarantine          # 查看被隔离的段落
```

本机调试加 `--local` 直接读写 `data/kb/`，不经过服务器。

**隐私与清洗（入库前）**

- 原地抹掉：邮箱、手机/座机、身份证、银行卡、微信/QQ、住址、密钥；真实客户名按 `data/kb/private/blocklist.txt`（每行一个，不进仓库）替换成“某客户”。
- 整段隔离：私事、对他人的负面评价、未公开商业信息（融资、合同、报价、营收等），以及手动标了 `[私密]`/`[内部]` 的段落。被隔离的段落不进检索库，只留在 `data/kb/quarantine/` 等人工复核。
- `trust` 取值：`public`（网站正文、已发布文章，只做联系方式清洗）、`chat`/`note`/`unknown`（档案、聊天记录等，两层都做）。
- 公开接口响应再过一遍脱敏：检索结果、聊天流式输出都不会出现联系方式。

**后台**

`/admin/kb` 只读查看：统计、全部文档、关键词试检索、隔离区。写入只走命令行。

## 部署

需要能长期运行 Node 并有可写磁盘（云服务器、Railway、Render、Fly.io 持久卷）。必须 HTTPS；`data/` 放持久盘；每次保存站点会在 `data/backup/` 留最近 30 份。
