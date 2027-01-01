// QQ 机器人（QQ 开放平台官方 API）推送封装
// ---------------------------------------------------------------------------
// 用途：朝陇山官博有新动态（上新 / 活动时间段）时，推一条文本消息到指定 QQ 群。
// 只在配置齐全时才发，失败一律返回 { ok:false, error }，绝不抛异常影响采集/首页接口。
//
// 配置（后台「配置管理 → QQ 机器人」或 KV config.qqBot）：
//   enabled      总开关
//   appId        机器人 AppID（默认 102141580）
//   appSecret    机器人 AppSecret —— 建议放环境变量 QQ_BOT_APP_SECRET（环境变量优先）
//   groupOpenid  目标群的 group_openid（机器人入群后拿到；群号只是备注，接口不认群号）
//   groupNumber  群号备注（1045868302）
//
// 接口：
//   POST https://bots.qq.com/app/getAppAccessToken  { appId, clientSecret } → access_token (7200s)
//   POST https://api.sgroup.qq.com/v2/groups/{group_openid}/messages
//        Authorization: QQBot <token>   { content, msg_type: 0, msg_seq }
//   主动消息不带 msg_id；被动回复（5 分钟内）带 msg_id。
// 注意：QQ 开放平台要求调用方出口 IP 在白名单内（否则 code 11298），需把 Cloudflare 出口加入白名单
//       （或放开 0.0.0.0/0）后才会成功。

import { getAppConfig } from './appConfig.js';
import { readWeibo, writeWeibo, pruneWeibo } from './weiboStore.js';

const TOKEN_URL = 'https://bots.qq.com/app/getAppAccessToken';
const API_BASE = 'https://api.sgroup.qq.com';
const TOKEN_KEY = 'qqbot:token';
const LAST_KEY = 'qqbot:last';
const REQUEST_TIMEOUT_MS = 8000;
const FEED_KEY = 'weibo:qq:feed';
const FEED_TTL_MS = 7 * 24 * 3600 * 1000;
const FEED_MAX = 100;
// 首次采集到的博文最多补推 36 小时内的（覆盖服务停机/首次部署），更早的不补，避免灌水
const FRESH_WINDOW_MS = 36 * 3600 * 1000;
// 单次 tick 最多占用约 22 秒；多篇待推时先把旧的发完，剩下的留给下一次定时触发
const PUSH_BUDGET_MS = 22000;

function str(v) { return String(v == null ? '' : v).trim(); }

function emptyFeed() { return { updatedAt: 0, posts: [] }; }

/** 读取 QQ 推送专用收件箱（weibo:qq:feed）：保存全部近期官博（不限置顶/上新），未推的 pushedAt=0 */
export async function readQqFeed(env) {
  if (!env || !env.AUTH_STORE) return emptyFeed();
  try {
    const raw = await env.AUTH_STORE.get(FEED_KEY);
    if (!raw) return emptyFeed();
    const d = JSON.parse(raw);
    return { updatedAt: Number(d.updatedAt) || 0, posts: Array.isArray(d.posts) ? d.posts : [] };
  } catch (e) { return emptyFeed(); }
}

export async function writeQqFeed(env, feed) {
  if (!env || !env.AUTH_STORE) return false;
  try {
    feed.updatedAt = Date.now();
    await env.AUTH_STORE.put(FEED_KEY, JSON.stringify(feed));
    return true;
  } catch (e) { return false; }
}

function cleanFeedPics(v) {
  const out = [];
  for (const u of (Array.isArray(v) ? v : [])) {
    const s = str(u);
    if (s && /^https?:\/\//i.test(s) && !out.includes(s)) out.push(s);
  }
  return out.slice(0, 24);
}

/**
 * 把一次抓取到的全部博文并入 QQ 收件箱。
 * - 以 mid 去重；已推过的（pushedAt>0）只更新正文/配图，不会重复推
 * - 旧版主存档 weibo:home 里 notified.qq=true 的博文视为已推（迁移时避免重复推）
 * - 只保留 7 天内的记录；已推记录留 3 天
 */
export async function mergeQqFeed(env, posts, nowMs, opts) {
  const now = Number.isFinite(nowMs) ? nowMs : Date.now();
  const o = opts || {};
  const feed = await readQqFeed(env);
  const map = new Map();
  for (const p of feed.posts) { if (p && p.mid) map.set(String(p.mid), p); }
  const legacyMap = new Map();
  for (const sp of ((o.store && o.store.posts) || [])) { if (sp && sp.mid) legacyMap.set(String(sp.mid), sp); }
  let added = 0, updated = 0;
  for (const raw of (Array.isArray(posts) ? posts : [])) {
    if (!raw) continue;
    const mid = str(raw.mid || raw.mblogid);
    const text = str(raw.text);
    if (!mid || !text) continue;
    const pics = cleanFeedPics(raw.pics);
    const createdAt = Number(raw.createdAt) || 0;
    const old = map.get(mid);
    if (old) {
      let changed = false;
      if (old.text !== text) { old.text = text; changed = true; }
      if (JSON.stringify(old.pics || []) !== JSON.stringify(pics)) { old.pics = pics; changed = true; }
      if (raw.actStart !== undefined && old.actStart !== (raw.actStart || '')) { old.actStart = raw.actStart || ''; changed = true; }
      if (raw.actEnd !== undefined && old.actEnd !== (raw.actEnd || '')) { old.actEnd = raw.actEnd || ''; changed = true; }
      if (old.isTop !== !!raw.isTop) { old.isTop = !!raw.isTop; changed = true; }
      old.lastSeenAt = now;
      if (changed) updated++;
      continue;
    }
    const legacy = legacyMap.get(mid);
    const legacyPushed = !!(legacy && legacy.notified && legacy.notified.qq);
    map.set(mid, {
      mid,
      mblogid: str(raw.mblogid),
      text,
      pics,
      createdAt,
      link: str(raw.link),
      actStart: str(raw.actStart),
      actEnd: str(raw.actEnd),
      isTop: !!raw.isTop,
      isNew: !!raw.isNew,
      firstSeenAt: now,
      lastSeenAt: now,
      pushedAt: legacyPushed ? (Number(legacy.firstSeenAt) || now) : 0,
      pushMode: legacyPushed ? 'legacy' : '',
      messageId: '',
    });
    added++;
  }
  const kept = [];
  for (const p of map.values()) {
    const created = Number(p.createdAt) || Number(p.firstSeenAt) || 0;
    if (Number(p.pushedAt) > 0) {
      if (now - Math.abs(Number(p.pushedAt)) <= 3 * 24 * 3600 * 1000) kept.push(p);
    } else if (!p.pushedAt || now - created <= FEED_TTL_MS) {
      kept.push(p);
    }
  }
  kept.sort((a, b) => (Number(b.createdAt) || 0) - (Number(a.createdAt) || 0));
  const cut = kept.slice(0, FEED_MAX);
  const pruned = cut.length !== feed.posts.length || kept.length !== map.size;
  if (added || updated || pruned || !feed.posts.length) {
    feed.posts = cut;
    await writeQqFeed(env, feed);
  }
  return { added, updated, pending: cut.filter((p) => p.text && !Number(p.pushedAt)).length, total: cut.length };
}

export async function resolveQqConfig(env, cfgIn) {
  let cfg = cfgIn;
  if (!cfg) { try { cfg = await getAppConfig(env); } catch (e) { cfg = null; } }
  const q = (cfg && cfg.qqBot) || {};
  const appSecret = str(env && env.QQ_BOT_APP_SECRET) || str(q.appSecret);
  const maxRaw = Number(q.maxImages);
  return {
    enabled: !!q.enabled,
    appId: str(q.appId) || str(env && env.QQ_BOT_APP_ID) || '102141580',
    appSecret,
    groupOpenid: str(q.groupOpenid),
    groupNumber: str(q.groupNumber) || '1045868302',
    pushNewPosts: q.pushNewPosts !== false,
    // 配图推送：默认开，最多 9 张（与微博九宫格习惯一致）；设 0 可完全关闭富媒体推送
    pushImages: q.pushImages !== false,
    maxImages: Number.isFinite(maxRaw) && maxRaw >= 0 ? Math.min(18, Math.floor(maxRaw)) : 9,
    secretConfigured: !!appSecret,
    groupConfigured: !!str(q.groupOpenid),
  };
}

async function fetchWithTimeout(url, opts, ms) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms || REQUEST_TIMEOUT_MS);
  try {
    return await fetch(url, Object.assign({}, opts, { signal: ctrl.signal }));
  } finally {
    clearTimeout(timer);
  }
}

async function recordLast(env, result) {
  if (!env || !env.AUTH_STORE) return;
  try {
    await env.AUTH_STORE.put(LAST_KEY, JSON.stringify(Object.assign({ at: Date.now() }, result)));
  } catch (e) { /* ignore */ }
}

export async function readQqLast(env) {
  if (!env || !env.AUTH_STORE) return null;
  try {
    const raw = await env.AUTH_STORE.get(LAST_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch (e) { return null; }
}

/** 取 access_token（KV 缓存，提前 120 秒过期）；失败返回 { error } */
export async function getQqAccessToken(env, q, force) {
  if (!q || !q.appId || !q.appSecret) return { error: 'missing_app_secret' };
  if (!force && env && env.AUTH_STORE) {
    try {
      const raw = await env.AUTH_STORE.get(TOKEN_KEY);
      if (raw) {
        const c = JSON.parse(raw);
        if (c && c.token && Number(c.exp) > Date.now() + 120000 && c.appId === q.appId) return { token: c.token };
      }
    } catch (e) { /* ignore */ }
  }
  try {
    const r = await fetchWithTimeout(TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ appId: q.appId, clientSecret: q.appSecret }),
    }, REQUEST_TIMEOUT_MS);
    const text = await r.text();
    let data = null;
    try { data = JSON.parse(text); } catch (e) { data = null; }
    const token = data && (data.access_token || data.accessToken);
    if (!r.ok || !token) {
      return { error: `token_failed:${r.status}:${String(text).slice(0, 160)}` };
    }
    const ttl = Math.max(300, Number(data.expires_in || data.expiresIn || 7200));
    if (env && env.AUTH_STORE) {
      try { await env.AUTH_STORE.put(TOKEN_KEY, JSON.stringify({ token, exp: Date.now() + ttl * 1000, appId: q.appId }), { expirationTtl: Math.min(ttl, 86400 * 30) }); } catch (e) { /* ignore */ }
    }
    return { token };
  } catch (e) {
    return { error: 'token_network:' + String((e && e.message) || e).slice(0, 120) };
  }
}

/** 发一条群文本消息。opts: { msgId } 传了就走被动回复；返回 { ok, error?, raw? } */
export async function sendQqGroupText(env, text, opts) {
  const o = opts || {};
  const q = await resolveQqConfig(env, o.cfg);
  if (!q.enabled) return { ok: false, error: 'disabled' };
  if (!q.appSecret) return { ok: false, error: 'missing_app_secret' };
  if (!q.groupOpenid) return { ok: false, error: 'missing_group_openid' };
  const content = str(text).slice(0, 1200);
  if (!content) return { ok: false, error: 'empty_text' };
  const tk = await getQqAccessToken(env, q, !!o.forceToken);
  if (!tk.token) { await recordLast(env, { ok: false, error: tk.error }); return { ok: false, error: tk.error }; }
  const body = { content, msg_type: 0, msg_seq: Math.floor(Math.random() * 1000000) };
  if (o.msgId) { body.msg_id = str(o.msgId); body.msg_seq = 1; }
  const url = `${API_BASE}/v2/groups/${encodeURIComponent(q.groupOpenid)}/messages`;
  try {
    const r = await fetchWithTimeout(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `QQBot ${tk.token}`,
        'X-Union-Appid': q.appId,
      },
      body: JSON.stringify(body),
    }, REQUEST_TIMEOUT_MS);
    const raw = await r.text();
    let data = null;
    try { data = JSON.parse(raw); } catch (e) { data = null; }
    if (r.ok && !(data && data.code && Number(data.code) !== 0)) {
      await recordLast(env, { ok: true, groupOpenid: q.groupOpenid, id: (data && data.id) || '' });
      return { ok: true, id: (data && data.id) || '' };
    }
    const err = `api_failed:${r.status}:${String(raw).slice(0, 200)}`;
    await recordLast(env, { ok: false, error: err });
    return { ok: false, error: err };
  } catch (e) {
    const err = 'network:' + String((e && e.message) || e).slice(0, 120);
    await recordLast(env, { ok: false, error: err });
    return { ok: false, error: err };
  }
}

/** 仅读取图片头部字节解析宽高（新浪图床支持 Range，不整图下载）；失败返回 null */
function parseImageSize(buf) {
  try {
    const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    // PNG: 8 字节签名 + IHDR
    if (buf.length > 24 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4E && buf[3] === 0x47) {
      return { w: dv.getUint32(16), h: dv.getUint32(20) };
    }
    // GIF
    if (buf.length > 10 && buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46) {
      return { w: dv.getUint16(6, true), h: dv.getUint16(8, true) };
    }
    // JPEG: 扫 SOF 段
    if (buf.length > 4 && buf[0] === 0xFF && buf[1] === 0xD8) {
      let i = 2;
      while (i + 9 < buf.length) {
        if (buf[i] !== 0xFF) { i += 1; continue; }
        const marker = buf[i + 1];
        if (marker === 0xFF) { i += 1; continue; }
        if (marker === 0xD8 || marker === 0x01 || (marker >= 0xD0 && marker <= 0xD7)) { i += 2; continue; }
        if (marker === 0xDA || marker === 0xD9) break; // 进入压缩数据，停止
        const len = dv.getUint16(i + 2);
        if ((marker >= 0xC0 && marker <= 0xCF) && marker !== 0xC4 && marker !== 0xC8 && marker !== 0xCC) {
          return { h: dv.getUint16(i + 5), w: dv.getUint16(i + 7) };
        }
        if (len < 2) break;
        i += 2 + len;
      }
    }
  } catch (e) { /* ignore */ }
  return null;
}

async function probeImageSize(url) {
  try {
    const r = await fetchWithTimeout(url, {
      headers: {
        Range: 'bytes=0-65535',
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
        Referer: 'https://weibo.com/',
      },
    }, 6000);
    if (!r.ok && r.status !== 206) return null;
    const ab = await r.arrayBuffer();
    return parseImageSize(new Uint8Array(ab).subarray(0, 131072));
  } catch (e) { return null; }
}

const IMG_SIZE_CACHE = new Map();
async function probeImageSizeCached(url) {
  const key = str(url);
  if (!key) return null;
  if (IMG_SIZE_CACHE.has(key)) return IMG_SIZE_CACHE.get(key);
  const size = await probeImageSize(key);
  if (size && size.w && size.h) {
    if (IMG_SIZE_CACHE.size > 400) IMG_SIZE_CACHE.clear();
    IMG_SIZE_CACHE.set(key, size);
  }
  return size;
}

/** 长图海报判定：高/宽 >= 1.8（实测朝陇山信息长图 2.9~20，方形商品图/日期图 1.0） */
const LONG_IMAGE_MIN_RATIO = 1.8;
async function isLongInfoImage(url, minRatio) {
  const size = await probeImageSize(url);
  if (!size || !size.w || !size.h) return false;
  return size.h / size.w >= (minRatio || LONG_IMAGE_MIN_RATIO);
}

/**
 * 上传并发送一张群聊图片（富媒体消息）：
 *   1) POST /v2/groups/{gid}/files { file_type:1, url, srv_send_msg:false } → file_info（ttl 24h）
 *   2) POST /v2/groups/{gid}/messages { msg_type:7, media:{ file_info } }
 * 每张图片占用 1 条主动消息频次（群维度 20/qpm、1000/天）。
 */
export async function sendQqGroupImage(env, imageUrl, opts) {
  const o = opts || {};
  const q = await resolveQqConfig(env, o.cfg);
  if (!q.enabled) return { ok: false, error: 'disabled' };
  if (!q.appSecret) return { ok: false, error: 'missing_app_secret' };
  if (!q.groupOpenid) return { ok: false, error: 'missing_group_openid' };
  const src = str(imageUrl);
  if (!/^https?:\/\//i.test(src)) return { ok: false, error: 'bad_image_url' };
  const tk = await getQqAccessToken(env, q, !!o.forceToken);
  if (!tk.token) { await recordLast(env, { ok: false, error: tk.error }); return { ok: false, error: tk.error }; }
  const gid = encodeURIComponent(q.groupOpenid);
  const headers = {
    'Content-Type': 'application/json',
    Authorization: `QQBot ${tk.token}`,
    'X-Union-Appid': q.appId,
  };
  try {
    // 1) 上传图片（由平台按 URL 下载转存）
    const upRes = await fetchWithTimeout(`${API_BASE}/v2/groups/${gid}/files`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ file_type: 1, url: src, srv_send_msg: false }),
    }, 20000);
    const upRaw = await upRes.text();
    let up = null;
    try { up = JSON.parse(upRaw); } catch (e) { up = null; }
    const fileInfo = up && up.file_info;
    if (!upRes.ok || !fileInfo) {
      const err = `img_upload_failed:${upRes.status}:${String(upRaw).slice(0, 160)}`;
      await recordLast(env, { ok: false, error: err });
      return { ok: false, error: err };
    }
    // 2) 发送富媒体消息
    const body = { msg_type: 7, media: { file_info: fileInfo }, msg_seq: Math.floor(Math.random() * 1000000) };
    const r = await fetchWithTimeout(`${API_BASE}/v2/groups/${gid}/messages`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    }, REQUEST_TIMEOUT_MS);
    const raw = await r.text();
    let data = null;
    try { data = JSON.parse(raw); } catch (e) { data = null; }
    if (r.ok && !(data && data.code && Number(data.code) !== 0)) {
      await recordLast(env, { ok: true, groupOpenid: q.groupOpenid, id: (data && data.id) || '', image: true });
      return { ok: true, id: (data && data.id) || '' };
    }
    const err = `img_send_failed:${r.status}:${String(raw).slice(0, 160)}`;
    await recordLast(env, { ok: false, error: err });
    return { ok: false, error: err };
  } catch (e) {
    const err = 'img_network:' + String((e && e.message) || e).slice(0, 120);
    await recordLast(env, { ok: false, error: err });
    return { ok: false, error: err };
  }
}

/**
 * 发一条群 Markdown 消息（msg_type 2）：
 * 文字 + 图片可以在**同一条气泡**里混排（正文里直接内联 ![..](图片URL)），
 * 不再需要「先发文字再逐张发图」。需要机器人在 QQ 开放平台开通 Markdown 消息权限。
 */
export async function sendQqGroupMarkdown(env, markdown, opts) {
  const o = opts || {};
  const q = await resolveQqConfig(env, o.cfg);
  if (!q.enabled) return { ok: false, error: 'disabled' };
  if (!q.appSecret) return { ok: false, error: 'missing_app_secret' };
  if (!q.groupOpenid) return { ok: false, error: 'missing_group_openid' };
  const md = str(markdown).slice(0, 4000);
  if (!md) return { ok: false, error: 'empty_markdown' };
  const tk = await getQqAccessToken(env, q, !!o.forceToken);
  if (!tk.token) { await recordLast(env, { ok: false, error: tk.error }); return { ok: false, error: tk.error }; }
  const body = { msg_type: 2, markdown: { content: md }, msg_seq: Math.floor(Math.random() * 1000000) };
  if (o.msgId) { body.msg_id = str(o.msgId); body.msg_seq = 1; }
  const url = `${API_BASE}/v2/groups/${encodeURIComponent(q.groupOpenid)}/messages`;
  try {
    const r = await fetchWithTimeout(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `QQBot ${tk.token}`,
        'X-Union-Appid': q.appId,
      },
      body: JSON.stringify(body),
    }, REQUEST_TIMEOUT_MS);
    const raw = await r.text();
    let data = null;
    try { data = JSON.parse(raw); } catch (e) { data = null; }
    if (r.ok && !(data && data.code && Number(data.code) !== 0)) {
      await recordLast(env, { ok: true, groupOpenid: q.groupOpenid, id: (data && data.id) || '', markdown: true });
      return { ok: true, id: (data && data.id) || '' };
    }
    const err = `md_send_failed:${r.status}:${String(raw).slice(0, 200)}`;
    await recordLast(env, { ok: false, error: err });
    return { ok: false, error: err };
  } catch (e) {
    const err = 'md_network:' + String((e && e.message) || e).slice(0, 120);
    await recordLast(env, { ok: false, error: err });
    return { ok: false, error: err };
  }
}

/**
 * 发一条群「图文卡片」消息（msg_type 8, card.type='tuwen'）：标题 + 描述(≤200字) + 封面图 + 跳转链接。
 * 展示成一张可点击的卡片，相当于「折叠摘要」，点开跳链接；无需申请模板。
 */
export async function sendQqGroupCard(env, card, opts) {
  const o = opts || {};
  const q = await resolveQqConfig(env, o.cfg);
  if (!q.enabled) return { ok: false, error: 'disabled' };
  if (!q.appSecret) return { ok: false, error: 'missing_app_secret' };
  if (!q.groupOpenid) return { ok: false, error: 'missing_group_openid' };
  const c = card || {};
  const content = {
    title: str(c.title).slice(0, 50),
    description: str(c.description).slice(0, 200),
    url: str(c.url).slice(0, 1024),
    pic_url: str(c.picUrl).slice(0, 1024),
  };
  if (!content.title || !content.description || !content.url || !content.pic_url) return { ok: false, error: 'card_fields_missing' };
  if (!/^https:\/\//.test(content.url) || !/^https:\/\//.test(content.pic_url)) return { ok: false, error: 'card_url_must_be_https' };
  const tk = await getQqAccessToken(env, q, !!o.forceToken);
  if (!tk.token) { await recordLast(env, { ok: false, error: tk.error }); return { ok: false, error: tk.error }; }
  const body = { msg_type: 8, card: { type: 'tuwen', content }, msg_seq: Math.floor(Math.random() * 1000000) };
  if (o.msgId) { body.msg_id = str(o.msgId); body.msg_seq = 1; }
  const url = `${API_BASE}/v2/groups/${encodeURIComponent(q.groupOpenid)}/messages`;
  try {
    const r = await fetchWithTimeout(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `QQBot ${tk.token}`,
        'X-Union-Appid': q.appId,
      },
      body: JSON.stringify(body),
    }, REQUEST_TIMEOUT_MS);
    const raw = await r.text();
    let data = null;
    try { data = JSON.parse(raw); } catch (e) { data = null; }
    if (r.ok && !(data && data.code && Number(data.code) !== 0)) {
      await recordLast(env, { ok: true, groupOpenid: q.groupOpenid, id: (data && data.id) || '', card: true });
      return { ok: true, id: (data && data.id) || '' };
    }
    const err = `card_send_failed:${r.status}:${String(raw).slice(0, 200)}`;
    await recordLast(env, { ok: false, error: err });
    return { ok: false, error: err };
  } catch (e) {
    const err = 'card_network:' + String((e && e.message) || e).slice(0, 120);
    await recordLast(env, { ok: false, error: err });
    return { ok: false, error: err };
  }
}

/** 由一条博文生成图文卡片内容（标题取 label/首行，描述取正文前 200 字，封面取第一张图） */
export function buildWeiboCard(post) {
  const t = String((post && post.text) || '').replace(/\r/g, '').replace(/#[^#\n]{1,40}#/g, '').replace(/[ \t]+\n/g, '\n').trim();
  let title = str(post && post.label);
  let rest = t;
  if (!title) {
    const first = str(t.split('\n')[0]);
    if (first && first.length <= 36) { title = first; rest = t.split('\n').slice(1).join('\n').trim(); }
  }
  if (!title) title = '【朝陇山新动态】';
  title = `【朝陇山】${title}`.slice(0, 50);
  const desc = rest.replace(/\n{2,}/g, '\n').replace(/\n/g, ' ').trim().slice(0, 200);
  const pics = Array.isArray(post && post.pics) ? post.pics : [];
  // 封面优先取末尾那张（朝陇山博文常把九宫格方图排前面、长图信息海报排后面）
  const pic = pics.length ? str(pics[pics.length - 1]) : '';
  const picUrl = /^https:\/\//.test(pic) ? pic : 'https://weibo.com/favicon.ico';
  const link = str(post && post.link) || 'https://weibo.com/u/6441489862';
  return { title, description: desc || '点击查看详情', url: link, picUrl };
}

/**
 * 组装一条「文字+配图」的 Markdown 消息（同一条气泡内图文混排，对应 QQ 机器人 msg_type 2）。
 * QQ Markdown 图片语法必须带尺寸 `![alt #宽px #高px](url)`：
 *   - 不写尺寸：安卓端直接降级成 "[alt]" 文字，桌面端按默认宽度压成一条细长条（实测踩过）；
 *   - 所以按真实像素等比缩放成 displayW × (displayW*h/w) 写进语法。
 * 朝陇山的长图情报海报动辄 8000~16000px 高（高/宽 5~20）。
 * 排版：长图按**行**排（最多 4 张一行、顶部对齐），同一行内统一显示高度 H、宽度按各自宽高比算，
 * 只要这一行总宽不超过气泡宽度（330px），就不会把消息拉成几十屏；图多时自动换行。
 *   - 高/宽 >= 1.8：全部内联进同一条 Markdown 气泡（用户要求图文必须在同一气泡里）；
 *   - 高/宽 < 1.8：方形商品图/九宫格拼图块，不发。
 */
const INLINE_IMG_W = 300;
const INLINE_MAX_H = 900;
const ROW_MAX_W = 330;
const ROW_MAX_IMGS = 4;
/** 把内联长图按行排版：每行最多 4 张，同高不同宽（等比），行内总宽不超过 ROW_MAX_W */
export function layoutImageRows(imgs) {
  const rows = [];
  for (let i = 0; i < imgs.length; i += ROW_MAX_IMGS) {
    const chunk = imgs.slice(i, i + ROW_MAX_IMGS);
    let sumInv = 0;
    for (const im of chunk) sumInv += im.w / im.h;
    const maxH = chunk.length === 1 ? Math.min(INLINE_MAX_H, INLINE_IMG_W * chunk[0].h / chunk[0].w) : ROW_MAX_W / sumInv;
    const H = Math.max(120, Math.min(INLINE_MAX_H, maxH));
    const row = chunk.map((im) => {
      const w = Math.max(1, Math.round(H * im.w / im.h));
      return { url: im.url, w, h: Math.round(w * im.h / im.w) };
    });
    rows.push(row);
  }
  return rows;
}
export async function buildWeiboMarkdown(post, q, opts) {
  const o = opts || {};
  let body = String((post && post.text) || '').replace(/\r/g, '')
    .replace(/#[^#\n]{1,40}#/g, '').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  // 小节标题行（如「【满赠特典】」「【明日方舟旗舰店 店铺立减】」）加粗，段落层次清楚些
  body = body.replace(/^【([^】\n]{1,18})】$/gm, '**【$1】**');
  const label = str(post && post.label);
  let title = label ? `【朝陇山】${label}` : '【朝陇山新动态】';
  if (!label) {
    // 博文首行常自带标题，如「〓朝陇山26 Dec.｜玲珑心愿〓上新」，拿来当标题并从正文去掉
    const lines = body.split('\n');
    const first = str(lines[0]);
    if (first && first.length <= 36 && /[｜|〓]|上新|预售|开售|活动/.test(first)) {
      title = first;
      body = lines.slice(1).join('\n').trim();
    }
  }
  const link = str(post && post.link) || 'https://weibo.com/u/6441489862';
  const raw = [];
  const deferred = [];
  if (q && q.pushImages && q.maxImages > 0 && Array.isArray(post && post.pics)) {
    // 并行探测图片尺寸（串行 9 张 × 超时会把一次推送拖到几十秒），结果带内存缓存
    const cand = post.pics.slice(0, Math.max(q.maxImages, 12));
    const sized = await Promise.all(cand.map(async (u) => {
      const size = await probeImageSizeCached(u);
      return size && size.w && size.h ? { url: u, w: size.w, h: size.h } : null;
    }));
    for (const it of sized) {
      if (!it) continue;
      if (raw.length >= q.maxImages) break;
      if (it.h / it.w < LONG_IMAGE_MIN_RATIO) continue;
      raw.push(it);
    }
  }
  const rows = layoutImageRows(raw);
  const lines = [];
  if (o.test) lines.push(`> 【测试】${o.testNote || '非正式上新通知'}`);
  lines.push(`### ${title}`);
  lines.push('');
  lines.push(body);
  if (post && post.actStart) { lines.push(''); lines.push(`**活动时间：** ${post.actStart} ~ ${post.actEnd || post.actStart}`); }
  if (rows.length) {
    lines.push('');
    for (const row of rows) lines.push(row.map((p) => `![图 #${p.w}px #${p.h}px](${p.url})`).join(''));
  }
  lines.push('');
  lines.push(`🔗 [查看微博原文](${link})`);
  return { content: lines.join('\n'), images: raw.length, deferred };
}

/** 组装一条朝陇山博文的推送文本（完整正文，不再截断；太长由 splitQqText 分条发） */
export function formatWeiboForQq(post, opts) {
  const o = opts || {};
  const t = String((post && post.text) || '').replace(/\r/g, '');
  const act = post && post.actStart ? `\n活动时间：${post.actStart} ~ ${post.actEnd || post.actStart}` : '';
  const body = t.replace(/#[^#\n]{1,40}#/g, '').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  const title = str(post && post.label) || '';
  const link = str(post && post.link) || 'https://weibo.com/u/6441489862';
  const head = (o.test ? '【测试】' + (o.testNote || '以下为测试推送，非正式上新通知（本条为测试内容）') + '\n' : '')
    + (title ? '【朝陇山】' + title + '\n' : '【朝陇山新动态】\n');
  return `${head}${body}${act}\n${link}`;
}

/** 按段落把长文本切成长度 <= lim 的多条消息；多条时每条带（i/n）前缀 */
export function splitQqText(text, lim) {
  const max = lim || 1000;
  const s = str(text);
  if (!s) return [];
  if (s.length <= max) return [s];
  const raw = [];
  let rest = s;
  while (rest.length > max) {
    let cut = rest.lastIndexOf('\n', max);
    if (cut < Math.floor(max * 0.5)) cut = max;
    raw.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest) raw.push(rest);
  return raw.map((p, i) => `（${i + 1}/${raw.length}）\n${p}`);
}

/** 发一条博文的完整文字：过长时自动分条顺序发送（每条都带序号），返回 { ok, parts } */
async function sendQqPostText(env, text, opts) {
  const o = opts || {};
  const parts = splitQqText(text, o.maxLen || 1000);
  const sent = [];
  for (const part of parts) {
    const r = await sendQqGroupText(env, part, { cfg: o.cfg });
    sent.push({ ok: !!r.ok, error: r.error || '' });
    if (!r.ok) return { ok: false, error: r.error || 'text_failed', parts: sent };
    if (parts.length > 1) await new Promise((res) => setTimeout(res, 600));
  }
  return { ok: true, parts: sent };
}

/** 逐张发图片消息（用于 Markdown 里内联不下的超长图，紧跟文字气泡之后） */
async function sendQqUrlImages(env, urls, opts) {
  const o = opts || {};
  const out = { images: 0, imageError: '' };
  for (const u of (Array.isArray(urls) ? urls : [])) {
    const ir = await sendQqGroupImage(env, u, { cfg: o.cfg });
    if (!ir.ok) { out.imageError = ir.error || 'image_failed'; break; }
    out.images += 1;
    await new Promise((res) => setTimeout(res, 500));
  }
  return out;
}

async function sendQqPostImages(env, post, q, opts) {
  const o = opts || {};
  const out = { images: 0, imagesSkipped: 0, imageError: '' };
  if (!(q.pushImages && q.maxImages > 0)) return out;
  if (!Array.isArray(post && post.pics) || !post.pics.length) return out;
  for (const u of post.pics) {
    if (out.images >= q.maxImages) break;
    const isLong = await isLongInfoImage(u);
    if (!isLong) { out.imagesSkipped += 1; continue; }
    const ir = await sendQqGroupImage(env, u, { cfg: o.cfg });
    if (!ir.ok) { out.imageError = ir.error || 'image_failed'; break; }
    out.images += 1;
    await new Promise((res) => setTimeout(res, 500));
  }
  return out;
}

/** 只有「置顶」或「上新 / 新品预售」类博文才值得推到群里；实物展示、抽奖结果、补款、周记表等一律不推 */
export function isQqPushWorthy(post) {
  if (!post) return false;
  if (post.isTop) return true;
  const t = String(post.text || '');
  return /上新|新品|预售|开售|贩售|发售|返场|补款|现货|预约|参展|线下活动|快闪/.test(t);
}

/**
 * 推送收件箱里所有未推过的官博到 QQ 群（按发布时间从旧到新，按时间预算分批，不丢也不重复）。
 * - 收件箱由抓取任务调用 mergeQqFeed 写入，包含官博全部新博文（不再只限「上新/置顶」）
 * - 每次只发 1 篇，发完立即落盘 pushedAt；网络/接口失败保留待推，下一次定时触发重试
 * - 首次采集时早于 36 小时的旧博文直接标记跳过，不补发历史
 * opts: { force, test, onlyMids, budgetMs }
 */
export async function tickQqPush(env, nowMs, opts) {
  const now = Number.isFinite(nowMs) ? nowMs : Date.now();
  const o = opts || {};
  let cfg = null;
  try { cfg = await getAppConfig(env); } catch (e) { cfg = null; }
  const q = await resolveQqConfig(env, cfg);
  if (o.test) {
    const r = await sendQqGroupText(env, '【方舟通行证】QQ 机器人推送测试成功 ✅', { cfg, forceToken: true });
    return Object.assign({ checked: 0, sent: 0 }, r, r.ok ? { test: true } : {});
  }
  if (!q.enabled || !q.pushNewPosts) return { ok: true, skipped: !q.enabled ? 'disabled' : 'push-off', sent: 0 };
  if (!q.appSecret) return { ok: false, skipped: 'missing_app_secret', sent: 0 };
  if (!q.groupOpenid) return { ok: false, skipped: 'missing_group_openid', sent: 0 };

  // 并发互斥：两次任务同时跑会把同一条博文推两遍（KV 非强一致，锁 + 发完立即落盘双保险）
  const lockKey = 'qqbot:tick:lock';
  let lockHeld = false;
  if (env && env.AUTH_STORE) {
    try {
      const prev = await env.AUTH_STORE.get(lockKey);
      if (prev && Number(prev) > Date.now() - 120000) {
        return { ok: true, skipped: 'locked', sent: 0, results: [] };
      }
      await env.AUTH_STORE.put(lockKey, String(Date.now()), { expirationTtl: 180 });
      lockHeld = true;
    } catch (e) { /* KV 异常不阻塞推送 */ }
  }
  let feed = emptyFeed();
  let results = [];
  let throttled = false;
  let dirty = false;
  const startedAt = Date.now();
  const budget = Number.isFinite(Number(o.budgetMs)) ? Number(o.budgetMs) : PUSH_BUDGET_MS;
  try {
    feed = await readQqFeed(env);
    const only = Array.isArray(o.onlyMids) && o.onlyMids.length ? o.onlyMids.map(String) : null;
    const pending = (feed.posts || []).filter((p) => p && p.text && (only || !Number(p.pushedAt)));
    pending.sort((a, b) => (Number(a.createdAt) || Number(a.firstSeenAt) || 0) - (Number(b.createdAt) || Number(b.firstSeenAt) || 0));
    for (const post of pending) {
      if (throttled) break;
      if (only && !only.includes(String(post.mid)) && !only.includes(String(post.mblogid))) continue;
      if (!only) {
        const created = Number(post.createdAt) || Number(post.firstSeenAt) || 0;
        if (created && now - created > FRESH_WINDOW_MS) {
          post.pushedAt = -1;
          post.pushMode = 'skipped-old';
          post.skippedAt = now;
          dirty = true;
          continue;
        }
        if (Date.now() - startedAt > budget) break; // 剩余的下一次触发继续发
      }
      const md = await buildWeiboMarkdown(post, q, {});
      const mdr = await sendQqGroupMarkdown(env, md.content, { cfg });
      const mdOk = !!mdr.ok;
      const r = mdOk ? { ok: true } : await sendQqPostText(env, formatWeiboForQq(post), { cfg });
      const row = { mid: post.mid, ok: !!r.ok, error: r.error || '', markdown: mdOk, inlineImages: md.images };
      if (!mdOk && mdr.error) row.mdError = mdr.error;
      if (r.ok) {
        post.pushedAt = now;
        post.pushMode = mdOk ? 'markdown' : 'text';
        post.messageId = (mdr && mdr.id) || '';
        dirty = true;
        // 发完立刻落盘 pushedAt：后续配图再慢也不会重复发送
        await writeQqFeed(env, feed);
        dirty = false;
        let imgs = { images: md.images, imagesSkipped: 0, imageError: '' };
        if (mdOk) {
          const def = await sendQqUrlImages(env, md.deferred, { cfg });
          imgs = { images: md.images + def.images, imagesSkipped: 0, imageError: def.imageError || '' };
        } else {
          imgs = await sendQqPostImages(env, post, q, { cfg });
        }
        row.images = imgs.images;
        if (imgs.imagesSkipped) row.imagesSkipped = imgs.imagesSkipped;
        if (imgs.imageError) row.imageError = imgs.imageError;
        if (Date.now() - startedAt < budget) await new Promise((res) => setTimeout(res, 600));
      } else {
        // 网络/接口失败：保留待推，下一次定时触发重试；本轮先停手避免刷接口
        throttled = true;
      }
      results.push(row);
    }
    if (dirty) await writeQqFeed(env, feed);
    const left = (feed.posts || []).filter((p) => p && p.text && Number(p.pushedAt) === 0).length;
    return {
      ok: results.every((r) => r.ok),
      sent: results.filter((r) => r.ok).length,
      pending: left,
      results,
      error: results.find((r) => !r.ok) ? results.find((r) => !r.ok).error : '',
    };
  } finally {
    if (lockHeld) { try { await env.AUTH_STORE.delete(lockKey); } catch (e) { /* ignore */ } }
  }
}

/**
 * 测试推送：只挑 count 篇（默认 2）可推送博文，每篇按「完整文字（可多条）→ 该篇长图」成组顺序发送，
 * 文字带【测试】开头说明；不修改 notified 状态，不影响正式推送去重。
 * opts: { count, mids }
 */
export async function tickQqPushTest(env, nowMs, opts) {
  const now = Number.isFinite(nowMs) ? nowMs : Date.now();
  const o = opts || {};
  const count = Math.min(Math.max(Math.floor(Number(o.count) || 2), 1), 5);
  let cfg = null;
  try { cfg = await getAppConfig(env); } catch (e) { cfg = null; }
  const q = await resolveQqConfig(env, cfg);
  if (!q.enabled) return { ok: false, error: 'disabled', sent: 0, results: [] };
  if (!q.appSecret) return { ok: false, error: 'missing_app_secret', sent: 0, results: [] };
  if (!q.groupOpenid) return { ok: false, error: 'missing_group_openid', sent: 0, results: [] };
  const store = await readWeibo(env);
  const all = (store.posts || []).filter((p) => p && p.text);
  let picked = [];
  if (Array.isArray(o.mids) && o.mids.length) {
    const want = o.mids.map((x) => String(x));
    picked = want.map((id) => all.find((p) => p.mblogid === id || p.mid === id)).filter(Boolean);
  } else {
    const worth = all.filter((p) => isQqPushWorthy(p));
    const withPics = worth.filter((p) => Array.isArray(p.pics) && p.pics.length);
    const byTime = (a, b) => (Number(b.createdAt) || 0) - (Number(a.createdAt) || 0);
    picked = withPics.sort(byTime).slice(0, count);
    if (picked.length < count) {
      for (const p of worth.sort(byTime)) {
        if (picked.length >= count) break;
        if (!picked.includes(p)) picked.push(p);
      }
    }
  }
  picked = picked.slice(0, count);
  const results = [];
  for (let i = 0; i < picked.length; i++) {
    const post = picked[i];
    const label = (post.label || post.mblogid || post.mid || '') + '';
    const testNote = `这是测试推送（第 ${i + 1}/${picked.length} 篇），非正式上新通知`;
    if (o.card) {
      const card = buildWeiboCard(post);
      const cr = await sendQqGroupCard(env, card, { cfg });
      results.push({ mid: post.mid, mblogid: post.mblogid, mode: 'card', ok: !!cr.ok, error: cr.error || '', card });
      if (!cr.ok) break;
      if (i < picked.length - 1) await new Promise((res) => setTimeout(res, 800));
      continue;
    }
    if (o.markdown) {
      const md = await buildWeiboMarkdown(post, q, { test: true, testNote });
      const mr = await sendQqGroupMarkdown(env, md.content, { cfg });
      const row = { mid: post.mid, mblogid: post.mblogid, mode: 'markdown', ok: !!mr.ok, error: mr.error || '', textLen: String(post.text || '').length, markdownLen: md.content.length, inlineImages: md.images, deferredImages: md.deferred.length, images: md.images };
      if (mr.ok && md.deferred.length) {
        const def = await sendQqUrlImages(env, md.deferred, { cfg });
        row.images += def.images;
        if (def.imageError) row.deferredError = def.imageError;
      }
      results.push(row);
      if (!mr.ok) break;
      if (i < picked.length - 1) await new Promise((res) => setTimeout(res, 800));
      continue;
    }
    const text = formatWeiboForQq(post, { test: true, testNote });
    const r = await sendQqPostText(env, text, { cfg });
    const row = { mid: post.mid, mblogid: post.mblogid, ok: !!r.ok, error: r.error || '', textLen: String(post.text || '').length, textParts: (r.parts || []).length };
    if (r.ok) {
      const imgs = await sendQqPostImages(env, post, q, { cfg });
      row.images = imgs.images;
      if (imgs.imagesSkipped) row.imagesSkipped = imgs.imagesSkipped;
      if (imgs.imageError) row.imageError = imgs.imageError;
    }
    results.push(row);
    if (!r.ok) break;
    if (i < picked.length - 1) await new Promise((res) => setTimeout(res, 800));
  }
  return { ok: results.every((r) => r.ok), test: true, sent: results.filter((r) => r.ok).length, results };
}


/**
 * 被动回复（QQ 群，带 msg_id）：文本消息，msg_seq 由调用方递增（同一 msg_id 每条 seq 唯一）。
 * 与主动推送共用 access_token 缓存；不写 last（避免把交互回复混进推送记录）。
 */
export async function sendQqPassiveText(env, opts) {
  const o = opts || {};
  const q = o.cfg || await resolveQqConfig(env);
  if (!q.appSecret) return { ok: false, error: 'missing_app_secret' };
  const isC2C = !!o.c2c;
  const target = isC2C ? (str(o.openid) || str(o.groupOpenid)) : (str(o.groupOpenid) || q.groupOpenid);
  const msgId = str(o.msgId);
  const content = str(o.content);
  if (!target) return { ok: false, error: isC2C ? 'missing_user_openid' : 'missing_group_openid' };
  if (!msgId) return { ok: false, error: 'missing_msg_id' };
  if (!content) return { ok: false, error: 'empty_text' };
  const tk = await getQqAccessToken(env, q, !!o.forceToken);
  if (!tk.token) return { ok: false, error: tk.error };
  const body = { content: content.slice(0, 2000), msg_type: 0, msg_id: msgId, msg_seq: Number(o.msgSeq) || 1 };
  const base = isC2C ? 'users' : 'groups';
  try {
    const r = await fetchWithTimeout(`${API_BASE}/v2/${base}/${encodeURIComponent(target)}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `QQBot ${tk.token}`, 'X-Union-Appid': q.appId },
      body: JSON.stringify(body),
    }, REQUEST_TIMEOUT_MS);
    const raw = await r.text();
    let data = null;
    try { data = JSON.parse(raw); } catch (e) { data = null; }
    if (r.ok && !(data && data.code && Number(data.code) !== 0)) return { ok: true, id: (data && data.id) || '' };
    return { ok: false, error: `passive_text_failed:${r.status}:${String(raw).slice(0, 200)}` };
  } catch (e) {
    return { ok: false, error: 'passive_text_network:' + String((e && e.message) || e).slice(0, 120) };
  }
}

/** 被动回复一张 URL 图片（群聊/单聊）：先 /files 上传拿 file_info，再以 msg_type=7 + msg_id 发送 */
export async function sendQqPassiveImage(env, opts) {
  const o = opts || {};
  const q = o.cfg || await resolveQqConfig(env);
  if (!q.appSecret) return { ok: false, error: 'missing_app_secret' };
  const isC2C = !!o.c2c;
  const target = isC2C ? (str(o.openid) || str(o.groupOpenid)) : (str(o.groupOpenid) || q.groupOpenid);
  const msgId = str(o.msgId);
  const src = str(o.imageUrl);
  if (!target) return { ok: false, error: isC2C ? 'missing_user_openid' : 'missing_group_openid' };
  if (!msgId) return { ok: false, error: 'missing_msg_id' };
  if (!/^https?:\/\//i.test(src)) return { ok: false, error: 'bad_image_url' };
  const tk = await getQqAccessToken(env, q, !!o.forceToken);
  if (!tk.token) return { ok: false, error: tk.error };
  const base = isC2C ? 'users' : 'groups';
  const targetId = encodeURIComponent(target);
  const headers = { 'Content-Type': 'application/json', Authorization: `QQBot ${tk.token}`, 'X-Union-Appid': q.appId };
  try {
    const upRes = await fetchWithTimeout(`${API_BASE}/v2/${base}/${targetId}/files`, {
      method: 'POST', headers,
      body: JSON.stringify({ file_type: 1, url: src, srv_send_msg: false }),
    }, 20000);
    const upRaw = await upRes.text();
    let up = null;
    try { up = JSON.parse(upRaw); } catch (e) { up = null; }
    const fileInfo = up && up.file_info;
    if (!upRes.ok || !fileInfo) return { ok: false, error: `passive_img_upload:${upRes.status}:${String(upRaw).slice(0, 160)}` };
    const r = await fetchWithTimeout(`${API_BASE}/v2/${base}/${targetId}/messages`, {
      method: 'POST', headers,
      body: JSON.stringify({ msg_type: 7, media: { file_info: fileInfo }, msg_id: msgId, msg_seq: Number(o.msgSeq) || 1 }),
    }, REQUEST_TIMEOUT_MS);
    const raw = await r.text();
    let data = null;
    try { data = JSON.parse(raw); } catch (e) { data = null; }
    if (r.ok && !(data && data.code && Number(data.code) !== 0)) return { ok: true, id: (data && data.id) || '' };
    return { ok: false, error: `passive_img_send:${r.status}:${String(raw).slice(0, 160)}` };
  } catch (e) {
    return { ok: false, error: 'passive_img_network:' + String((e && e.message) || e).slice(0, 120) };
  }
}

export default { tickQqPush, tickQqPushTest, sendQqGroupText, sendQqGroupImage, sendQqGroupMarkdown, sendQqGroupCard, sendQqPassiveText, sendQqPassiveImage, buildWeiboCard, buildWeiboMarkdown, formatWeiboForQq, splitQqText, resolveQqConfig, getQqAccessToken, readQqLast, readQqFeed, mergeQqFeed, isQqPushWorthy };
