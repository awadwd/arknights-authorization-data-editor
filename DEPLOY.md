# 部署指南 — GitHub + Cloudflare Pages

线上地址：<https://arknightsauthorizationseriesdata-editor.pages.dev>

## 架构

```
浏览器
  │  静态页面（Vue 3，vite build → dist/）
  ▼
Cloudflare Pages  ← GitHub 仓库 awadwd/arknights-authorization-data-editor（Production branch: main）
  │  /api/* 由 Pages Functions（functions/api/**）处理
  ├─ KV 绑定 AUTH_STORE（OAuth 会话、配置 config、反馈工单 feedback:list、封禁名单、市价任务等）
  ├─ Cloudflare Worker（server/，name = arknights-api）每 30 分钟 cron 回调 /api/admin/sync 与 /api/prices
  └─ GitHub API（读/写数据仓库 awadwd/arknights-authorization-data，写操作以 PR 提至 dev 分支）
```

- 数据仓库：<https://github.com/awadwd/arknights-authorization-data>（`main` 正式版，`dev` 接收 PR）
- 编辑器仓库：<https://github.com/awadwd/arknights-authorization-data-editor>

## 一、Cloudflare Pages（前端 + API）

1. Cloudflare Dashboard → **Workers & Pages** → **Create** → **Pages** → **Connect to Git**
2. 选择仓库 `awadwd/arknights-authorization-data-editor`
3. 构建设置：
   - **Production branch**: `main`
   - **Build command**: `npm run build`
   - **Build output directory**: `dist`
   - **NODE_VERSION**: `22`
4. 在 Pages 项目 **Settings → Bindings** 添加 KV 命名空间绑定：
   - Variable name: `AUTH_STORE`
   - KV namespace: `0e723597d55345dea472308ba8b34f0b`（与 `server/wrangler.toml` 中同一个）
5. 在 **Settings → Environment variables**（Production）配置：

| 变量 | 作用 | 必需 |
|---|---|---|
| `GITHUB_TOKEN` | 服务端读写 GitHub（审核通过开 PR、同步数据、反馈相关等），`repo` 权限 PAT | 是 |
| `GITHUB_CLIENT_ID` / `GITHUB_CLIENT_SECRET` | GitHub OAuth 登录（Settings → Developer settings → OAuth Apps） | 登录需要 |
| `GITCODE_CLIENT_SECRET` | GitCode OAuth 登录（可选） | 否 |
| `PUSHPLUS_TOKEN` | 新反馈推微信（也可在后台配置里填 KV 版，环境变量优先） | 否 |
| `SYNC_TOKEN` | Worker cron 调用 `/api/admin/sync` 的机器触发口令（`X-Sync-Token`） | 是（否则只剩手动 + 页面自愈） |
| `SYNC_GITHUB_TOKEN` | 机器触发同步时推送仓库的 PAT；不填回落到 `GITHUB_TOKEN` | 建议 |
| `PAGES_DEPLOY_HOOK` | Pages 的 Deploy Hook URL；数据同步合并后立刻触发重建 | 强烈建议 |

OAuth App 回调地址：`https://arknights-api.2726269007.workers.dev/api/auth/callback`（与 `server/wrangler.toml` 的 `GITHUB_REDIRECT_URI` 一致）。

> ⚠️ 若在 GitHub 上重命名了默认分支（例如 `master` → `main`），必须同步到 Pages → Settings → Builds & deployments 把 **Production branch** 改成新分支名，否则后续 push 不会触发生产部署（旧站点仍可访问，但不会更新）。

## 二、Cloudflare Worker（定时任务）

`server/wrangler.toml` 定义 Worker `arknights-api`：绑定同一个 KV（`AUTH_STORE`），`crons = ["*/30 * * * *"]`，并带 `EDITOR_API_BASE` 指向线上 Pages 域名。

```bash
cd server
npm install
wrangler secret put SYNC_TOKEN     # 与 Pages 侧同名变量保持一致
wrangler deploy
```

Worker 只负责定时触发（同步知晓云数据、市价自动刷新），业务接口都在 Pages Functions。

## 三、本地开发

```bash
npm install
npm run dev        # 前端 http://localhost:5173
```

- 只调前端页面：`npm run dev` 足够。
- 需要 `/api/*` 本地联调：先 `npm run build`，再 `npx wrangler pages dev dist`（需已 `wrangler login` 并绑定 KV / 环境变量）。
- `npm start` / `server/server.js` 是早期本地 Node 后端，线上不使用；新功能请直接改 `functions/api/`。

## 四、反馈与运行期数据

- 反馈工单存在 KV（`AUTH_STORE` 的 `feedback:list`），**不再提交到仓库**。`functions/api/_lib/feedbackStore.js` 在首次读取时会从历史 `feedback.json`（固定提交）自动迁入 KV。
- 反馈图片仍是二进制附件：存到本仓库独立分支 `feedback-images`，不触发 `main` 的 Pages 构建。
- 已拒绝工单默认保留 30 天后自动清理；后台「审核」页可按需手动清理 / 预览。
- 旧的 `feedback.json` 已从主分支删除；历史记录仍可在 git 历史中回溯。

---

## 通知与客户端版本（2026-12 新增）

### 1. 新反馈工单推微信（PushPlus）

`POST /api/feedback` 把工单写进 KV（`feedback:list`）之后，会**顺手推一条微信**给管理员：

- 内容：类型 / 盒号 / 提交人 / 时间 / 改动列表 / 说明 + 审核后台链接
- 去重：同一条工单 15 分钟内只推一次（客户端重试不会刷屏）
- 推送失败**不影响**用户侧「提交成功」，只会在响应里带 `notified: false`

token 有两种配法，**环境变量优先**：

| 方式 | 位置 |
|---|---|
| 环境变量 | Cloudflare Pages → Settings → Environment variables → 添加 `PUSHPLUS_TOKEN` |
| KV 配置 | 后台「配置管理 → 通知（PushPlus）」填 token 并保存 |

配好之后在同一个面板点「发一条测试消息」即可验证，不用等真实反馈。
关掉「新反馈推送」开关就只存工单、不推微信。

### 2. 客户端版本更新弹窗

`GET /api/app/version` 返回：

```json
{ "ok": true, "latest": "1.50.56", "minVersion": "1.50.40",
  "force": false, "notes": ["修复扫码查盒条码缺失"], "releasedAt": "2026-12-02" }
```

数据来自 KV 配置 `appVersion`，在后台「配置管理 → 客户端版本」里改，**改完 1 分钟内生效**。

- `latest` 留空 = 不检查，客户端不会误报
- 本地版本 < `latest` → 小程序启动弹「发现新版本」，展示 `notes`
- 本地版本 < `minVersion` 或 `force: true` → 弹窗只剩「立即更新」
- 真正的升级动作仍由平台自己完成（小程序 `applyUpdate` / Android 下载 apk）

### 3. 反馈来源记录与封禁

`POST /api/feedback` 落库时会自动带一段 `client`：

```json
{ "ipHash": "3f9a…", "ipMasked": "203.0.113.*", "region": "CN Guangdong Shenzhen",
  "asn": 4134, "ua": "Mozilla/5.0 …", "at": "2026-12-02T10:40:00.000Z" }
```

- **不存明文 IP**：工单里只留掩码和加盐哈希
  （`ipHash = SHA-256(盐 + IP)` 的前 8 字节），能比对、不能反查。
- 提交前会查 KV `blockedIps`，命中直接返回 **403**，工单不会落库。
- 后台「审核」卡片里多了一行「来源」，带地区 + 掩码，右侧是「封禁来源 / 解封」按钮。

接口：

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/admin/block-ip` | 读封禁名单（需 `Authorization: Bearer <token>`） |
| POST | `/api/admin/block-ip` | `{ action: "block", hash, masked, region, reason }` 或 `{ action: "unblock", hash }` |

> 注意：封的是出口 IP。公司 / 学校 / 运营商 NAT 下的人会一起被拦，
> 封之前先确认这张工单确实是恶意的。

### 4. 反馈图片上传

条码类反馈（扫码查不到 / 扫出来是别的盒子）要拍通行证背面的条码照片，
以前只能挂腾讯问卷的附件，现在走站内上传：

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| POST | `/api/feedback-image` | `multipart/form-data`，字段名 `file`，返回 `{ success, url, path }` |

- 存到本仓库的 `feedback-images/YYYYMM/`，**独立分支 `feedback-images`**（首次上传时自动从 `main` 拉）。
  放独立分支是为了避免每传一张图就触发一次 CF Pages 的生产构建；raw 直链仍是公开可读的。
- 只认文件头（JPG / PNG / WEBP / GIF），单张上限 3MB，超了直接 413。
- 和文本反馈共用 KV `blockedIps` 封禁名单：被拉黑的来源传图也会 403。
- 客户端把拿到的 URL 放进 `feedback.images`，审核卡片显示缩略图，点开可看原图。

> 图片是公开的（仓库 public）。提醒用户别把无关的个人信息拍进去。
> 文本工单已迁至 KV；图片为二进制附件仍放独立分支，避免每次上传触发 main 的 Pages 构建。
