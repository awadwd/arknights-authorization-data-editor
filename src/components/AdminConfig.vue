<template>
  <div class="admin-config-container">
    <div v-if="debugInfo" style="background:#222;color:#0f0;font-family:monospace;padding:8px 12px;border-radius:4px;font-size:12px;margin-bottom:12px;word-break:break-all;">
      [DEBUG] {{ debugInfo }}
    </div>
    <div class="section-header">
      <span class="section-eyebrow">管理员</span>
      <h1 class="section-title">配置管理</h1>
      <p class="section-description">
        修改服务端配置（仓库源、可编辑文件、PR 默认分支、反馈存储等）。仅仓库所有者可操作，保存后立即生效。
      </p>
    </div>

    <!-- 权限检查中 -->
    <div v-if="!authReady" class="alert alert-info">正在检查权限...</div>

    <!-- 非 owner -->
    <div v-else-if="!isOwnerAuth" class="alert alert-warning">
      <strong>无权限</strong>：当前登录用户不是仓库所有者，无法修改。如需权限，请用 GitHub 登录用户
      <code>awadwd</code> 或 GitCode 用户 <code>huangjinzhou1</code>。
    </div>

    <template v-else>
      <div v-if="loading" class="alert alert-info">加载配置中...</div>
      <div v-if="loadError" class="alert alert-danger">{{ loadError }}</div>

      <template v-if="config">
        <!-- GitHub Repo -->
        <div class="panel">
          <h3 class="panel-title">GitHub 仓库（镜像）</h3>
          <div class="form-row">
            <div class="form-group">
              <label class="form-label">Owner</label>
              <input class="form-input" v-model="config.repoConfigs.github.owner" />
            </div>
            <div class="form-group">
              <label class="form-label">Repo</label>
              <input class="form-input" v-model="config.repoConfigs.github.repo" />
            </div>
            <div class="form-group">
              <label class="form-label">默认分支</label>
              <input class="form-input" v-model="config.repoConfigs.github.branch" />
            </div>
          </div>
        </div>

        <!-- GitCode Repo -->
        <div class="panel">
          <h3 class="panel-title">GitCode 仓库（主仓库）</h3>
          <div class="form-row">
            <div class="form-group">
              <label class="form-label">Owner</label>
              <input class="form-input" v-model="config.repoConfigs.gitcode.owner" />
            </div>
            <div class="form-group">
              <label class="form-label">Repo</label>
              <input class="form-input" v-model="config.repoConfigs.gitcode.repo" />
            </div>
            <div class="form-group">
              <label class="form-label">默认分支</label>
              <input class="form-input" v-model="config.repoConfigs.gitcode.branch" />
            </div>
          </div>
        </div>

        <!-- Editor Files -->
        <div class="panel">
          <h3 class="panel-title">可编辑文件列表</h3>
          <div class="form-group">
            <label class="form-label">文件路径（每行一个，如 <code>Box_Id.json</code>）</label>
            <textarea
              class="form-input"
              v-model="editorFilesText"
              rows="4"
              style="min-height:100px;font-family:monospace;"
            ></textarea>
            <span class="form-hint">保存时自动按行解析为数组</span>
          </div>
        </div>

        <!-- PR -->
        <div class="panel">
          <h3 class="panel-title">Pull Request 默认设置</h3>
          <div class="form-group">
            <label class="form-label">默认基础分支（PR 目标）</label>
            <input class="form-input" v-model="config.pr.defaultBaseBranch" />
            <span class="form-hint">一般填 <code>dev</code>（dev 是数据源分支，main 已设保护）</span>
          </div>
        </div>

        <!-- OAuth -->
        <div class="panel">
          <h3 class="panel-title">OAuth（GitCode clientId）</h3>
          <div class="form-group">
            <label class="form-label">GitCode OAuth Client ID</label>
            <input class="form-input" v-model="config.oauth.gitcodeClientId" />
            <span class="form-hint">公开值，前端可见。Client Secret 走环境变量，不在此展示。</span>
          </div>
        </div>

        <!-- Feedback -->
        <div class="panel">
          <h3 class="panel-title">反馈存储</h3>
          <div class="alert alert-info">
            反馈工单存于 KV（<code>AUTH_STORE</code> · <code>feedback:list</code>），不再写入仓库里的 feedback.json；
            被拒绝的工单默认保留 {{ (config.feedback && config.feedback.retentionDays) || 30 }} 天后自动清理。
          </div>
        </div>

        <!-- 自动同步 -->
        <div class="panel">
          <h3 class="panel-title">自动同步（知晓云 → kc-data）</h3>
          <div class="form-row">
            <div class="form-group">
              <label class="form-label">启用自动同步</label>
              <label class="switch">
                <input type="checkbox" v-model="config.autoSync.enabled" @change="onAutoSyncToggle" />
                <span class="slider"></span>
              </label>
              <span class="form-hint" style="display:block;margin-top:6px;">
                拨一下就直接存，不用再点页面底部的「保存配置」。
              </span>
              <div v-if="autoSyncErr" class="save-error" style="margin-top:6px;">{{ autoSyncErr }}</div>
              <div v-else-if="autoSyncMsg" class="badge badge-connected" style="margin-top:6px;">{{ autoSyncMsg }}</div>
              <div class="form-hint" style="margin-top:6px;" v-if="serverAutoSyncText">
                服务端当前：<b>{{ serverAutoSyncText }}</b>
              </div>
            </div>
            <div class="form-group">
              <label class="form-label">同步间隔（分钟）</label>
              <input class="form-input" type="number" min="5" v-model.number="config.autoSync.intervalMinutes" />
              <span class="form-hint">定时任务（Cloudflare Cron / GitHub Actions）按这个间隔跑；改了记得保存。</span>
            </div>
            <div class="form-group">
              <label class="form-label">超时判定（分钟）</label>
              <input class="form-input" type="number" min="10" v-model.number="config.autoSync.staleMinutes" />
              <span class="form-hint">超过这个时间没同步，打开本页会自动补跑一次。</span>
            </div>
          </div>

          <div class="sync-health" v-if="syncStatus">
            <div class="sync-health-row">
              <span class="k">最近同步</span>
              <strong>{{ formatTime(syncStatus.lastRunAt) }}</strong>
              <span :class="['sync-tag', stale ? 'warn' : 'ok']">
                {{ syncStatus.lastRunAt ? (stale ? '已过期 ' + ageMinutes + ' 分钟' : '正常') : '从未运行' }}
              </span>
            </div>
            <div class="sync-health-row" v-if="syncStatus.trigger">触发方式：{{ syncStatus.trigger === 'scheduler' ? '定时任务' : '手动' }} · {{ syncStatus.triggeredBy }}</div>
            <div class="sync-health-row" v-if="syncStatus.changedTables && syncStatus.changedTables.length">
              变更表：<code>{{ syncStatus.changedTables.join(', ') }}</code>
            </div>
            <div class="sync-health-row" v-if="syncStatus.prUrl">
              PR：<a :href="syncStatus.prUrl" target="_blank" rel="noopener">{{ syncStatus.prUrl }}</a>
            </div>
            <div class="sync-health-row" v-if="syncStatus.deploy && syncStatus.deploy.ok">部署钩子：已触发 Pages 重建</div>
            <div class="sync-health-row" v-if="syncStatus.deploy && syncStatus.deploy.skipped">部署钩子：未配置（仓库更新后需等 Pages 自己重建）</div>
            <div class="sync-health-row text-danger" v-if="syncStatus.skipped">上次定时任务被跳过：{{ syncStatus.skipReason }}</div>
            <div class="sync-health-row text-danger" v-if="syncStatus.pushError">推送错误：{{ syncStatus.pushError }}</div>
          </div>

          <div class="sync-tables" v-if="syncStatus && syncStatus.results && syncStatus.results.length">
            <div class="sync-tables-head">
              <span>表</span><span>状态</span><span>行数</span><span>耗时</span>
            </div>
            <div class="sync-tables-row" v-for="r in syncStatus.results" :key="r.table">
              <span>{{ r.table }}</span>
              <span :class="r.status === 'ok' ? 'ok' : 'bad'">{{ r.status === 'ok' ? '成功' : '失败' }}</span>
              <span>{{ r.count == null ? '保留旧数据' : r.count }}</span>
              <span>{{ r.ms }}ms</span>
            </div>
          </div>

          <div class="sync-scheduler">
            自动同步：<span :class="config.autoSync.enabled ? 'ok' : 'bad'">{{ config.autoSync.enabled ? '已启用（定时任务会跑）' : '已停用（定时任务会跳过）' }}</span>
            ·
            定时触发：<span :class="scheduler.syncTokenConfigured ? 'ok' : 'bad'">{{ scheduler.syncTokenConfigured ? 'SYNC_TOKEN 已配置' : 'SYNC_TOKEN 未配置' }}</span>
            ·
            部署钩子：<span :class="scheduler.deployHookConfigured ? 'ok' : 'bad'">{{ scheduler.deployHookConfigured ? '已配置' : '未配置' }}</span>
            <div class="form-hint" style="margin-top:6px;">
              未配置 SYNC_TOKEN 时，只有打开本页/手动点「立即同步」才会同步——这正是之前"自动同步没效果"的原因。
              配置方式见仓库 README 的「自动同步」章节。
            </div>
          </div>

          <div class="save-bar" style="margin-top:12px;">
            <button class="btn btn-secondary" @click="manualSync(false)" :disabled="syncing" type="button">
              {{ syncing ? '同步中...' : '立即同步一次' }}
            </button>
            <button class="btn btn-secondary" @click="manualSync(true)" :disabled="syncing" type="button">
              强制同步（忽略变更检测）
            </button>
            <span v-if="syncMsg" class="badge badge-connected">{{ syncMsg }}</span>
            <span v-if="syncError" class="save-error">{{ syncError }}</span>
          </div>
        </div>

        <!-- 数据表编辑 -->
        <div class="panel">
          <h3 class="panel-title">业务数据表（kc-data）</h3>
          <div class="form-row">
            <div class="form-group">
              <label class="form-label">选择数据表</label>
              <select class="form-input" v-model="selectedTable" @change="loadTable">
                <option value="">— 请选择 —</option>
                <option v-for="t in tablesList" :key="t" :value="t">{{ t }}（{{ tableCounts[t] || 0 }} 条）</option>
              </select>
            </div>
          </div>
          <div v-if="selectedTable" class="form-group">
            <label class="form-label">表数据（JSON 数组，保存即提 PR）</label>
            <textarea
              class="form-input"
              v-model="tableText"
              rows="12"
              style="min-height:240px;font-family:monospace;font-size:12px;"
            ></textarea>
            <div class="save-bar" style="margin-top:12px;">
              <button class="btn btn-primary" @click="saveTable" :disabled="tableSaving" type="button">
                {{ tableSaving ? '保存中...' : '保存该表' }}
              </button>
              <span v-if="tableMsg" class="badge badge-connected">{{ tableMsg }}</span>
              <span v-if="tableError" class="save-error">{{ tableError }}</span>
            </div>
          </div>
        </div>

        <!-- 客户端版本 -->
        <div class="panel">
          <h3 class="panel-title">客户端版本（更新弹窗）</h3>
          <div class="form-row">
            <div class="form-group">
              <label class="form-label">最新版本号</label>
              <input class="form-input" v-model="config.appVersion.latest" placeholder="如 1.50.56（留空 = 不检查）" />
              <span class="form-hint">客户端读 /api/app/version，本地版本低于它就弹「发现新版本」。</span>
            </div>
            <div class="form-group">
              <label class="form-label">最低可用版本</label>
              <input class="form-input" v-model="config.appVersion.minVersion" placeholder="如 1.50.40" />
              <span class="form-hint">低于这个版本不给「稍后」，只能更新。</span>
            </div>
          </div>
          <div class="form-row">
            <div class="form-group">
              <label class="form-label">强制更新</label>
              <label class="switch">
                <input type="checkbox" v-model="config.appVersion.force" />
                <span class="slider"></span>
              </label>
              <span class="form-hint">打开后弹窗只剩「立即更新」。</span>
            </div>
            <div class="form-group">
              <label class="form-label">发布日期</label>
              <input class="form-input" v-model="config.appVersion.releasedAt" placeholder="2026-12-02" />
            </div>
          </div>
          <div class="form-group">
            <label class="form-label">更新说明（一行一条）</label>
            <textarea class="form-input" rows="4" v-model="versionNotesText"
              placeholder="修复扫码查盒条码缺失&#10;抽卡价格按参考价取整"></textarea>
          </div>
        </div>

        <!-- 首页消息（近期消息卡的人工兜底） -->
        <div class="panel">
          <h3 class="panel-title">首页消息（已停用）</h3>
          <p class="form-hint" style="margin:0 0 10px;">首页现在自动展示全部符合条件的消息（活动时间段 + 置顶 / 上新 / 预售 / 参展 / 线下活动博文），不再读取下面的设置，也不需要再手动「设为首页近期消息」。</p>
          <div class="form-row">
            <div class="form-group">
              <label class="form-label">人工覆盖</label>
              <label class="switch">
                <input type="checkbox" v-model="config.homeNotice.enabled" />
                <span class="slider"></span>
              </label>
              <span class="form-hint">默认关：客户端按 Box_Id.json 的复刻/上新日期自动算，不读这里。</span>
            </div>
            <div class="form-group">
              <label class="form-label">日期</label>
              <input class="form-input" v-model="config.homeNotice.date" placeholder="2026-12-04" />
              <span class="form-hint">客户端按这个日期算「还有 N 天 / 已过去 N 天」。</span>
            </div>
          </div>
          <div class="form-group">
            <label class="form-label">标题</label>
            <input class="form-input" v-model="config.homeNotice.title" placeholder="如 39.0 复刻" />
          </div>
          <div class="form-group">
            <label class="form-label">说明（可空）</label>
            <input class="form-input" v-model="config.homeNotice.sub" placeholder="如 不思议童话满赠特典 12.04–12.17" />
          </div>
          <div class="form-group">
            <label class="form-label">跳转链接（可空）</label>
            <input class="form-input" v-model="config.homeNotice.url" placeholder="留空用客户端内置的官方旗舰店链接" />
          </div>
          <span class="form-hint">已不再影响首页显示，仅作历史配置保留。</span>
        </div>

        <!-- 活动时间段（首页信息栏上下滚动公告） -->
        <div class="panel">
          <h3 class="panel-title">活动时间段（首页滚动公告）</h3>
          <p class="form-hint" style="margin:0 0 10px;">
            微博博文里识别到的【活动时间】时间段（如 2026年12月25日~2027年1月10日）会自动进来，无需手填；
            下面可补充人工活动。显示口径：还有 N 天开始 / 今天开始 / 已开始 N 天 / 距结束 N 天 / 今天结束 / 已结束 N 天；
            结束后超过 7 天自动从信息栏下架（博文保留）。多条活动时首页上下自动滚动，也支持手动上下滑动。
          </p>
          <div class="form-group">
            <label class="form-label">多条活动自动滚动间隔（秒）</label>
            <input class="form-input" type="number" min="2" max="30" v-model.number="config.activities.rotateSeconds" style="max-width:160px;" />
          </div>
          <div v-for="(it, idx) in config.activities.items" :key="idx" class="wb-post" style="margin-bottom:10px;">
            <div class="form-row">
              <div class="form-group">
                <label class="form-label">标题</label>
                <input class="form-input" v-model="it.title" placeholder="如 39.0 上新" />
              </div>
              <div class="form-group">
                <label class="form-label">开始日期</label>
                <input class="form-input" v-model="it.start" placeholder="2026-12-25" />
              </div>
              <div class="form-group">
                <label class="form-label">结束日期</label>
                <input class="form-input" v-model="it.end" placeholder="2027-01-10" />
              </div>
            </div>
            <div class="form-row">
              <div class="form-group">
                <label class="form-label">说明（可空）</label>
                <input class="form-input" v-model="it.desc" placeholder="一句话说明" />
              </div>
              <div class="form-group">
                <label class="form-label">链接（可空）</label>
                <input class="form-input" v-model="it.url" placeholder="https://..." />
              </div>
              <div class="form-group">
                <label class="form-label">启用 / 删除</label>
                <label class="switch">
                  <input type="checkbox" v-model="it.enabled" />
                  <span class="slider"></span>
                </label>
                <button class="btn btn-secondary" type="button" @click="removeActivity(idx)">删除</button>
              </div>
            </div>
          </div>
          <button class="btn btn-secondary" type="button" @click="addActivity">+ 添加人工活动</button>
          <span class="form-hint" style="margin-left:8px;">改完点页面底部「保存配置」生效。</span>
        </div>
        <!-- 微博主图 / 博文（服务端存档） -->
        <div class="panel wb-admin">
          <div class="wb-admin-head">
            <h3 class="panel-title" style="margin:0;">微博主图 / 博文（采集存档）</h3>
            <div class="wb-admin-actions">
              <button class="btn btn-secondary" type="button" @click="loadWeibo" :disabled="weiboLoading">
                {{ weiboLoading ? '加载中...' : '刷新' }}
              </button>
              <button class="btn btn-primary" type="button" @click="weiboForceTick" :disabled="weiboTicking">
                {{ weiboTicking ? '检查中...' : '立即检查推送' }}
              </button>
            </div>
          </div>
          <p class="form-hint" style="margin:0 0 10px;">
            油猴脚本：<a :href="weiboScriptUrl" target="_blank" rel="noopener">{{ weiboScriptUrl }}</a>
            （<code>weibo.com/u/6441489862</code> 自动采集主图与博文并上传）。采集令牌共用「市价 → 千岛接入」里生成的那枚。
            客户端首页优先读这份存档，服务端为空 / 超时 / 报错再回退直链。
          </p>
          <div class="wb-auto">
            <h4 class="wb-sub">自动抓取（朝陇山官博 uid=6441489862）</h4>
            <div class="form-row">
              <div class="form-group">
                <label class="form-label">微博登录 Cookie</label>
                <input class="form-input" type="password" v-model="config.weibo.cookie"
                  :placeholder="(config.weibo.cookieConfigured || (weibo && weibo.weiboCookieConfigured)) ? '已配置（留空 = 不修改）' : '浏览器登录 weibo.com 后复制 Cookie（含 SUB=...）'" />
                <span class="form-hint">这里填的优先、保存即生效；环境变量 WEIBO_COOKIE 仅作兜底（若环境变量里存的是过期 Cookie，填这里就会覆盖它）。没配 Cookie 时自动抓取跳过，只靠油猴脚本。</span>
              </div>
              <div class="form-group">
                <label class="form-label">定时抓取（每 30 分钟）</label>
                <label class="switch">
                  <input type="checkbox" v-model="config.weibo.autoCrawl" />
                  <span class="slider"></span>
                </label>
              </div>
            </div>
            <div class="wb-admin-actions" style="margin-bottom:12px;">
              <button class="btn btn-secondary" type="button" @click="weiboCrawlNow" :disabled="weiboCroaning">{{ weiboCroaning ? '抓取中...' : '立即抓取' }}</button>
              <span v-if="weiboCrawlMsg" class="badge badge-connected">{{ weiboCrawlMsg }}</span>
            </div>

            <h4 class="wb-sub">QQ 机器人推送（只推到指定群）</h4>
            <div class="form-row">
              <div class="form-group">
                <label class="form-label">启用 QQ 推送</label>
                <label class="switch">
                  <input type="checkbox" v-model="config.qqBot.enabled" />
                  <span class="slider"></span>
                </label>
                <span class="form-hint">开启后，新采集到的上新 / 活动博文自动推送到群。</span>
              </div>
              <div class="form-group">
                <label class="form-label">AppID</label>
                <input class="form-input" v-model="config.qqBot.appId" placeholder="102141580" />
              </div>
            </div>
            <div class="form-row">
              <div class="form-group">
                <label class="form-label">AppSecret</label>
                <input class="form-input" type="password" v-model="config.qqBot.appSecret"
                  :placeholder="(config.qqBot.secretConfigured || (weibo && weibo.qq && weibo.qq.secretConfigured)) ? '已配置（留空 = 不修改）' : '建议配环境变量 QQ_BOT_APP_SECRET'" />
                <span class="form-hint">环境变量 QQ_BOT_APP_SECRET 优先；这里填的只存 KV，不进公开仓库。</span>
              </div>
              <div class="form-group">
                <label class="form-label">群号（备注）</label>
                <input class="form-input" v-model="config.qqBot.groupNumber" placeholder="1045868302" />
              </div>
            </div>
            <div class="form-row">
              <div class="form-group">
                <label class="form-label">群 OpenID（接口用）</label>
                <input class="form-input" v-model="config.qqBot.groupOpenid" placeholder="机器人入群后拿到的 group_openid" />
                <span class="form-hint">QQ 开放平台接口只认 group_openid（不认群号）；还需把调用出口 IP 加入开放平台白名单。</span>
              </div>
              <div class="form-group">
                <label class="form-label">新博文自动推送</label>
                <label class="switch">
                  <input type="checkbox" v-model="config.qqBot.pushNewPosts" />
                  <span class="slider"></span>
                </label>
              </div>
            </div>
            <div class="form-row">
              <div class="form-group">
                <label class="form-label">同时推送配图</label>
                <label class="switch">
                  <input type="checkbox" v-model="config.qqBot.pushImages" />
                  <span class="slider"></span>
                </label>
                <span class="form-hint">文本之后只推「长图信息海报」（高/宽 ≥ 1.8），自动过滤方形商品图、日期图等装饰图；每张占 1 条主动消息频次。</span>
              </div>
              <div class="form-group">
                <label class="form-label">每条博文最多推送图片数</label>
                <input class="form-input" type="number" min="0" max="18" v-model.number="config.qqBot.maxImages" placeholder="9" />
                <span class="form-hint">每条博文最多推几张长图（默认 9）；设 0 = 不推图，最多 18 张。</span>
              </div>
            </div>
            <div class="wb-admin-actions" style="margin-bottom:8px;">
              <button class="btn btn-primary" type="button" @click="qqSendTest" :disabled="qqTesting">{{ qqTesting ? '发送中...' : '发一条测试消息' }}</button>
              <button class="btn btn-secondary" type="button" @click="qqTickNow" :disabled="qqTesting">立即推送未推送博文</button>
              <span v-if="qqMsg" class="badge badge-connected">{{ qqMsg }}</span>
              <span v-if="qqErr" class="save-error">{{ qqErr }}</span>
            </div>
            <p class="form-hint" style="margin:0 0 10px;">
              先点页面底部「保存配置」再测试。{{ (weibo && weibo.qq && weibo.qq.last) ? ('最近一次 QQ 推送：' + (weibo.qq.last.ok ? '成功' : ('失败 · ' + (weibo.qq.last.error || '未知错误'))) + '（' + formatTime(new Date(weibo.qq.last.at).toISOString()) + '）') : '' }}
            </p>
          </div>
          <div v-if="weiboErr" class="alert alert-danger">{{ weiboErr }}</div>
          <div v-else-if="weiboLoading && !weibo" class="form-hint">正在读取微博存档...</div>
          <template v-else-if="weibo">
            <div class="wb-meta">
              <span>最近采集：<b>{{ weibo.updatedAt ? formatTime(new Date(weibo.updatedAt).toISOString()) : '从未' }}</b></span>
              <span>轮播主图：<b>{{ (weibo.carousel || []).length }}</b> 张</span>
              <span>博文：<b>{{ (weibo.posts || []).length }}</b> 条</span>
              <span>采集令牌：<b :class="weibo.collectToken && weibo.collectToken.set ? 'wb-ok' : 'wb-bad'">{{ weibo.collectToken && weibo.collectToken.set ? '已配置 ' + weibo.collectToken.hint : '未生成' }}</b></span>
              <span>PushPlus：<b :class="weibo.pushConfigured ? 'wb-ok' : 'wb-bad'">{{ weibo.pushConfigured ? '已配置' : '未配置' }}</b></span>
            </div>
            <div v-if="weiboTickMsg" class="badge badge-connected" style="margin-bottom:8px;">{{ weiboTickMsg }}</div>
            <div v-if="!weibo.updatedAt && !(weibo.carousel || []).length && !(weibo.posts || []).length" class="wb-empty">
              还没有采集数据：装好上面的油猴脚本 → 菜单「设置采集令牌」填入令牌 → 打开微博主页，右下角胶囊变绿后这里就会出现内容。
            </div>
            <template v-else>
              <h4 class="wb-sub">轮播主图（60 天未再出现自动清理）</h4>
              <div v-if="(weibo.carousel || []).length" class="wb-carousel">
                <a v-for="c in weibo.carousel" :key="c.id" class="wb-car" :href="c.linkUrl || 'https://weibo.com/u/6441489862'" target="_blank" rel="noopener">
                  <img :src="c.imageUrl" :alt="c.title || '主图'" loading="lazy" />
                  <div class="wb-car-meta">
                    <span class="wb-car-title">{{ c.title || '（无标题）' }}</span>
                    <span class="wb-car-life">最近出现 {{ formatTime(new Date(c.lastSeenAt).toISOString()) }} · {{ weiboClearText(c) }}</span>
                  </div>
                </a>
              </div>
              <div v-else class="wb-empty">暂无轮播主图</div>

              <h4 class="wb-sub">博文（置顶 / 【上新】优先；时间点前 12h / 到点 / 过 12h 各推一次 PushPlus）</h4>
              <div v-if="(weibo.posts || []).length" class="wb-posts">
                <div class="wb-post" v-for="p in weibo.posts" :key="p.mid">
                  <div class="wb-post-head">
                    <span v-if="p.isTop" class="wb-tag wb-tag-top">置顶</span>
                    <span v-if="p.isNew" class="wb-tag wb-tag-new">上新</span>
                    <span v-if="p.isHomeNotice" class="wb-tag wb-tag-home">首页近期消息</span>
                    <span v-if="p.targetLabel" class="wb-target">时间点 {{ p.targetLabel }}</span>
                    <span class="wb-push-flags">
                      提醒：
                      <span :class="p.notified && p.notified.pre ? 'wb-ok' : 'wb-dim'">前12h</span> /
                      <span :class="p.notified && p.notified.on ? 'wb-ok' : 'wb-dim'">到点</span> /
                      <span :class="p.notified && p.notified.after ? 'wb-ok' : 'wb-dim'">后12h</span>
                    </span>
                  </div>
                  <!-- 人工标注：提炼标题 / 关联通行证（可无限添加多条，每条盒号+消息类别） -->
                  <div class="wb-edit-row">
                    <div class="wb-edit-field wb-edit-grow">
                      <span class="wb-edit-label">人工提炼</span>
                      <input class="form-input wb-input" v-model="p.label" placeholder="如 CP33场贩（列表卡片 / 首页消息标题）" />
                    </div>
                  </div>
                  <div class="wb-links">
                    <div class="wb-link-row" v-for="(lk, li) in (p._links || [])" :key="li">
                      <div class="wb-edit-field">
                        <span class="wb-edit-label">通行证盒号 {{ li + 1 }}</span>
                        <select class="form-input wb-input" v-model="lk.box">
                          <option value="">不关联</option>
                          <option v-for="b in (weibo.boxes || [])" :key="b" :value="b">{{ b }}</option>
                          <option v-if="lk.box && (weibo.boxes || []).indexOf(lk.box) === -1" :value="lk.box">{{ lk.box }}</option>
                        </select>
                      </div>
                      <div class="wb-edit-field">
                        <span class="wb-edit-label">消息类别</span>
                        <select class="form-input wb-input" v-model="lk.cat">
                          <option value="">不选</option>
                          <option value="上新">上新</option>
                          <option value="复刻">复刻</option>
                          <option value="场贩">场贩</option>
                          <option value="其他">其他</option>
                        </select>
                      </div>
                      <div class="wb-edit-field" v-if="lk.cat === '其他'">
                        <span class="wb-edit-label">其他（填写）</span>
                        <input class="form-input wb-input" v-model="lk.catOther" placeholder="如 联动 / 直播" />
                      </div>
                      <button class="btn btn-secondary btn-sm" type="button" @click="removeWeiboLink(p, li)">删除</button>
                    </div>
                    <div class="wb-links-foot">
                      <button class="btn btn-secondary btn-sm" type="button" @click="addWeiboLink(p)">＋ 添加关联通行证</button>
                      <span class="wb-dim">关联通行证可以无限添加多条；客户端「博文详情」顶部会逐条显示为气泡，点击盒号可查看该盒详细信息</span>
                    </div>
                  </div>
                  <div class="wb-edit-actions">
                    <button class="btn btn-secondary btn-sm" type="button" @click="saveWeiboPost(p)" :disabled="weiboPostSaving === p.mid">
                      {{ weiboPostSaving === p.mid ? '保存中...' : '保存标注' }}
                    </button>
                    <button class="btn btn-sm" :class="p.isHomeNotice ? 'btn-primary' : 'btn-secondary'" type="button" @click="toggleWeiboHomeNotice(p)" :disabled="weiboPostSaving === p.mid">
                      {{ p.isHomeNotice ? '✓ 已设为首页近期消息（点击取消）' : '设为首页近期消息' }}
                    </button>
                    <span class="wb-dim">此标记已不再影响首页（首页自动展示全部符合条件的消息）</span>
                  </div>
                  <div class="wb-post-body">{{ p.text }}</div>
                  <div v-if="p.pics && p.pics.length" class="wb-pics">
                    <a v-for="(u, i) in p.pics" :key="i" :href="u" target="_blank" rel="noopener">
                      <img :src="u" loading="lazy" />
                    </a>
                  </div>
                  <div class="wb-post-foot">
                    <span class="wb-dim">发博 {{ formatTime(new Date(p.createdAt).toISOString()) }} · 采集 {{ formatTime(new Date(p.lastSeenAt).toISOString()) }}</span>
                    <a :href="p.link" target="_blank" rel="noopener">在微博打开 ↗</a>
                  </div>
                </div>
              </div>
              <div v-else class="wb-empty">暂无博文</div>
            </template>
          </template>
        </div>

        <!-- 通知 -->
        <div class="panel">
          <h3 class="panel-title">通知（PushPlus）</h3>
          <div class="form-row">
            <div class="form-group">
              <label class="form-label">PushPlus Token</label>
              <input class="form-input" type="password" v-model="config.notify.pushplusToken"
                :placeholder="config.notify.pushplusConfigured ? '已配置（留空 = 不修改）' : '粘贴 token，收到新反馈时推微信'" />
              <span class="form-hint">也可以配环境变量 PUSHPLUS_TOKEN（优先）。填在这里会写进 KV，不会进仓库。</span>
              <span class="form-hint" :style="pushState.configured ? '' : 'color:#d14808'">{{ pushStatusText }}</span>
            </div>
            <div class="form-group">
              <label class="form-label">新反馈推送</label>
              <label class="switch">
                <input type="checkbox" v-model="config.notify.feedbackPush" />
                <span class="slider"></span>
              </label>
              <span class="form-hint">关掉后只存工单，不推微信。</span>
            </div>
          </div>
          <button class="btn btn-secondary" type="button" @click="testPush" :disabled="testingPush">
            {{ testingPush ? '发送中...' : '发一条测试消息' }}
          </button>
          <span v-if="testPushMsg" class="badge badge-connected" style="margin-left:8px;">{{ testPushMsg }}</span>
          <span v-if="testPushErr" class="save-error" style="margin-left:8px;">{{ testPushErr }}</span>
          <span v-if="pushLastText" class="form-hint" style="display:block;margin-top:10px;">{{ pushLastText }}</span>
        </div>

        <!-- Save -->
        <div class="save-bar">
          <button class="btn btn-primary btn-lg" @click="save" :disabled="saving" type="button">
            {{ saving ? '保存中...' : '保存配置' }}
          </button>
          <button class="btn btn-secondary" @click="reload" :disabled="saving" type="button">
            重新加载
          </button>
          <span v-if="saveSuccess" class="badge badge-connected">✓ 已保存</span>
          <span v-if="saveError" class="save-error">{{ saveError }}</span>
        </div>
      </template>
    </template>
  </div>
</template>

<script>
import axios from 'axios'
import { getAdminConfig, setAdminConfig } from '../api/config'

const PENDING_KEY = 'auto_sync_pending_v1'

export default {
  name: 'AdminConfig',
  data() {
    return {
      authReady: false,
      isOwnerAuth: false,
      debugInfo: '',
      loading: false,
      loadError: '',
      saving: false,
      saveSuccess: false,
      saveError: '',
      config: null,
      editorFilesText: '',
      // 同步
      syncStatus: null,
      syncing: false,
      syncMsg: '',
      syncError: '',
      stale: false,
      ageMinutes: null,
      scheduler: { syncTokenConfigured: false, deployHookConfigured: false },
      autoHealed: false,
      // 数据表
      tablesList: [],
      tableCounts: {},
      selectedTable: '',
      tableText: '',
      tableSaving: false,
      tableMsg: '',
      tableError: '',
      // 自动同步开关：独立保存通道 + 服务端回显
      autoSyncMsg: '',
      autoSyncErr: '',
      savingAutoSync: false,
      // 刚写进去、但服务端可能还没刷出来的值：{ enabled, at }
      pendingAutoSync: null,
      serverAutoSync: null,
      // 版本更新说明：textarea 用文本编辑，存的时候转数组
      versionNotesText: '',
      testingPush: false,
      testPushMsg: '',
      testPushErr: '',
      // 服务端推送诊断：有没有 token、上次真推是什么结果
      pushState: { configured: false, fromEnv: false, fromKv: false, last: null },
      // 微博采集存档（服务端 KV weibo:home）
      weibo: null,
      weiboLoading: false,
      weiboErr: '',
      weiboTicking: false,
      weiboTickMsg: '',
      weiboPostSaving: '',
      weiboCroaning: false,
      weiboCrawlMsg: '',
      qqTesting: false,
      qqMsg: '',
      qqErr: '',
    }
  },
  computed: {
    weiboScriptUrl() {
      try {
        return location.origin + '/weibo.user.js'
      } catch (e) {
        return '/weibo.user.js'
      }
    },
    pushStatusText() {
      const st = this.pushState || {}
      if (st.fromEnv) return '✓ 服务端：已配置（来自环境变量 PUSHPLUS_TOKEN）'
      if (st.fromKv) return '✓ 服务端：已配置（来自本页保存）'
      return '✗ 服务端：还没有 token，工单不会推微信'
    },
    pushLastText() {
      const l = this.pushState && this.pushState.last
      if (!l || !l.at) return ''
      const t = this.formatTime(l.at)
      if (l.ok) return '最近一次推送：' + t + ' 成功'
      if (l.skipped === 'duplicate') return '最近一次推送：' + t + ' 重复工单，已跳过'
      if (l.skipped === 'no-token') return '最近一次推送：' + t + ' 失败（当时还没有 token）'
      return '最近一次推送：' + t + ' 失败（' + (l.msg || '未知原因') + '）'
    },
    serverAutoSyncText() {
      const s = this.serverAutoSync
      if (!s) return ''
      const state = s.enabled ? '已启用' : '已停用'
      const at = s.savedAt ? '（配置写入于 ' + this.formatTime(s.savedAt) + '）' : ''
      return state + at
    },
  },
  async created() {
    // 待确认的写入要跨刷新活着：用户拨完开关马上按 F5 是最常见的操作，
    // 如果只存在内存里，刷新后就没法分辨「服务端没存下」和「KV 缓存还没刷」。
    try {
      const raw = localStorage.getItem(PENDING_KEY)
      if (raw) {
        const p = JSON.parse(raw)
        if (p && p.at && Date.now() - p.at < 5 * 60 * 1000) this.pendingAutoSync = p
        else localStorage.removeItem(PENDING_KEY)
      }
    } catch (e) {}
  },
  async mounted() {
    const tok = localStorage.getItem('gh_token') || ''
    try {
      const { data: j } = await axios.get('/api/auth/status')
      this.isOwnerAuth = !!(j && j.authenticated && j.isOwner)
      this.debugInfo = 'token=' + tok.slice(0, 8) + '... len=' + tok.length + ' | status=' + JSON.stringify(j)
    } catch (e) {
      this.debugInfo = 'token=' + tok.slice(0, 8) + '... len=' + tok.length + ' | ERROR=' + (e && e.message)
    }
    this.authReady = true
    if (this.isOwnerAuth) {
      await this.load()
      await this.loadPushState()
      await this.loadWeibo()
      await this.loadSyncStatus()
      await this.loadTables()
      // 打开本页时如果已经超过同步间隔，自动补跑一次（不依赖任何外部定时器）
      this.autoHeal()
    }
  },
  watch: {
    editorFilesText(v) {
      if (this.config && Array.isArray(this.config.editorFiles)) {
        const lines = v.split(/\r?\n/).map(s => s.trim()).filter(Boolean)
        this.config.editorFiles = lines
      }
    },
  },
  methods: {
    normalize(raw) {
      // 以服务端返回的对象为底：prices / crawl / collectToken 这些本页不编辑的块必须原样留着，
      // 否则「保存配置」一次就把它们从 KV 里冲掉（采集令牌会连带失效）。
      return {
        ...raw,
        repoConfigs: {
          github: { owner: '', repo: '', branch: 'dev', ...(raw.repoConfigs && raw.repoConfigs.github || {}) },
          gitcode: { owner: '', repo: '', branch: 'dev', ...(raw.repoConfigs && raw.repoConfigs.gitcode || {}) },
        },
        editorFiles: Array.isArray(raw.editorFiles) ? raw.editorFiles.slice() : [],
        oauth: { gitcodeClientId: '', ...(raw.oauth || {}) },
        pr: { defaultBaseBranch: 'dev', ...(raw.pr || {}) },
        feedback: { kvKey: 'feedback:list', retentionDays: 30, ...(raw.feedback || {}) },
        appVersion: {
          latest: '', minVersion: '', force: false, notes: [], releasedAt: '', apkUrl: '',
          ...(raw.appVersion || {}),
        },
        homeNotice: {
          enabled: false, title: '', date: '', sub: '', url: '',
          ...(raw.homeNotice || {}),
        },
        activities: {
          rotateSeconds: 4,
          ...(raw.activities || {}),
          items: Array.isArray(raw.activities && raw.activities.items)
            ? raw.activities.items.map((x) => ({ id: '', title: '', start: '', end: '', desc: '', url: '', enabled: true, ...(x || {}) }))
            : [],
        },
        weibo: {
          autoCrawl: true,
          ...(raw.weibo || {}),
          cookie: '',
          cookieConfigured: !!(raw.weibo && (raw.weibo.cookieConfigured || raw.weibo.cookie === '***' || raw.weibo.cookie)),
        },
        qqBot: {
          enabled: false, appId: '102141580', groupNumber: '1045868302', groupOpenid: '', pushNewPosts: true,
          pushImages: true, maxImages: 9,
          ...(raw.qqBot || {}),
          appSecret: '',
          secretConfigured: !!(raw.qqBot && (raw.qqBot.secretConfigured || raw.qqBot.appSecret === '***' || raw.qqBot.appSecret)),
        },
        // token 永远从空开始：服务端返回的是 '***'，回填进输入框再保存会把真的 token 覆盖成星号
        notify: (() => {
          const src = (raw && raw.notify) || {}
          return {
            pushplusToken: '',
            pushplusConfigured: !!src.pushplusConfigured || (!!src.pushplusToken && src.pushplusToken !== '***'),
            feedbackPush: src.feedbackPush !== false,
          }
        })(),
        autoSync: {
          enabled: true,
          intervalMinutes: 30,
          staleMinutes: 90,
          schedule: '*/30 * * * *',
          source: 'knowcloud',
          tables: ['Version', 'choearth_notice', 'more_notice', 'questionnaire', 'SearchWord_Version', 'Guess_Version', 'AiToolsConfig', '224660'],
          lastRunAt: null,
          lastTrigger: null,
          lastChanged: null,
          lastResult: null,
          ...(raw.autoSync || {}),
        },
      }
    },
    formatTime(iso) {
      if (!iso) return '从未'
      try { return new Date(iso).toLocaleString() } catch (e) { return iso }
    },
    async load() {
      this.loading = true
      this.loadError = ''
      this.saveSuccess = false
      this.saveError = ''
      try {
        const data = await getAdminConfig()
        if (data && data.success && data.config) {
          const cfg = this.normalize(data.config)
          const serverEnabled = !!(data.config.autoSync && data.config.autoSync.enabled)
          const savedAt = data.savedAt ? Date.parse(data.savedAt) : 0
          const pending = this.pendingAutoSync
          if (pending) {
            if (serverEnabled === pending.enabled) {
              // 服务端已经能看到这次的写入，确认完成
              this.setPending(null)
            } else if (!savedAt || savedAt < pending.at) {
              // 读回来的还是我们写入之前那份（KV 边缘缓存最长 60 秒）。
              // 这里绝不能用旧值把刚拨的开关顶掉——那正是「一刷新又关掉了」。
              cfg.autoSync.enabled = pending.enabled
              this.autoSyncErr = ''
              this.autoSyncMsg = '开关已写入服务端，但这次读到的还是缓存里的旧配置（KV 边缘缓存最长 60 秒），稍后刷新即为新值。'
            }
          }
          this.config = cfg
          this.editorFilesText = (cfg.editorFiles || []).join('\n')
          this.versionNotesText = (cfg.appVersion && cfg.appVersion.notes || []).join('\n')
          this.serverAutoSync = { enabled: serverEnabled, savedAt: data.savedAt || null }
        } else {
          this.loadError = '获取配置失败：' + ((data && data.error) || '未知错误')
        }
      } catch (e) {
        this.loadError = '获取配置失败：' + ((e.response && e.response.data && e.response.data.error) || e.message)
      } finally {
        this.loading = false
      }
    },
    // 自动同步开关：拨一下立刻存，不依赖页面底部的「保存配置」。
    // 前端只发 patch（autoSync 三个字段），不会把 prices / 采集令牌一起冲掉。
    async onAutoSyncToggle() {
      if (!this.config || !this.config.autoSync) return
      const enabled = !!this.config.autoSync.enabled
      this.savingAutoSync = true
      this.autoSyncErr = ''
      this.autoSyncMsg = ''
      try {
        const { data } = await axios.post('/api/admin/config', {
          patch: {
            autoSync: {
              enabled,
              intervalMinutes: this.config.autoSync.intervalMinutes,
              staleMinutes: this.config.autoSync.staleMinutes,
            },
          },
        })
        if (!data || !data.success) throw new Error((data && data.error) || '保存失败')
        const echoed = !!(data.autoSync && data.autoSync.enabled)
        const at = data.savedAt ? Date.parse(data.savedAt) : Date.now()
        this.serverAutoSync = { enabled: echoed, savedAt: data.savedAt || null }
        if (echoed !== enabled) {
          // 服务端回显跟拨的不一致：说明真的没存进去，别假装成功
          this.autoSyncErr = '服务端回显为「' + (echoed ? '启用' : '停用') + '」，与刚刚的操作不一致，请再拨一次'
          this.config.autoSync.enabled = echoed
          this.setPending(null)
        } else {
          this.setPending({ enabled, at })
          this.autoSyncMsg = enabled ? '✓ 已启用，已写入服务端' : '✓ 已停用，已写入服务端'
          setTimeout(() => { this.autoSyncMsg = '' }, 6000)
        }
      } catch (e) {
        const msg = (e.response && e.response.data && e.response.data.error) || e.message
        this.autoSyncErr = '保存失败：' + msg
        // 回弹到服务端认定的状态，避免用户以为已经生效
        this.config.autoSync.enabled = !enabled
        this.setPending(null)
      } finally {
        this.savingAutoSync = false
      }
    },
    // 记住「我刚写进去、但服务端可能还没刷出来」的值（跨刷新有效）
    setPending(p) {
      this.pendingAutoSync = p
      try {
        if (p) localStorage.setItem(PENDING_KEY, JSON.stringify(p))
        else localStorage.removeItem(PENDING_KEY)
      } catch (e) {}
    },
    async loadSyncStatus() {
      try {
        const { data } = await axios.get('/api/admin/sync-status')
        if (data && data.success) {
          this.syncStatus = data.status || null
          this.stale = !!data.stale
          this.ageMinutes = data.ageMinutes
          this.scheduler = data.scheduler || this.scheduler
          if (data.autoSync && this.config) {
            this.config.autoSync.lastRunAt = data.autoSync.lastRunAt
            this.config.autoSync.lastTrigger = data.autoSync.lastTrigger
            // 只有在没有待确认写入时才用它刷新「服务端当前」，避免旧缓存盖掉刚拨的开关
            if (!this.pendingAutoSync) {
              this.serverAutoSync = {
                enabled: !!data.autoSync.enabled,
                savedAt: data.autoSync.savedAt || null,
              }
            }
          }
        }
      } catch (e) {}
    },
    // 自愈：页面打开时若数据已过期，静默补一次同步。
    // 作用：即使定时任务被平台限流/停用，只要有人打开后台，数据就不会一直旧着。
    async autoHeal() {
      if (this.autoHealed) return
      this.autoHealed = true
      if (!this.config || !this.config.autoSync || !this.config.autoSync.enabled) return
      if (!this.stale) return
      try {
        const { data } = await axios.post('/api/admin/sync', {})
        if (data && data.success) {
          this.syncStatus = data.status
          this.stale = false
          this.syncMsg = data.status.changed ? '已自动补同步（有更新）' : '已自动补同步（无变化）'
          setTimeout(() => { this.syncMsg = '' }, 4000)
          await this.loadSyncStatus()
          await this.loadTables()
        }
      } catch (e) { /* 静默失败，不影响页面 */ }
    },
    async manualSync(force) {
      this.syncing = true
      this.syncMsg = ''
      this.syncError = ''
      try {
        const { data } = await axios.post('/api/admin/sync', { force: !!force })
        if (data && data.success) {
          const st = data.status || {}
          this.syncStatus = st
          this.stale = false
          if (st.pushError) this.syncError = st.pushError
          else if (st.changed) this.syncMsg = '同步完成，已更新 ' + (st.changedTables || []).length + ' 张表'
          else this.syncMsg = '同步完成，数据无变化'
          setTimeout(() => { this.syncMsg = '' }, 4000)
          await this.loadSyncStatus()
          await this.loadTables()
        } else {
          this.syncError = (data && data.error) || '同步失败'
        }
      } catch (e) {
        this.syncError = (e.response && e.response.data && e.response.data.error) || e.message
      } finally {
        this.syncing = false
      }
    },
    async loadTables() {
      try {
        const { data } = await axios.get('/api/admin/tables')
        if (data && data.success) {
          this.tablesList = data.tables || []
          this.tableCounts = {}
          const d = data.data || {}
          for (const k of Object.keys(d)) this.tableCounts[k] = Array.isArray(d[k]) ? d[k].length : 0
        }
      } catch (e) {}
    },
    async loadTable() {
      if (!this.selectedTable) { this.tableText = ''; return }
      try {
        const { data } = await axios.get('/api/admin/tables')
        if (data && data.success) {
          const rows = (data.data && data.data[this.selectedTable]) || []
          this.tableText = JSON.stringify(rows, null, 2)
        }
      } catch (e) {
        this.tableError = e.message
      }
    },
    async loadPushState() {
      try {
        const { data } = await axios.get('/api/admin/push-test')
        if (data && data.success) {
          this.pushState = {
            configured: !!data.configured,
            fromEnv: !!data.fromEnv,
            fromKv: !!data.fromKv,
            last: data.last || null,
          }
        }
      } catch (e) { /* 诊断接口挂了不影响页面 */ }
    },
    addActivity() {
      if (!this.config.activities) this.config.activities = { rotateSeconds: 4, items: [] }
      if (!Array.isArray(this.config.activities.items)) this.config.activities.items = []
      this.config.activities.items.push({ id: '', title: '', start: '', end: '', desc: '', url: '', enabled: true })
    },
    removeActivity(idx) {
      if (this.config.activities && Array.isArray(this.config.activities.items)) {
        this.config.activities.items.splice(idx, 1)
      }
    },
    async weiboCrawlNow() {
      this.weiboCroaning = true
      this.weiboCrawlMsg = ''
      this.weiboErr = ''
      try {
        const { data } = await axios.post('/api/admin/weibo', { action: 'crawl' })
        const r = (data && data.result) || {}
        if (r.ok) {
          this.weiboCrawlMsg = '抓取完成：命中 ' + (r.scanned || 0) + ' 条，新增 ' + ((r.stats && r.stats.postsAdded) || 0) + ' 条'
        } else if (r.skipped) {
          this.weiboCrawlMsg = '跳过：' + (r.skipped === 'no-cookie' ? '未配置微博 Cookie' : r.skipped)
        } else {
          this.weiboCrawlMsg = '抓取失败：' + (r.error || '未知错误')
        }
        try { await this.loadWeibo() } catch (e2) {}
        setTimeout(() => { this.weiboCrawlMsg = '' }, 9000)
      } catch (e) {
        this.weiboErr = (e.response && e.response.data && e.response.data.error) || e.message
      } finally {
        this.weiboCroaning = false
      }
    },
    async qqSendTest() {
      this.qqTesting = true
      this.qqMsg = ''
      this.qqErr = ''
      try {
        const { data } = await axios.post('/api/admin/weibo', { action: 'qqTest' })
        const r = (data && data.result) || {}
        if (r.ok) {
          this.qqMsg = '测试消息已发送'
          try { await this.loadWeibo() } catch (e2) {}
        } else {
          this.qqErr = '发送失败：' + (r.error || (data && data.error) || '未知错误')
        }
      } catch (e) {
        this.qqErr = (e.response && e.response.data && e.response.data.error) || e.message
      } finally {
        this.qqTesting = false
        setTimeout(() => { this.qqMsg = '' }, 7000)
      }
    },
    async qqTickNow() {
      this.qqTesting = true
      this.qqMsg = ''
      this.qqErr = ''
      try {
        const { data } = await axios.post('/api/admin/weibo', { action: 'qqTick' })
        const r = (data && data.result) || {}
        this.qqMsg = '已推送 ' + (r.sent || 0) + ' 条' + (r.skipped ? '（' + r.skipped + '）' : '')
        if (r.error) this.qqErr = r.error
        try { await this.loadWeibo() } catch (e2) {}
        setTimeout(() => { this.qqMsg = '' }, 7000)
      } catch (e) {
        this.qqErr = (e.response && e.response.data && e.response.data.error) || e.message
      } finally {
        this.qqTesting = false
      }
    },
    async loadWeibo() {
      this.weiboLoading = true
      this.weiboErr = ''
      try {
        const { data } = await axios.get('/api/admin/weibo')
        if (data && data.success) this.weibo = this.normalizeWeibo(data)
        else this.weiboErr = (data && data.error) || '读取微博存档失败'
      } catch (e) {
        this.weiboErr = (e.response && e.response.data && e.response.data.error) || e.message
      } finally {
        this.weiboLoading = false
      }
    },
    async weiboForceTick() {
      this.weiboTicking = true
      this.weiboTickMsg = ''
      this.weiboErr = ''
      try {
        const { data } = await axios.post('/api/admin/weibo', { action: 'tick' })
        if (data && data.success) {
          const r = data.result || {}
          this.weiboTickMsg = '已检查 ' + (r.checked || 0) + ' 条博文，本次推送 ' + (r.sent || 0) + ' 条' + (r.skipped ? '（' + r.skipped + '）' : '')
          await this.loadWeibo()
          setTimeout(() => { this.weiboTickMsg = '' }, 6000)
        } else {
          this.weiboErr = (data && data.error) || '检查推送失败'
        }
      } catch (e) {
        this.weiboErr = (e.response && e.response.data && e.response.data.error) || e.message
      } finally {
        this.weiboTicking = false
      }
    },
    normalizeWeibo(data) {
      const d = data || {}
      ;(d.posts || []).forEach((p) => {
        const links = []
        const rawLinks = Array.isArray(p.passLinks)
          ? p.passLinks
          : ((p.passBox || p.passCategory) ? [{ box: p.passBox || '', category: p.passCategory || '' }] : [])
        rawLinks.forEach((it) => {
          const box = String((it && it.box) || '').trim()
          const cat = String((it && it.category) || '').trim()
          let _cat = ''
          let _catOther = ''
          if (!cat) {
            _cat = ''
          } else if (cat === '上新' || cat === '复刻' || cat === '场贩') {
            _cat = cat
          } else if (cat.indexOf('其他') === 0) {
            _cat = '其他'
            _catOther = cat.replace(/^其他\s*[:：]?\s*/, '')
          } else {
            _cat = '其他'
            _catOther = cat
          }
          if (!box && !cat) return
          links.push({ box, cat: _cat, catOther: _catOther })
        })
        p._links = links
      })
      return d
    },
    addWeiboLink(p) {
      if (!p) return
      if (!Array.isArray(p._links)) p._links = []
      p._links.push({ box: '', cat: '', catOther: '' })
    },
    removeWeiboLink(p, idx) {
      if (!p || !Array.isArray(p._links)) return
      p._links.splice(idx, 1)
    },
    async saveWeiboPost(p, extra) {
      if (!p || !p.mid || this.weiboPostSaving) return
      const passLinks = (Array.isArray(p._links) ? p._links : []).map((lk) => {
        const cat = lk.cat === '其他'
          ? ('其他' + (String(lk.catOther || '').trim() ? '：' + String(lk.catOther).trim() : ''))
          : String(lk.cat || '')
        return { box: String(lk.box || '').trim(), category: cat }
      }).filter((lk) => lk.box || lk.category)
      const payload = {
        action: 'updatePost',
        mid: p.mid,
        label: String(p.label || '').trim(),
        passLinks,
        passBox: passLinks[0] ? passLinks[0].box : '',
        passCategory: passLinks[0] ? passLinks[0].category : '',
      }
      if (extra && typeof extra.isHomeNotice === 'boolean') payload.isHomeNotice = extra.isHomeNotice
      this.weiboPostSaving = p.mid
      this.weiboErr = ''
      try {
        const { data } = await axios.post('/api/admin/weibo', payload)
        if (data && data.success) {
          this.weiboTickMsg = payload.isHomeNotice === false ? '已取消首页近期消息' : (payload.isHomeNotice === true ? '已设为首页近期消息' : '已保存博文标注')
          await this.loadWeibo()
          setTimeout(() => { this.weiboTickMsg = '' }, 4000)
        } else {
          this.weiboErr = (data && data.error) || '保存博文标注失败'
        }
      } catch (e) {
        this.weiboErr = (e.response && e.response.data && e.response.data.error) || e.message
      } finally {
        this.weiboPostSaving = ''
      }
    },
    toggleWeiboHomeNotice(p) {
      this.saveWeiboPost(p, { isHomeNotice: !p.isHomeNotice })
    },
    weiboClearText(c) {
      const exp = Number(c && c.expiresAt) || ((Number(c && c.lastSeenAt) || 0) + 60 * 24 * 3600 * 1000)
      const days = Math.ceil((exp - Date.now()) / 86400000)
      if (days <= 0) return '已到期，本次刷新后清理'
      return days + ' 天后清理'
    },
    async testPush() {
      this.testingPush = true
      this.testPushMsg = ''
      this.testPushErr = ''
      const typed = String((this.config && this.config.notify && this.config.notify.pushplusToken) || '').trim()
      const fresh = !!typed && typed !== '***'
      try {
        // 关键：输入框里刚粘贴的 token 先存进 KV 再测。
        // 原来直接打测试接口，token 还在本地、没落库，接口只会回「还没有配置 token」。
        if (fresh) {
          const saved = await setAdminConfig({
            notify: { pushplusToken: typed, feedbackPush: this.config.notify.feedbackPush !== false },
          })
          if (!saved || !saved.success) {
            this.testPushErr = (saved && saved.error) || 'token 保存失败'
            return
          }
          // 存完清空输入框（服务端返回的是 ***，回填再保存会把真 token 覆盖掉）
          this.config.notify.pushplusToken = ''
          this.config.notify.pushplusConfigured = true
        }
        // 同时把 token 放进请求体：KV 是全球最终一致，刚写完可能读到旧值
        const { data } = await axios.post('/api/admin/push-test', fresh ? { token: typed } : {})
        if (data && data.success) {
          this.testPushMsg = fresh ? '✓ 已保存并发送，去微信看看' : '✓ 已发送，去微信看看'
          setTimeout(() => { this.testPushMsg = '' }, 6000)
        } else {
          this.testPushErr = (data && data.error) || '发送失败'
        }
      } catch (e) {
        this.testPushErr = (e.response && e.response.data && e.response.data.error) || e.message
      } finally {
        this.testingPush = false
        this.loadPushState()
      }
    },
    async saveTable() {
      if (!this.selectedTable) return
      this.tableSaving = true
      this.tableMsg = ''
      this.tableError = ''
      let rows
      try {
        rows = JSON.parse(this.tableText)
        if (!Array.isArray(rows)) throw new Error('必须是 JSON 数组')
      } catch (e) {
        this.tableError = 'JSON 解析失败：' + e.message
        this.tableSaving = false
        return
      }
      try {
        const { data } = await axios.post('/api/admin/tables', { table: this.selectedTable, rows })
        if (data && data.success) {
          this.tableMsg = '已提 PR'
          setTimeout(() => { this.tableMsg = '' }, 3000)
        } else {
          this.tableError = (data && data.error) || '保存失败'
        }
      } catch (e) {
        this.tableError = (e.response && e.response.data && e.response.data.error) || e.message
      } finally {
        this.tableSaving = false
      }
    },
    reload() {
      this.saveSuccess = false
      this.saveError = ''
      this.load()
    },
    async save() {
      if (!this.config) return
      this.saving = true
      this.saveSuccess = false
      this.saveError = ''
      try {
        // 本页不管 prices（千岛令牌 / 抓取进度在「市价」页维护），
        // 所以发送前摘掉：服务端按 patch 合并，没传的块保持原样。
        const payload = { ...this.config }
        delete payload.prices
        delete payload._savedAt
        // 版本说明：textarea 文本 -> 字符串数组
        if (payload.appVersion) {
          payload.appVersion = {
            ...payload.appVersion,
            notes: String(this.versionNotesText || '')
              .split(/\r?\n/).map(s => s.trim()).filter(Boolean),
          }
        }
        // PushPlus token：留空表示「不改」，绝不能把 '' 或 '***' 写回去
        if (payload.notify) {
          const t = String(payload.notify.pushplusToken || '').trim()
          payload.notify = { ...payload.notify }
          delete payload.notify.pushplusConfigured
          if (!t || t === '***') delete payload.notify.pushplusToken
          else payload.notify.pushplusToken = t
        }
        if (payload.activities && Array.isArray(payload.activities.items)) {
          const rs = Number(payload.activities.rotateSeconds)
          payload.activities = {
            ...payload.activities,
            rotateSeconds: (Number.isFinite(rs) && rs >= 2) ? rs : 4,
            items: payload.activities.items.map((it, i) => ({
              id: String((it && it.id) || ('cfg-' + (i + 1))),
              title: String((it && it.title) || '').trim(),
              start: String((it && (it.start || it.startDate)) || '').trim(),
              end: String((it && (it.end || it.endDate)) || '').trim(),
              desc: String((it && it.desc) || '').trim(),
              url: String((it && it.url) || '').trim(),
              enabled: !it || it.enabled !== false,
            })).filter((it) => it.title || it.start),
          }
        }
        if (payload.weibo) {
          const ck = String(payload.weibo.cookie || '').trim()
          payload.weibo = { ...payload.weibo }
          delete payload.weibo.cookieConfigured
          if (!ck || ck === '***') delete payload.weibo.cookie
          else payload.weibo.cookie = ck
        }
        if (payload.qqBot) {
          const sec = String(payload.qqBot.appSecret || '').trim()
          payload.qqBot = { ...payload.qqBot }
          delete payload.qqBot.secretConfigured
          delete payload.qqBot.lastError
          delete payload.qqBot.lastPushAt
          if (!sec || sec === '***') delete payload.qqBot.appSecret
          else payload.qqBot.appSecret = sec
        }
        const data = await setAdminConfig(payload)
        if (data && data.success) {
          this.saveSuccess = true
          if (data.savedAt) {
            this.setPending({
              enabled: !!(this.config.autoSync && this.config.autoSync.enabled),
              at: Date.parse(data.savedAt) || Date.now(),
            })
            this.serverAutoSync = {
              enabled: !!(data.autoSync && data.autoSync.enabled),
              savedAt: data.savedAt,
            }
          }
          setTimeout(() => { this.saveSuccess = false }, 3000)
        } else {
          this.saveError = (data && data.error) || '保存失败'
        }
      } catch (e) {
        this.saveError = (e.response && e.response.data && e.response.data.error) || e.message
      } finally {
        this.saving = false
      }
    },
  },
}
</script>

<style scoped>
.admin-config-container {
  max-width: 960px;
  margin: 0 auto;
  padding: 24px;
}

.panel {
  background: var(--panel, white);
  border: 1px solid var(--border-light, #e0e0e0);
  border-radius: 12px;
  padding: 20px;
  margin-bottom: 16px;
}

.panel-title {
  margin: 0 0 12px;
  font-weight: 700;
}

.form-row {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(200px, 1fr));
  gap: 12px;
}

.form-group {
  margin-bottom: 8px;
}

.form-label {
  display: block;
  font-weight: 600;
  margin-bottom: 4px;
  color: var(--text-muted, #555);
  font-size: 13px;
}

.form-input {
  width: 100%;
  padding: 8px 12px;
  border: 1px solid #ddd;
  border-radius: 8px;
  font-size: 14px;
  box-sizing: border-box;
}

.form-hint {
  display: block;
  margin-top: 4px;
  font-size: 12px;
  color: var(--text-muted, #888);
}

.alert {
  padding: 12px 16px;
  border-radius: 8px;
  margin-bottom: 16px;
}

.alert-info    { background: #f0f9ff; border: 1px solid #b3e0ff; color: #0c4a6e; }
.alert-warning { background: #fef9c3; border: 1px solid #facc15; color: #713f12; }
.alert-danger  { background: #fef2f2; border: 1px solid #fecaca; color: #991b1b; }

.btn {
  padding: 8px 16px;
  border: none;
  border-radius: 8px;
  cursor: pointer;
  font-weight: 600;
}

.btn:disabled { opacity: 0.5; cursor: not-allowed; }
.btn-primary   { background: #409eff; color: white; }
.btn-secondary { background: #909399; color: white; }
.btn-lg        { padding: 12px 24px; font-size: 16px; }

.save-bar {
  display: flex;
  gap: 12px;
  align-items: center;
  flex-wrap: wrap;
  margin-top: 24px;
}

.sync-health { margin-top: 12px; font-size: 13px; }
.sync-health-row { padding: 3px 0; color: #374151; }
.sync-health-row .k { color: #6b7280; margin-right: 8px; }
.sync-tag { margin-left: 8px; font-size: 11px; padding: 1px 8px; border-radius: 999px; }
.sync-tag.ok, .ok { color: #047857; }
.sync-tag.ok { background: #ecfdf5; }
.sync-tag.warn { background: #fef3c7; color: #b45309; }
.bad { color: #b91c1c; }
.sync-tables { margin-top: 12px; border: 1px solid #eef0f2; border-radius: 8px; overflow: hidden; font-size: 12px; }
.sync-tables-head, .sync-tables-row { display: grid; grid-template-columns: 1.6fr .8fr .8fr .8fr; padding: 6px 10px; gap: 6px; }
.sync-tables-head { background: #fafbfc; font-weight: 600; color: #374151; }
.sync-tables-row { border-top: 1px solid #f3f4f6; }
.sync-scheduler { margin-top: 12px; font-size: 13px; color: #374151; }
.sync-status {
  margin-top: 12px;
  font-size: 13px;
  color: var(--text-muted, #555);
  line-height: 1.6;
}

.text-danger { color: #991b1b; }

.badge {
  display: inline-block;
  padding: 4px 12px;
  border-radius: 12px;
  font-size: 12px;
  font-weight: 600;
}

.badge-connected {
  background: #f0f9eb;
  color: #67c23a;
}

.save-error {
  color: #991b1b;
  font-size: 13px;
}

.switch {
  position: relative;
  display: inline-block;
  width: 44px;
  height: 24px;
}
.switch input { opacity: 0; width: 0; height: 0; }
.slider {
  position: absolute;
  cursor: pointer;
  inset: 0;
  background: #ccc;
  border-radius: 24px;
  transition: 0.2s;
}
.slider::before {
  content: "";
  position: absolute;
  height: 18px;
  width: 18px;
  left: 3px;
  bottom: 3px;
  background: white;
  border-radius: 50%;
  transition: 0.2s;
}
.switch input:checked + .slider { background: #409eff; }
.switch input:checked + .slider::before { transform: translateX(20px); }

/* ===== 微博采集存档面板 ===== */
.wb-admin-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
  margin-bottom: 8px;
}
.wb-admin-actions {
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
}
.wb-meta {
  display: flex;
  flex-wrap: wrap;
  gap: 6px 18px;
  font-size: 13px;
  color: #606266;
  margin-bottom: 12px;
}
.wb-ok { color: #15803d; }
.wb-bad { color: #b91c1c; }
.wb-dim { color: #909399; }
.wb-empty {
  padding: 14px 16px;
  border: 1px dashed #d4d4d8;
  border-radius: 8px;
  color: #909399;
  font-size: 13px;
  background: #fafafa;
}
.wb-sub {
  margin: 16px 0 8px;
  font-size: 14px;
  font-weight: 700;
  color: #303133;
}
.wb-carousel {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(180px, 1fr));
  gap: 10px;
}
.wb-car {
  display: flex;
  flex-direction: column;
  border: 1px solid #e4e4e7;
  border-radius: 8px;
  overflow: hidden;
  text-decoration: none;
  color: inherit;
  background: #fff;
}
.wb-car img {
  width: 100%;
  height: 108px;
  object-fit: cover;
  display: block;
  background: #f4f4f5;
}
.wb-car-meta {
  padding: 6px 8px 8px;
  display: flex;
  flex-direction: column;
  gap: 2px;
  font-size: 12px;
}
.wb-car-title {
  color: #303133;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.wb-car-life { color: #909399; font-size: 11px; }
.wb-posts {
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.wb-post {
  border: 1px solid #e4e4e7;
  border-radius: 8px;
  padding: 10px 12px;
  background: #fff;
}
.wb-post-head {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
  margin-bottom: 6px;
  font-size: 12px;
}
.wb-tag {
  color: #fff;
  border-radius: 999px;
  padding: 1px 8px;
  font-size: 11px;
  line-height: 18px;
}
.wb-tag-top { background: #303133; }
.wb-tag-new { background: #ef4444; }
.wb-target {
  color: #b45309;
  background: #fef3c7;
  border-radius: 4px;
  padding: 1px 6px;
}
.wb-push-flags { margin-left: auto; color: #606266; }
.wb-post-body {
  font-size: 13px;
  line-height: 1.65;
  color: #303133;
  white-space: pre-wrap;
  word-break: break-word;
  max-height: 140px;
  overflow: auto;
}
.wb-pics {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-top: 8px;
}
.wb-pics img {
  width: 72px;
  height: 72px;
  object-fit: cover;
  border-radius: 6px;
  background: #f4f4f5;
}
.wb-post-foot {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 10px;
  margin-top: 8px;
  font-size: 12px;
  flex-wrap: wrap;
}
.wb-post-foot a { color: #2563eb; text-decoration: none; }


/* ===== 微博博文人工标注 ===== */
.wb-tag-home { background: #e8f5e9; color: #2e7d32; }
.wb-edit-row { display: flex; flex-wrap: wrap; gap: 10px; margin: 10px 0 8px; align-items: flex-end; }
.wb-edit-field { display: flex; flex-direction: column; gap: 4px; min-width: 120px; }
.wb-edit-grow { flex: 1 1 220px; }
.wb-edit-label { font-size: 12px; color: #7a808a; }
.wb-input { height: 34px; padding: 4px 10px; font-size: 13px; }
.wb-edit-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; margin-bottom: 10px; }
.wb-links { margin: 6px 0 8px; }
.wb-link-row { display: flex; flex-wrap: wrap; gap: 10px; align-items: flex-end; margin-bottom: 6px; }
.wb-links-foot { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; }
.btn-sm { height: 32px; padding: 0 14px; font-size: 13px; border-radius: 8px; }
</style>
