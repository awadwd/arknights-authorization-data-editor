// 微博主图 / 博文 服务端存档（KV）
// ---------------------------------------------------------------------------
// 数据来源：public/weibo.user.js（油猴脚本）在微博页面里抓取后 POST /api/weibo/ingest。
// 存 KV `weibo:home`，结构：
//   { updatedAt, carousel:[{id,imageUrl,linkUrl,title,firstSeenAt,lastSeenAt}],
//     posts:[{mid,mblogid,text,pics,createdAt,isTop,isNew,link,firstSeenAt,lastSeenAt,
//             targetTime,targetLabel,notified:{pre,on,after}}] }
// 轮播图：两个月（60 天）没再出现在采集结果里 → 清理（lastSeenAt 超过 60 天）。
// 博文：只收「置顶 / 带【上新】字样 / 手动点选添加」的（其余日常博文一律丢弃）；
//       再保留最近 120 天或仍带未来时间点的，最多 80 条。

import { detectLatestTime, detectActivityRange } from './weiboTime.js';

export const WEIBO_KV_KEY = 'weibo:home';
export const CAROUSEL_TTL_MS = 60 * 24 * 3600 * 1000;
export const POST_TTL_MS = 120 * 24 * 3600 * 1000;
const MAX_POSTS = 80;
const PROFILE = 'https://weibo.com/u/6441489862';

export function emptyWeibo() {
  return { updatedAt: 0, carousel: [], posts: [] };
}

function asArray(v) { return Array.isArray(v) ? v : []; }
function str(v) { return String(v == null ? '' : v).trim(); }
function toMs(v) {
  if (v == null || v === '') return 0;
  if (typeof v === 'number') return v < 1e12 ? v * 1000 : v;
  const t = Date.parse(v);
  return Number.isNaN(t) ? 0 : t;
}

export function normalizePostLink(p) {
  const link = str(p && p.link);
  if (link) return link;
  const mblogid = str(p && p.mblogid);
  const mid = str(p && (p.mid || p.id));
  if (mblogid) return `https://weibo.com/6441489862/${mblogid}`;
  if (mid) return `https://weibo.com/6441489862/${mid}`;
  return PROFILE;
}

function cleanPics(v) {
  const out = [];
  for (const u of asArray(v)) {
    const s = str(u);
    if (s && /^https?:\/\//i.test(s) && !out.includes(s)) out.push(s);
  }
  return out.slice(0, 24);
}

/** 只有置顶 / 【上新】 / 手动添加 / 首页消息链接指向 / 被设为首页近期消息的博文才入库（其余日常博文直接丢弃） */
export function keepPost(p) {
  return !!(p && (p.isTop || p.isNew || p.manual || p.noticeRef || p.isHomeNotice || (p.actStart && p.actEnd)));
}

// 后台人工标注的「关联通行证」：一条博文可以关联多个盒号 / 消息类别（数组，不限条数，仅做安全上限）。
// 旧数据只有单值 passBox / passCategory，这里统一归一成 [{ box, category }]。
export const MAX_PASS_LINKS = 50;

function cleanLinkText(v, max) {
  return str(v).slice(0, max);
}

/** 保存时清洗：[{ box, category }]，去掉完全重复项，最多 MAX_PASS_LINKS 条 */
export function cleanPassLinks(input) {
  const out = [];
  const seen = new Set();
  for (const raw of asArray(input)) {
    const box = cleanLinkText(raw && (raw.box != null ? raw.box : raw.passBox), 40);
    const category = cleanLinkText(raw && (raw.category != null ? raw.category : raw.passCategory), 60);
    if (!box && !category) continue;
    const key = box + '\u0000' + category;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ box, category });
    if (out.length >= MAX_PASS_LINKS) break;
  }
  return out;
}

/** 读取时归一：有 passLinks 数组就以它为准（包括空数组），否则回落到旧的单值字段 */
export function normalizePassLinks(p) {
  if (p && Array.isArray(p.passLinks)) return cleanPassLinks(p.passLinks);
  if (p && (str(p.passBox) || str(p.passCategory))) {
    return [{ box: cleanLinkText(p.passBox, 40), category: cleanLinkText(p.passCategory, 60) }];
  }
  return [];
}

/** 清理过期数据（就地修改并返回是否有变更） */
export function pruneWeibo(data, nowMs) {
  const now = Number.isFinite(nowMs) ? nowMs : Date.now();
  let changed = false;
  const car = asArray(data.carousel).filter((it) => {
    const seen = Number(it.lastSeenAt) || Number(it.firstSeenAt) || 0;
    return it && it.imageUrl && seen && now - seen <= CAROUSEL_TTL_MS;
  });
  if (car.length !== asArray(data.carousel).length) changed = true;
  data.carousel = car;

  const posts = asArray(data.posts).filter((p) => {
    if (!p || (!p.text && !(p.pics && p.pics.length))) return false;
    if (!keepPost(p)) return false;
    const created = Number(p.createdAt) || Number(p.firstSeenAt) || 0;
    const actEndTs = p.actEnd ? Date.parse(p.actEnd + 'T00:00:00+08:00') : 0;
    const futureTarget = Number(p.targetTime) > now - 2 * 24 * 3600 * 1000 || (actEndTs && actEndTs > now - 14 * 24 * 3600 * 1000);
    return futureTarget || !created || now - created <= POST_TTL_MS;
  });
  // 置顶 / 带未来时间点 / 新博文优先，其余按时间倒序，截断
  posts.sort((a, b) => {
    const actA = a.actEnd ? Date.parse(a.actEnd + 'T23:59:59+08:00') : 0;
    const actB = b.actEnd ? Date.parse(b.actEnd + 'T23:59:59+08:00') : 0;
    const fa = (a.isHomeNotice ? 4 : 0) + ((a.targetTime && a.targetTime > now) || (actA && actA > now - 7 * 24 * 3600 * 1000) || a.isTop ? 2 : 0);
    const fb = (b.isHomeNotice ? 4 : 0) + ((b.targetTime && b.targetTime > now) || (actB && actB > now - 7 * 24 * 3600 * 1000) || b.isTop ? 2 : 0);
    if (fa !== fb) return fb - fa;
    return (Number(b.createdAt) || 0) - (Number(a.createdAt) || 0);
  });
  const cut = posts.slice(0, MAX_POSTS);
  if (cut.length !== asArray(data.posts).length) changed = true;
  data.posts = cut;
  if (!Array.isArray(data.carousel)) { data.carousel = []; changed = true; }
  if (!Array.isArray(data.posts)) { data.posts = []; changed = true; }
  return changed;
}

export async function readWeibo(env, strict = false) {
  if (!env || !env.AUTH_STORE) {
    if (strict) throw new Error('storage_unavailable');
    return emptyWeibo();
  }
  try {
    const raw = await env.AUTH_STORE.get(WEIBO_KV_KEY);
    if (!raw) return emptyWeibo();
    const d = JSON.parse(raw);
    const base = emptyWeibo();
    base.updatedAt = Number(d.updatedAt) || 0;
    base.carousel = asArray(d.carousel);
    base.posts = asArray(d.posts);
    return base;
  } catch (e) {
    if (strict) throw e;
    return emptyWeibo();
  }
}

// 同一运行实例短时间复用公开博文快照，翻页不必反复读取 KV。
let pageSnapshot = null;
let pageInflight = null;
export async function readWeiboPageSnapshot(env) {
  if (!env || !env.AUTH_STORE) throw new Error('storage_unavailable');
  if (pageSnapshot && Date.now() - pageSnapshot.at < 30000) return pageSnapshot.data;
  if (pageInflight) return pageInflight;
  pageInflight = readWeibo(env, true).then(data => {
    if (data.posts.length) pageSnapshot = {at:Date.now(), data};
    return data;
  }).finally(() => { pageInflight = null; });
  return pageInflight;
}

export async function writeWeibo(env, data) {
  if (!env || !env.AUTH_STORE) return false;
  try {
    await env.AUTH_STORE.put(WEIBO_KV_KEY, JSON.stringify(data));
    pageSnapshot = null;
    return true;
  } catch (e) {
    return false;
  }
}

/**
 * 合并一次采集快照。
 * payload: { carousel:[{id,imageUrl,linkUrl,title}], posts:[{mid,mblogid,text,pics,createdAt,isTop,isNew,link}] }
 */
export async function mergeWeibo(env, payload, nowMs, opts) {
  const now = Number.isFinite(nowMs) ? nowMs : Date.now();
  const noticeCode = str(opts && opts.noticeCode);
  const store = await readWeibo(env);
  const stats = { carouselAdded: 0, postsAdded: 0, postsUpdated: 0, removedCarousel: 0, removedPosts: 0 };
  const beforeCar = store.carousel.length, beforePosts = store.posts.length;

  // ---- 轮播 ----
  const carMap = new Map();
  for (const it of store.carousel) carMap.set(String(it.id), it);
  const seenCar = new Set();
  for (const raw of asArray(payload && payload.carousel)) {
    const imageUrl = str(raw && (raw.imageUrl || raw.url));
    if (!imageUrl) continue;
    const id = str(raw.id || raw.pid) || ('img:' + imageUrl.slice(-48));
    seenCar.add(id);
    const old = carMap.get(id);
    if (old) {
      old.imageUrl = imageUrl;
      old.title = str(raw.title) || old.title || '';
      old.linkUrl = str(raw.linkUrl) || old.linkUrl || PROFILE;
      old.lastSeenAt = now;
    } else {
      carMap.set(id, {
        id,
        imageUrl,
        linkUrl: str(raw.linkUrl) || PROFILE,
        title: str(raw.title) || '',
        firstSeenAt: now,
        lastSeenAt: now,
      });
      stats.carouselAdded++;
    }
  }
  store.carousel = Array.from(carMap.values());

  // ---- 博文 ----
  // 历史存量里混进来的日常博文先清掉（规则：只留 置顶 / 【上新】 / 手动添加）
  const postMap = new Map();
  for (const p of store.posts) {
    if (!keepPost(p)) continue;
    postMap.set(String(p.mid || p.mblogid), p);
  }
  for (const raw of asArray(payload && payload.posts)) {
    const mid = str(raw.mid || raw.id || raw.mblogid);
    const text = str(raw.text || raw.text_raw);
    const pics = cleanPics(raw.pics);
    if (!mid || (!text && !pics.length)) continue;
    const old = postMap.get(mid);
    const manual = !!(raw.manual || raw.isManual || (old && old.manual));
    const isNew = raw.isNew != null ? !!raw.isNew : /【上新】|#上新#/i.test(text);
    const createdAt = toMs(raw.createdAt || raw.created_at) || (old && old.createdAt) || now;
    const isTop = !!(raw.isTop || raw.pinned || raw.top);
    // 后台「首页消息」配的跳转链接指向的那条博文：即使不是置顶/上新也要留住（客户端「看详情」要用）
    const noticeRef = !!noticeCode && (str(raw.mblogid) === noticeCode || mid === noticeCode);
    const act = detectActivityRange(text, now);
    // 只要 置顶 / 【上新】 / 手动点选 / 首页消息引用 / 带活动时间段；其余日常博文直接跳过（不新增、同 mid 也不再更新）
    if (!isTop && !isNew && !manual && !noticeRef && !act) continue;
    const link = normalizePostLink(Object.assign({}, raw, { mid }));
    const tgt = detectLatestTime(text, now);
    const notified = (old && old.notified) || { pre: false, on: false, after: false };
    if (old) {
      const changed = old.text !== text || JSON.stringify(old.pics || []) !== JSON.stringify(pics) || old.isTop !== isTop || old.actStart !== (act ? act.startDate : '');
      if (changed) stats.postsUpdated++;
      const newlyTop = !old.isTop && isTop;
      old.text = text;
      old.pics = pics;
      old.isNew = isNew;
      old.isTop = isTop;
      // 新置顶的博文值得再推一次 QQ（先清掉旧的已推标记，让 tickQqPush 按置顶规则处理）
      if (newlyTop && old.notified && old.notified.qq) {
        old.notified = Object.assign({}, old.notified, { qq: false });
      }
      old.manual = manual;
      old.noticeRef = !!(old.noticeRef || noticeRef);
      old.link = link;
      old.createdAt = createdAt;
      old.lastSeenAt = now;
      old.actStart = act ? act.startDate : '';
      old.actEnd = act ? act.endDate : '';
      old.actLabel = act ? `${act.startLabel} ~ ${act.endLabel}` : '';
      // 博文文本改了：重新识别时间点；时间点变了就重置已通知标记
      const newTs = tgt ? tgt.ts : 0;
      if (newTs !== (Number(old.targetTime) || 0)) {
        old.targetTime = newTs;
        old.targetLabel = tgt ? tgt.label : '';
        old.notified = { pre: false, on: false, after: false };
      }
    } else {
      postMap.set(mid, {
        mid,
        mblogid: str(raw.mblogid),
        text,
        pics,
        createdAt,
        isTop,
        isNew,
        manual,
        noticeRef,
        link,
        firstSeenAt: now,
        lastSeenAt: now,
        targetTime: tgt ? tgt.ts : 0,
        targetLabel: tgt ? tgt.label : '',
        actStart: act ? act.startDate : '',
        actEnd: act ? act.endDate : '',
        actLabel: act ? `${act.startLabel} ~ ${act.endLabel}` : '',
        notified,
      });
      stats.postsAdded++;
    }
  }
  store.posts = Array.from(postMap.values());
  store.updatedAt = now;
  pruneWeibo(store, now);
  stats.removedCarousel = Math.max(0, beforeCar + stats.carouselAdded - store.carousel.length);
  stats.removedPosts = Math.max(0, beforePosts + stats.postsAdded - store.posts.length);
  await writeWeibo(env, store);
  return { store, stats };
}
