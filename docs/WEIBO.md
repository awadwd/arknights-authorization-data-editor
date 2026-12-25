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
