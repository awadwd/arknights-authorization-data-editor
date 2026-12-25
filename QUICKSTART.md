# Quick Start Guide — Arknights Tool Editor

## 本地运行

```bash
git clone https://github.com/awadwd/arknights-authorization-data-editor.git
cd arknights-authorization-data-editor
npm install
npm run dev
```

打开 http://localhost:5173 。

- 依赖：Node.js 18+（建议 22）
- 完整部署（Cloudflare Pages / Worker / KV / 环境变量）见 [DEPLOY.md](DEPLOY.md)
- 功能说明见 [README.md](README.md)

## 使用要点

1. 用 GitHub 账号登录（或填 PAT），凭证只保存在本地。
2. 在编辑器里修改 `Box_Id.json`、`Version.json`、`searchWord.json`，实时校验 JSON。
3. 点「保存并创建 PR」：自动在**数据仓库** `awadwd/arknights-authorization-data` 建分支，并向其 **`dev` 分支**发起 Pull Request。

## 分支规范

| 仓库 | 规范 |
|------|------|
| 数据仓库 `awadwd/arknights-authorization-data` | 改动一律提 PR 到 `dev`；`main` 为正式版，禁止直接向 `main` 提 PR |
| 本仓库 `awadwd/arknights-authorization-data-editor` | 基于 `main` 新建分支开发，向 `main` 提 PR |

## 反馈工单

工单存 Cloudflare KV（`AUTH_STORE` · `feedback:list`），不再写入仓库中的 `feedback.json`；历史工单首次读取时自动迁入。

## 常见问题

- **鉴权失败**：确认 PAT 有 `repo` 权限且未过期。
- **创建 PR 失败**：确认目标为数据仓库 `dev` 分支、分支名不重复、账号有推送权限。
- **JSON 校验报错**：检查缺少逗号、括号未闭合、末尾多余逗号。

## 问题反馈

- GitHub Issues：<https://github.com/awadwd/arknights-authorization-data-editor/issues>
