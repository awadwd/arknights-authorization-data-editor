# 部署指南 — GitHub + Cloudflare Pages

## 第一步：推送到 GitHub

### 1. 在 GitHub 创建新仓库

1. 打开 https://github.com/new
2. Repository name: `arknights-tool-editor`
3. 选择 **Public**
4. **不要**勾选 "Add a README file"
5. 点击 **Create repository**

### 2. 推送代码

在本地执行：

```powershell
cd "D:\Users\huang\文档\HBuilderProjects\arknightstoolWorkspace"

# 添加远程仓库（替换 YOUR_USERNAME 为你的 GitHub 用户名）
git remote add origin https://github.com/YOUR_USERNAME/arknights-tool-editor.git

# 推送
git push -u origin master
```

---

## 第二步：创建生产环境 OAuth App

1. 打开 https://github.com/settings/developers
2. 点击 **"New OAuth App"**
3. 填写：
   - **Application name**: `Arknights Tool Editor (Production)`
   - **Homepage URL**: `https://arknights-tool-editor.pages.dev`
   - **Authorization callback URL**: `https://arknights-api.workers.dev/api/auth/callback`
4. 创建后记下 **Client ID** 和 **Client Secret**

---

## 第三步：部署后端到 Cloudflare Workers

### 方案 A：Cloudflare Workers（推荐）

1. 安装 Wrangler：
```powershell
npm install -g wrangler
```

2. 登录 Cloudflare：
```powershell
wrangler login
```

3. 创建 Worker 项目（在 server 目录）：
```powershell
cd server
wrangler init arknights-api
```

4. 配置 `wrangler.toml`：
```toml
name = "arknights-api"
main = "server.js"
compatibility_date = "2024-01-01"

[vars]
GITHUB_CLIENT_ID = "你的生产ClientID"
GITHUB_REDIRECT_URI = "https://arknights-api.workers.dev/api/auth/callback"

[[secrets]]
# 运行 wrangler secret put GITHUB_CLIENT_SECRET 设置
```

5. 设置密钥：
```powershell
wrangler secret put GITHUB_CLIENT_SECRET
# 输入你的 Client Secret
```

6. 部署：
```powershell
wrangler deploy
```

### 方案 B：Railway / Render / Fly.io（更简单）

这些平台原生支持 Node.js，直接部署 server 目录即可。

**Railway 示例**：
1. 打开 https://railway.app
2. New Project → Deploy from GitHub repo
3. 选择 `arknights-tool-editor` 仓库
4. Root Directory: `server`
5. 添加环境变量：
   - `GITHUB_CLIENT_ID`
   - `GITHUB_CLIENT_SECRET`
   - `GITHUB_REDIRECT_URI`

---

## 第四步：部署前端到 Cloudflare Pages

1. 打开 https://dash.cloudflare.com
2. 左侧菜单 → **Workers & Pages** → **Create application**
3. 选择 **Pages** → **Connect to Git**
4. 选择你的 GitHub 仓库 `arknights-tool-editor`
5. 配置构建：
   - **Production branch**: `master`
   - **Build command**: `npm run build`
   - **Build output directory**: `dist`
6. 添加环境变量：
   - `VITE_API_BASE_URL` = `https://arknights-api.workers.dev`（或你的后端地址）
   - `NODE_VERSION` = `22`
7. 点击 **Save and Deploy**

---

## 第五步：更新 OAuth App 回调地址

部署完成后，如果你的域名不是 `arknights-tool-editor.pages.dev`：

1. 回到 GitHub OAuth App 设置
2. 更新 **Homepage URL** 和 **Authorization callback URL**

---

## 最终架构

```
用户浏览器
    ↓
Cloudflare Pages (前端静态)
https://arknights-tool-editor.pages.dev
    ↓ API 调用
Cloudflare Workers (后端)
https://arknights-api.workers.dev
    ↓
GitHub API (OAuth + 仓库操作)
```

---

## 本地开发

创建 `.env` 文件：
```
VITE_API_BASE_URL=http://localhost:3000
```

启动：
```powershell
# 后端
cd server
node server.js

# 前端
npm run dev
```

---

## 注意事项

1. **Client Secret 绝对不能暴露在前端代码中**
2. **OAuth callback URL 必须和后端地址匹配**
3. **Cloudflare Workers 免费版有 10万请求/天限制**
4. **Git clone 操作可能需要优化**（Workers 有 CPU 时间限制）

---

## 快速部署（推荐）

如果觉得 Cloudflare Workers 配置复杂，可以用 **Railway**：

1. 后端：https://railway.app → 部署 server 目录
2. 前端：Cloudflare Pages → 部署根目录
3. 设置 `VITE_API_BASE_URL` 指向 Railway 后端

Railway 免费版：500小时/月，足够个人使用。

---

## 通知与客户端版本（2026-12 新增）

### 1. 新反馈工单推微信（PushPlus）

`POST /api/feedback` 把工单写进 `feedback.json` 之后，会**顺手推一条微信**给管理员：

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

- **不存明文 IP**：`feedback.json` 在公开仓库里，只留掩码和加盐哈希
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

- 存到本仓库的 `feedback-images/YYYYMM/`，**独立分支 `feedback-images`**（首次上传时自动从 master 拉）。
  放独立分支是为了避免每传一张图就触发一次 CF Pages 的生产构建；raw 直链仍是公开可读的。
- 只认文件头（JPG / PNG / WEBP / GIF），单张上限 3MB，超了直接 413。
- 和文本反馈共用 KV `blockedIps` 封禁名单：被拉黑的来源传图也会 403。
- 客户端把拿到的 URL 放进 `feedback.images`，审核卡片显示缩略图，点开可看原图。

> 图片是公开的（仓库 public）。提醒用户别把无关的个人信息拍进去。
