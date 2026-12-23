# cbg 梦幻西游藏宝阁查询（本地网页界面）

在**本地网页界面**里按条件搜索藏宝阁角色：搜索范围（全服 / 大区+服务器）、角色等级（分档 0-69 / 70-109 / 110-129 / 130-159 / 160-175 + 可自定义区间）、法宝名称、境界层数、价格区间、只看已装备 —— 点「开始搜索」出结果，支持排序与导出 CSV。

## 启动

**双击 `启动界面.bat`**（唯一入口）。浏览器自动打开 `http://127.0.0.1:17399/`。
命令行等价：

```bash
node src/web.mjs --port 17399 --open
```

服务只监听 `127.0.0.1`，仅本机可访问。**关掉那个命令行窗口即停止服务**（或 Ctrl+C）。

## 两种搜索模式

| 模式 | 覆盖 | 耗时 | 说明 |
|---|---|---|---|
| **实时扫描** | 选定区服的**全部**号源 | 单服单档约 20 秒；单服五档约 60~100 秒 | 服务器 × 等级档分片并行抓取，结果增量刷新 |
| **本地缓存** | 历史扫过的所有区服 | < 1 秒 | 从 `data/scan_cache_v2.json` 读，可换任何法宝/层数条件再查 |

全服范围默认走缓存（秒出）；要全服实时抓取需勾选「全服后台扫描」（342 服 × 档位，耗时很长但可随时取消）。

## 为什么能"快且全"——接口约束与对策

实测藏宝阁 `recommend.py?act=recommd_by_role&search_type=overall_search_role` 的硬约束（2026-11-23 全量复测）：

| 约束 | 实测 | 对策 |
|---|---|---|
| 每页固定 15 条 | `count` / `num_per_page` / `page_size` / `per_page` / `limit` / `pagesize` 全部无效 | 只能翻页 |
| 单次查询最多 100 页（1500 条） | `total_pages` 顶格就是 100，`page=101` 返回与 100 相同 | **按「服务器 × 等级档」切片**，顶格再切价格/等级，直到不顶格 |
| ✅ `server_id` 有效 | 单值或多值逗号都行 | 区服下推服务端 |
| ✅ `level_min/level_max` 有效 | 160-175 → 46 页；0-69 → 41 页 | 等级档下推服务端 |
| ✅ `price_min/price_max` **有效，单位是分** | `price_min=10000&price_max=20000` → 11 页，返回价格全在 110~200 元 | **价格下推服务端**（之前误判为无效，已修正） |
| ❌ `txt_price_min/max`、`fabao_*` 无效 | 响应与不加完全一致 | 法宝/层数只能在本地解析 `large_equip_desc` 过滤 |
| 吞吐约 2.5~2.8 请求/秒 | 单页响应 gzip 后约 500KB、解压后 1.4MB，瓶颈是**带宽**不是并发 | 默认并发 16 + 令牌桶 3 请求/秒稳态，不再靠堆并发 |
| 风控极敏感 | 并发 20~36 压测后账号被"保护性冻结至次日"（status=0 ERR） | **已加全局熔断**：一旦返回冻结/验证码/登录过期，立即停发所有请求 |

法宝识别：接口返回的每条记录自带 `large_equip_desc`（明文），其中 `"fabao":( ... )` 块列出该角色所有法宝，`第N层` 就是真实修炼境界层数。因此**不是关键词命中，而是逐条解析**，层数可信。

## 速度与"1 分钟"的真实边界

**账号保护优先**：默认安全模式限速 **1.2 请求/秒**（硬上限 2.0/秒，并发 ≤4），所以真实吞吐约 **1.2 页/秒**。这是刻意压低的——藏宝阁限流是**账号级**的，加大并发只会触发风控冻结（曾经这么干过，账被冻到次日）。

| 查询范围 | 页数 | 安全模式耗时 |
|---|---:|---|
| 单服 1 个等级档（如贵州区-红枫湖 + 160-175） | ~20 | **约 17 秒（可进 1 分钟）** |
| 单服 1 档 + 价格上限 5000 元 | ~8-12 | 约 8~10 秒 |
| 单服 5 个等级档 | ~123 | 约 100 秒 |
| 整个大区（13 服 × 5 档） | 数百 | 十几分钟（受请求预算先停） |
| 全服 342 服 | 上万 | 不要指望实时，用缓存 |

要压进 1 分钟就三条路：**少选档位**、**加价格上限**（价格会下推到服务端，直接砍掉大半页数）、**选具体服务器**。界面的 `estHint` 会按 1.2 页/秒实时算预计耗时，并标注「✅ 可在 1 分钟内完成」或「⚠ 超过 1 分钟」。

## 账号保护（安全模式）

四道闸门，全部写死在 `src/guard.mjs` 里，**前端改不动**：

| 闸门 | 数值 | 说明 |
|---|---|---|
| 令牌桶限速 | 默认 1.2 请求/秒，夹紧在 [0.5, 2.0] | 前端传 `reqPerSec: 99` 也只会得到 2.0 |
| 并发上限 | ≤ 4 | 前端传 `poolLimit: 50` 会被压到 4 |
| 请求预算 | 每次扫描默认 400 次（可调 10~1200） | 用完**立即停**，已抓到的结果照常显示并标注"不完整" |
| 熔断 + 冷却期 | 冻结 12h / 验证码 30min / 连续失败 3 次 10min | 命中即刻全停，冷却期**写盘**（`data/guard.json`），重开程序也不会继续打 |

自适应行为：连续 10 次成功且平均响应 <2.5s 才微幅提速（+0.1/秒，上限 2.0）；一旦超时或连续失败立刻乘 0.6 降速。**任何时候都不再用"压测找上限"的方式提速。**

- 冷却期内点「开始搜索」→ 直接返回 429 并说明还剩多少分钟，**不会向藏宝阁发出任何请求**。
- 查看当前状态：`GET /api/guard`；人工解除冷却（确认已换账号/已解冻）：`POST /api/guard-reset {"confirm":true}`。
- 不用网络也能查：抬走 `data/guard.json` 里的 `trip` 即可（建议直接删该文件）。

## 界面用法

1. **搜索范围**：`全服` 或 `按区服`。按区服时先选大区，下方出现服务器 chip，可多选；点「整个大区」全选，点「清空」则等于整个大区。
2. **角色等级**：五个档位 chip 可任意组合（默认全选），也可在「自定义」里填最低/最高（自定义区间直接下推服务端）。
3. **法宝**：输入框带自动补全（188 个法宝/灵宝，取自藏宝阁官方配置），默认 `仓颉神木`。
4. **层数**：法宝境界层数区间，默认 `≥20`。
5. **价格**：元为单位，留空不限 —— **填了会下推服务端，页数立刻变少**。
6. **只看已装备**：只保留法宝位于装备位（格子 1~4）的角色。
7. **数据来源**：`实时扫描` 或 `本地缓存`。
8. **请求预算**：单次扫描最多发多少次请求（默认 400 ≈ 6000 个角色），用完自动停，防止手一抖扫全服把账号打冻。
9. 点 **开始搜索**；表头「价格 / 角色等级 / 层数 / 上架」可点击排序，右上「导出 CSV」。

## 前置条件

- Node.js ≥ 20（**零依赖**，无需 `npm install`）
- 本机装有 Chrome 或 Edge（扫码登录时托管一个登录用浏览器）
- **首次使用需扫码登录一次**：点界面右上角「未登录 · 点此扫码登录」徽章 → 弹框显示二维码 →
  用手机【网易大神 App】/【藏宝阁 App】扫码 → 弹框自动关闭、界面自动刷新为已登录。
  登录成功那一刻凭证就保存到 `data/session.json`，**以后关窗口、重启工具、重启电脑都不用再登录**。

## 目录

```text
cbg-fabao\
  启动界面.bat            唯一入口（纯 ASCII，中文提示由 node 输出）
  src\web.mjs            HTTP 服务 + REST 接口
  src\scan.mjs           扫描引擎：分片 / 自动二分 / 并发 / 进度 / 缓存
  src\api.mjs            recommend.py 直连层（优先用本机凭证，其次借浏览器 cookie）
  src\session.mjs        本地登录凭证（data\session.json）读写 / 清除
  src\login.mjs          扫码登录弹框后端：托管 headless Chrome + 抓二维码 + 登录成功落盘
  src\cdp.mjs            浏览器 CDP 连接
  src\servers.mjs        区服映射（64 大区 / 342 服务器）
  src\fabao-config.mjs   法宝 iType ↔ 名称映射（188 条）
  src\open.mjs           绕开 .html 文件关联，直接用 Chrome/Edge 打开
  src\index.mjs          命令行版（批量扫描出 HTML+CSV 报告）
  web\index.html         界面结构
  web\style.css          界面样式（深色）
  web\app.js             界面逻辑
  data\servers_full.json 区服树缓存
  data\fabao_config.json 法宝名称缓存
  data\scan_cache_v2.json 角色缓存（按 eid 去重累积）
  data\session.json      本机登录凭证（登录一次后自动保存；可在徽章处清除）
  data\login-profile\    登录用浏览器的独立 profile（扫码后自动关闭浏览器）
  logs\                  上次运行的日志（排查用，可删）
  output\                命令行版历史报告
  最新报告.html           命令行版最新一份报告
```

## HTTP 接口

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/meta` | 大区树、等级档、法宝表、缓存量、登录态 |
| POST | `/api/scan` | 启动实时扫描，返回 `{jobId}` |
| GET | `/api/job?id=` | 轮询进度：分片/页/角色/命中/日志/ETA |
| GET | `/api/result?id=` | 取该任务当前结果（扫描中也可取，用于增量刷新） |
| POST | `/api/cancel` | 取消任务 |
| POST | `/api/cache-search` | 缓存查询，直接返回结果 |
| GET | `/api/export?id=` | 导出该任务 CSV |
| GET | `/api/guard` | 账号保护状态：当前限速、并发上限、预算用量、熔断/冷却剩余 |
| POST | `/api/guard-reset` | 人工解除熔断冷却，必须 `{"confirm":true}` |
| POST | `/api/login/start` | 打开扫码登录（默认 headless 无窗口），返回二维码 data URL；`{"mode":"window"}` 改用浏览器窗口 |
| POST | `/api/login/refresh` | 二维码过期后刷新 |
| GET | `/api/login/poll` | 前端每 1.5 秒轮询：返回 `{loggedIn, qr, leftSec}`；登录成功时凭证已落盘并自动关掉登录浏览器 |
| POST | `/api/login/cancel` | 关闭登录会话（关掉托管浏览器） |
| POST | `/api/logout` | 清除本机登录凭证，必须 `{"confirm":true}` |

`POST /api/scan` 请求体：

```json
{
  "areaId": 36,
  "serverIds": [285],
  "bands": ["0-69", "70-109", "110-129", "130-159", "160-175"],
  "fabao": "仓颉神木",
  "minLv": 20, "maxLv": null,
  "minPrice": null, "maxPrice": null,
  "charLevelMin": null, "charLevelMax": null,
  "equippedOnly": false,
  "poolLimit": 12,
  "scopeLabel": "贵州区-红枫湖"
}
```

## 命令行版（不启动界面时用）

```bash
node src/index.mjs                                   # 全服扫，仓颉神木 ≥20 层
node src/index.mjs --area 北京1区 --server 2008       # 指定区服
node src/index.mjs --min 20 --min-level 129 --max-price 30000
node src/index.mjs --report-only --open              # 用缓存秒出 HTML 报告
node src/index.mjs --list-areas                      # 列出大区
node src/index.mjs --list-servers 北京1区             # 列出服务器
```

## 历史坑（勿再犯）

1. **bat 内容含中文 + `chcp 65001` → 窗口闪退**：cmd 按字节偏移读批处理行会错位，命令被截成 `vel` / `ode.js` 之类。现在唯一的 `启动界面.bat` 是**纯 ASCII**，中文全部由 node 打印。
2. **双击 .html 进记事本**：本机 `.html` 关联到 notepad++。所以打开报告/页面一律由程序直接调 `chrome.exe` / `msedge.exe`，不依赖系统关联。
3. **接口返回 status≠1 时不能当"无结果"**：曾把 `MIBAO_AUTH`（需重新登录）静默当空结果，导致"扫完了 0 条"。现在任何非 1 状态都抛错并在界面红框显示。
4. **不要再加新的启动 bat**：只保留 `启动界面.bat` 一个入口，功能都收在网页界面里。
5. **法宝筛选别指望接口参数**：`fabao_total_cnt` / `fabao_lv4_cnt` 等实测无效，必须取回记录解析 `desc`。
6. **绝对不要再"堆并发/压测"换速度**：并发 20~36 压测直接把账号打进「账号数据异常，已保护性冻结至次日」（`status=0, status_code=ERR`）。现在所有请求都过 `src/guard.mjs`：限速 ≤2/秒（默认 1.2）、并发 ≤4、每次扫描有请求预算、命中风控即熔断并把冷却期写进 `data/guard.json`。**前端参数改不动这些上限**，故意改成 99 也只会被夹到 2.0。
7. **熔断不能因为"用户又点了一次搜索"就重置**：以前 `/api/scan` 一进来就 `resetTrip()`，等于把保护当摆设。现在冷却期内直接 429 拒绝，必须显式 `POST /api/guard-reset {"confirm":true}` 或删掉 `data/guard.json`。
8. **冷却期要写盘**：只在内存里熔断没用——进程一重启就清零，然后又被接着打。`guard.json` 记录 `trip.until`，重启后仍生效。
9. **价格参数其实有效（单位是分）**：早前记为"无效"是错的。`price_min` / `price_max` 下推服务端能显著减少页数（这是把查询压进 1 分钟最有效的手段）。
10. **预算检查要放在拿令牌之后再做一次**：令牌桶那层有 `await`，并发请求会在 await 后一起往下走，只在入口检查一次会超发（实测预算 10 结果发出 12 个请求）。现在 `guard.acquire()` 在拿到令牌后同步复查一次，实测预算 10 就严格发 10 个。
11. **Cookie 必须带父域，否则一定误报"未登录"**：只取 `xyq.cbg.163.com` 域的 cookie 去请求接口，返回 `SESSION_TIMEOUT 登陆过期`；把 `.cbg.163.com` / `.163.com` 父域（`urs_share_login_token`、`NTES_SESS`）一起带上才 `status=1`。现在 `buildCookieHeader()` 按 domain 由具体到宽泛合并（同名取更具体的那个）。实测同一时刻：仅 xyq 域 598 字符 → 过期；全域名 1048 字符 → 成功。
12. **登录态判定不能靠"页面里 fetch 一次"**：页面在 `xyq-web.cbg.163.com` 域下 fetch 会被当跨子域（甚至 `TypeError: Failed to fetch`），而且页面能拿到数据不等于 node 直连能拿到（cookie 组装不同）。现在 `probeLogin()` 直接用 node 走真实取数路径判断，页面探测只作为失败时的文案补充。
13. **限速"只在平均耗时 < 2.5 秒时提速"会导致永久卡在低速率**：藏宝阁单页响应本身 2~6 秒，一旦降速就永远升不回去（实测卡在 0.72 请求/秒）。现在改为「连续 12 次成功即 +0.2/秒，上限 2.0」，实测能从 1.2 自动升到 2.0。
14. **界面选了大区却没切到"按区服"，会静默走缓存**：`state.scope` 还是 `all` 时，即使选了贵州区、选了实时扫描，也会因为「全服实时需勾选后台扫描」而改用缓存，用户会以为实时扫描没生效。现在 `selArea.onchange` 会自动把 scope 切到 `area`，并给出明确提示。
15. **登录态不能只放内存**：以前 cookie 只存进程内存，取 cookie 又必须有个开着调试端口的浏览器，所以「关掉窗口/关掉工具/重启电脑」全部等于重新登录。现在从浏览器拿到 cookie 的那一刻就落盘到 `data/session.json`，`refreshCookie()` 优先读磁盘（`source=disk`），**没有任何浏览器也能取数**（实测：关掉 headless 后仅凭磁盘凭证 `probeLogin` 通过）。
16. **藏宝阁登录页会拦 iframe，不能直接嵌进弹框**：`xyq-web.cbg.163.com/web/show_login` 有 `X-Frame-Options`，`<iframe>` 白屏。所以弹框显示的是后端从登录页 `<img src="data:image/png;base64,…">` 里抓出来的**二维码图片**，不是嵌页面。
17. **登录页二维码是异步加载的**：首屏文案就是"正在加载二维码……"，此时 DOM 里的 img 还没 src。`startLogin` 只等 3~4 秒就把控制权交给前端轮询，`/api/login/poll` 每次顺带把二维码带回去，抓到才贴图 —— 否则会误报"抓不到二维码"。
18. **判定登录不能靠页面 cookie 随便哪个新增**：登录页会写 `cbg_qrcode`、`fingerprint`、`trace_session_id` 等一堆匿名 cookie，用"有没有新 cookie"判断会立刻误报登录成功。现在只看白名单名字（`NTES_SESS` / `P_INFO` / `S_INFO` / `is_user_login` …），命中后**才**发 1 个请求做权威确认，成功即落盘并关掉登录浏览器。实测：塞入 `NTES_SESS` 后 `poll` 首轮就返回 `loggedIn:true`，磁盘凭证 259 字符，17320 端口随即释放（无僵尸进程）。
19. **`NTES_SESS` 不是登录信号**（2026-11-25 修正）：未登录的干净 profile 里就已经有 `NTES_SESS` / `urs_share_login_token(_h5)` / `sid` / `cbg_qrcode` / `is_log_active_stat` / `fingerprint` 等 10 个 cookie。把这些当登录标志 → 弹框一打开就判"已检测到登录"，然后每 1.5 秒重复确认失败，界面永久卡在「正在确认…」。现在登录标志只认 `is_user_login` / `URS_SSO*` / `P_UID` / `mail_urs` 这类强标识，其余全部列入 `ANON_COOKIES` 黑名单。
20. **扫完码必须"选区服角色"会话才建立**（最关键的一条）：官方流程是 扫码确认 → `login/login_by_qrcode` → 页面出现角色列表 → **点选一个角色**（内部调 `cgi/api/chose_role?roleid=&serverid=`）→ 会话生效。少了这一步，cookie 看着有，任何接口照样返回 `SESSION_TIMEOUT`。实测接口（都返回业务 JSON，说明路径有效）：
    ```text
    GET  https://xyq-web.cbg.163.com/cgi/api/get_role_list          → SESSION_TIMEOUT（未登录时）
    GET  https://xyq-web.cbg.163.com/cgi/api/chose_role?roleid=&serverid=  → SESSION_TIMEOUT
    GET  https://xyq-web.cbg.163.com/cgi/api/get_login_info         → {"msg":"urs not login","status":1}
    ```
    现在 `confirmLogin()` 会：先看登录页有没有渲染出角色列表（`.roleItem*`）→ 有就自动点选第一个（mousedown/mouseup/focus/click 全套派发）→ 兜底再直接调 `chose_role` 接口 → 最后交叉到 `xyq.cbg.163.com` 落会话 cookie → 探活，最多 3 轮。
21. **轮询里每一步都单独 attach CDP 会把界面卡住**：`readCookies` / `grabQr` / `grabPageState` / `grabRoles` 各自新建一次 WebSocket，首次轮询实测 **17.7 秒**（界面看起来完全卡死）。现在一次 attach 复用整轮（各函数都支持传入 `send`），并把「开窗后静默确认一次」改成后台跑不阻塞轮询 —— 轮询降到 **16~30 毫秒**。
22. **界面配色改为白底**（`web/style.css` 重写）：白底 + 深色文字 + 蓝色主色，弹框、徽章、表头、进度条、滚动条、toast 全部同步改成浅色版本，避免"白底上残留深色块"。
23. **扫码后还有一步「将军令动态密码」**（2026-11-26 实测，就是"扫了没反应"的真正原因）：账号开了将军令时，扫码确认后页面跳到 `show_login?choose_role=1`，内容变成「请输入将军令的动态密码」+ 一个 `maxlength=6` 的输入框 + 「确认」按钮。**这一步不做，永远等不到登录成功**，界面就卡在「已扫码，请确认登录」。现在 `pollLogin()` 用「6 位输入框 + 确认按钮」判定 `phase='mibao'`（不能只看文字里的"将军令"——未扫码的登录页文案本身就有"网易大神将军令扫一扫"，会误判），弹框隐藏二维码、显示动态密码输入框，输满 6 位自动提交 `POST /api/login/mibao`，之后照常走"选区服角色 → 落盘 → 弹框自动关闭"。
    输入方式必须是原生 setter + `input`/`change` 事件（页面是 Vue，直接改 `value` 不触发响应式），实测 `afterSet=123456`、`btnFound=true`。
24. **`[hidden]` 压不住组件的 `display:flex`**：`.qrWrap` 是 flex 容器，给它加 `hidden` 属性照样显示（弹框里二维码和输入框同时出现）。`style.css` 必须写 `[hidden]{display:none!important}`。
25. **关弹框不该中断扫码进度**：`/api/login/cancel` 以前会连登录浏览器一起关掉，用户手滑点「取消」就得重新扫码。现在只清会话状态；只有「登录成功」或「清除凭证」才真正关浏览器（`kill(true)`）。
26. **服务重启后要接管现有登录浏览器**：`startLogin` 先探测 17320 上有没有活着的 `show_login` 标签，有就直接接管（`adopted:true`），不重开窗口、不换新二维码。实测：停服务 → 重启 → 点登录 → `adopted:true` 且 `phase=mibao` 立刻恢复。

