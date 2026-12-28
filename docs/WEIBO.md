# 微博主图 / 博文采集与提醒

## 组成

| 位置 | 作用 |
| --- | --- |
| `public/weibo.user.js` | 油猴脚本：在 `weibo.com/u/6441489862` 页面采集轮播主图、置顶/【上新】博文、一般博文，POST 到 `/api/weibo/ingest` |
| `functions/api/weibo/ingest.js` | 接收采集快照，合并进 KV `weibo:home`（`AUTH_STORE`） |
| `functions/api/weibo/home.js` | 客户端读取服务端存档（轮播 + 博文），顺带做一次推送检查（5 分钟节流） |
| `functions/api/weibo/push.js` | 定时检查博文最晚时间点，前 12h / 到点 / 后 12h 各推一次 PushPlus |
| `.github/workflows/weibo-push.yml` | 每 30 分钟触发一次 `/api/weibo/push`（可选配 Secret `SYNC_TOKEN`） |
| `functions/api/_lib/weiboStore.js` | KV 存取、去重合并、过期清理（轮播 60 天未再出现即删除；博文 120 天/最多 80 条） |
| `functions/api/_lib/weiboTime.js` | 从博文文本识别多个时间点并取最晚一个 |
| `functions/api/_lib/weiboPush.js` | 推送窗口判断 + PushPlus 去重 |

## 启用步骤

1. 在后台「配置 → 价格/采集」页生成 **采集令牌**（与千岛采集共用 `prices.qiandao.collectToken`），
   也可改用环境变量 `WEIBO_COLLECT_TOKEN`（请求头 `X-Collect-Token`）。
2. 浏览器安装 Tampermonkey，打开
   `https://arknightsauthorizationseriesdata-editor.pages.dev/weibo.user.js` 安装。
3. 在微博页面点油猴菜单「设置采集令牌」填入上面的令牌；脚本每 5 分钟自动采集一次，右下角有状态胶囊。
4. 推送用的 PushPlus token 沿用现有配置：环境变量 `PUSHPLUS_TOKEN` 或后台 `notify.pushplusToken`。
5. 定时推送：`weibo-push.yml` 每 30 分钟请求一次；如配置了 GitHub Secret `SYNC_TOKEN`
   会带 `X-Sync-Token` 请求头。客户端访问 `/api/weibo/home` 时也会顺带检查（5 分钟节流）。

## 客户端行为

- 首页轮播：先请求 `/api/weibo/home`（3.5 秒超时）；失败/超时/空数据 → 直链微博 `getFocusPic` →
  再兜底知晓云 `choearth_notice`。
- 博文卡片：服务端返回的置顶 /【上新】博文展示在首页，点「看详情」跳到对应微博博文
  （`https://weibo.com/6441489862/<mblogid>`，微博会自动定位到该条）。
- 缓存：成功内存缓存 3 分钟，失败负缓存 2 分钟；轮播图两个月未出现在采集结果中即被服务端清理。

## 上线验证

1. 浏览器打开 <https://arknightsauthorizationseriesdata-editor.pages.dev/api/weibo/home>，
   返回 `{"ok":true,...}` 说明接口已部署；`carousel`/`posts` 为空数组说明**还没有采集数据**
   （需要先跑油猴脚本上报一次）。
2. 打开 <https://arknightsauthorizationseriesdata-editor.pages.dev/weibo.user.js> 应为脚本源码。
3. 采集成功后再刷新上面的 home 接口，应能看到 `carousel` 与 `posts`；客户端首页随即出现主图与博文卡片。
4. 注意域名带连字符：`arknightsauthorizationseriesdata-editor.pages.dev`
   （不带连字符的旧写法解析不到，脚本/工作流已统一修正）。

## 后台查看（配置管理）

「配置管理」页新增「微博主图 / 博文（采集存档）」面板（`GET/POST /api/admin/weibo`，仅 owner）：

- 显示最近采集时间、轮播/博文数量、采集令牌与 PushPlus 配置状态
- 轮播主图缩略图 + 最近出现时间 + 剩余清理天数
- 博文列表：置顶/上新标记、识别到的最晚时间点、三阶段提醒（前12h/到点/后12h）勾选状态、配图
- 「立即检查推送」按钮：强制跑一次提醒检查（跳过 5 分钟节流），返回检查/推送条数

## 采集范围与手动兜底（脚本 1.2.3 起）

- **博文只收「置顶 / 带【上新】字样 / 手动点选添加」**：脚本翻最近 5 页（约 50 条）只挑这几类上传；
  服务端 `weiboStore.js` 的 `keepPost()` 同样过滤，历史存量里的日常博文会在下次读取/合并时被清掉。
- **主图**：先试 `getFocusPic` 接口（多形态解析，不依赖字段名）→ 再从页面顶部轮播区域兜底
  （`img` 与 `background-image` 都扫）。采集结果里的 `主图 N[来源]` 会标出命中来源（`api(...)` / `domN(...)`）。
- **多图博文补全配图**：微博列表接口对多图博文只给前 9 张；脚本筛选出置顶/上新后会逐条回查
  `/ajax/statuses/show` 补全全部配图（长图、第 10 张起都在内），服务端清洗上限放宽到 24 张。
- **长文正文补全（1.2.3）**：微博长文在列表/详情接口只返回前 ~163 字（末尾一串零宽字符），
  脚本对每条保留博文再请求 `/ajax/statuses/show?id=<mblogid>&isGetLongText=true`（拿 `longText.content`）
  或 `m.weibo.cn/statuses/extend`，按文本长度择优写回全文；同时清掉正文 HTML 里的
  「展开全文 / 展开 / 收起」操作链接，不会再出现正文断节或「…展开收起」字样。
- **抓不到就手动点选**：篡改猴菜单 →「手动点选页面元素添加（主图/博文）」，鼠标移到要采集的元素上会高亮框：
  - 点主图图片（或背景图容器）→ 直接作为轮播主图入库；
  - 点博文卡片（元素祖先带 `mid` 属性）→ 调 `/ajax/statuses/show` 取全文与配图，标记 `manual` 入库（不受「置顶/上新」限制，120 天内保留）；
  - `Esc` 退出手动点选。
- 菜单里还有「诊断主图采集（开发）」：把接口返回头与 DOM 候选写进剪贴板并弹窗，便于排查主图为什么没抓到。

- **首页消息引用的博文**：后台「首页消息」里配的跳转链接（`weibo.com/6441489862/<mblogid>`）指向的那条博文，
  即使不是置顶 / 【上新】也会被保留（字段 `noticeRef`）。脚本上传后接口会返回 `wanted: [mblogid]`，
  脚本若在本次扫描结果里找到了它，会自动补传一次，保证客户端「看详情」能打开站内博文详情。

## 活动时间段（2026-12-28）

- **识别**：`/api/weibo/ingest` 与 `/api/weibo/crawl` 入库时调用 `weiboTime.detectActivityRange()`，支持
  `【活动时间】2026年12月25日~2027年1月10日`、`2026.12.25-2027.1.10`、`12月25日-1月10日`、`12/25~1/10` 等写法；
  存 `actStart/actEnd/actLabel`，带时间段的博文即使不是置顶/【上新】也会入库保留。
- **状态口径**（`functions/api/_lib/activities.js`，北京时间自然日）：
  `upcoming 还有 N 天开始` / `ongoing 今天开始·已开始 N 天·距结束 N 天·今天结束` / `ended 已结束 N 天`。
  结束后 **超过 7 天**：`visible=false`，自动从首页信息栏下架，但博文保留（`/api/weibo/home` 仍返回）。
- **接口**：`GET /api/app/activities`（仅返回当前应显示的活动，含 `rotateSeconds`）；
  `/api/weibo/home` 的每条博文新增 `actStart/actEnd/actLabel/activity`，顶层新增 `activities`；
  `/api/app/home-notice` 也附带 `activities` 与 `rotateSeconds`。
- **后台配置**：配置管理 →「活动时间段（首页滚动公告）」可加人工活动（标题/起止日期/说明/链接/enabled），
  可调 `rotateSeconds`（默认 4 秒，多条活动时客户端上下自动滚动，也可手动上下滑动）。
- **客户端**：首页 `homeNotices` 合并活动行（进行中/即将开始/已结束，结束 >7 天不显示），
  `notice-swiper` 上下轮播；博文详情 / 日历页显示活动时间段。

## 微博自动抓取 + QQ 机器人（2026-12-28）

- 微博网页接口（`weibo.com/ajax/statuses/mymblog`）现在必须登录态：后台「微博 → 自动抓取」填 Cookie
  （**后台优先、保存即生效**；环境变量 `WEIBO_COOKIE` 仅作兜底）后，`.github/workflows/weibo-push.yml` 每 30 分钟先调
  `POST /api/weibo/crawl`（带 `X-Sync-Token`）再调 `/api/weibo/push`；没配 Cookie 时 `crawl` 返回 `skipped:no-cookie`。
  油猴脚本 `public/weibo.user.js` 仍可用。
- QQ 机器人（官方 API，`functions/api/_lib/qqBot.js`）：
  - 配置：`config.qqBot`（后台「QQ 机器人推送」面板）或环境变量 `QQ_BOT_APP_SECRET`（优先）。
    `appId` 默认 `102141580`，`groupNumber` 备注 `1045868302`，真正调用要用 `groupOpenid`（机器人入群后拿到）。
  - 取 token：`POST https://bots.qq.com/app/getAppAccessToken`（KV 缓存，提前 2 分钟过期）；
    发群消息：`POST https://api.sgroup.qq.com/v2/groups/{group_openid}/messages`。
  - 触发：采集/抓取入库后 `tickQqPush()` 推 24 小时内新出现且 `isNew` 或带活动时间段的博文（每条只推一次，
    标记 `notified.qq`）；也可在后台点「发一条测试消息 / 立即推送未推送博文」，或 `POST /api/weibo/qq {action}`。
  - 配图：文本发送成功后把 `post.pics` 逐张上传并发送富媒体消息（`/v2/groups/{gid}/files` → `msg_type=7`），
    默认最多 9 张（`qqBot.maxImages`，0=关闭，最多 18），每张占 1 条主动消息频次；图片失败不影响文本已推标记。
  - 注意：QQ 开放平台要求调用出口 IP 在白名单内（否则 `code 11298`），需把 Cloudflare 出口 IP 加白；
    群主动消息受平台策略限制，若要求被动回复需带 `msg_id`。
