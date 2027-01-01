// 微博自动抓取（朝陇山官博 uid=6441489862）
// ---------------------------------------------------------------------------
// 微博网页接口现在要求登录态（游客 Cookie 只能拿到访客身份，mymblog 返回 403「请登录后使用」）。
// 所以服务端抓取需要一条登录 Cookie：
//   - 后台「微博自动抓取」里填的 config.weibo.cookie（优先，改完保存即生效）或环境变量 WEIBO_COOKIE（兜底）
//   - 浏览器登录 weibo.com 后从开发者工具复制请求头里的 Cookie（至少含 SUB=...）
// 没配 Cookie 时直接 skipped，不报错；油猴脚本 public/weibo.user.js 仍是可用的采集方式。
// 抓到后只保留：置顶 / 上新·预售·活动时间段 / 带活动时间段 的博文，再交给 mergeWeibo 入库。
// 注意 Cookie 等同于账号登录态：只存 KV，不下发任何客户端接口，也不写进仓库。

import { getAppConfig } from './appConfig.js';
import { mergeWeibo, readWeibo } from './weiboStore.js';
import { detectActivityRange } from './weiboTime.js';
import { tickWeiboPush } from './weiboPush.js';
import { tickQqPush, mergeQqFeed } from './qqBot.js';

const UID = '6441489862';
const AJAX_URL = `https://weibo.com/ajax/statuses/mymblog?uid=${UID}&page=1&feature=0`;
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36';
const CRAWL_TIMEOUT_MS = 9000;

function str(v) { return String(v == null ? '' : v).trim(); }

export async function resolveWeiboCookie(env, cfgIn) {
  // 后台配置优先：Cookie 过期频繁，后台保存后立即生效，不用改环境变量再等重新部署；
  // 后台没填时才回退到环境变量 WEIBO_COOKIE（兼容旧部署）。
  let cfg = cfgIn;
  if (!cfg) { try { cfg = await getAppConfig(env); } catch (e) { cfg = null; } }
  const fromCfg = str(cfg && cfg.weibo && cfg.weibo.cookie);
  if (fromCfg) return fromCfg;
  return str(env && env.WEIBO_COOKIE);
}

function stripHtml(s) {
  return String(s || '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}

function parseCreatedAt(v) {
  if (typeof v === 'number' && v > 0) return v < 1e12 ? v * 1000 : v;
  const t = Date.parse(str(v));
  return Number.isNaN(t) ? 0 : t;
}

function picsOf(item) {
  const out = [];
  const ids = Array.isArray(item && item.pic_ids) ? item.pic_ids : [];
  const infos = (item && item.pic_infos) || {};
  const push = (u) => {
    const s = str(u);
    if (!s) return;
    const url = s.startsWith('//') ? 'https:' + s : s;
    if (/^https?:\/\//i.test(url) && /(sinaimg\.cn|weibocdn\.com)/i.test(url) && !out.includes(url)) out.push(url);
  };
  for (const pid of ids) {
    const info = infos[pid] || {};
    const cand = (info.largest && (info.largest.url || info.largest.geo)) ||
      (info.original && (info.original.url || info.original.geo)) ||
      (info.large && (info.large.url || info.large.geo)) ||
      (info.mw2000 && (info.mw2000.url || info.mw2000.geo)) || '';
    push(cand);
    if (!cand && pid) push(`https://wx1.sinaimg.cn/large/${pid}.jpg`);
  }
  if (!out.length && Array.isArray(item && item.pics)) {
    for (const p of item.pics) push(typeof p === 'string' ? p : (p && p.url));
  }
  // 不再截断到 9 张：微博列表接口对 >9 图的博文只给前 9 张（pic_num 才是真实张数），
  // 少掉的图由 collectPicExtras 调 /ajax/statuses/show 补齐；这里保留全部。
  return out;
}

function isInterestingText(text) {
  return /【上新】|#上新#|上新|新品|预售|开售|现货|返场|活动时间|活动期间|活动日期|贩售|发售|预约/.test(text);
}

/** 把 mymblog 的 list 映射成 mergeWeibo 认识的 posts payload
 *  longTexts: { [mblogid|mid]: 全文纯文本 } —— mymblog 的 text/text_raw 对长文只给前 ~140 字，
 *  长文必须用 /ajax/statuses/longtext 补全，否则入库的就是被截断的半截话。
 *  picOverrides: { [mid]: pics[] } —— >9 图博文由详情接口补齐的全量图片列表。 */
export function mapMymblogAll(list, nowMs, longTexts, picOverrides) {
  const now = Number.isFinite(nowMs) ? nowMs : Date.now();
  const lt = longTexts && typeof longTexts === 'object' ? longTexts : {};
  const po = picOverrides && typeof picOverrides === 'object' ? picOverrides : {};
  const posts = [];
  for (const item of (Array.isArray(list) ? list : [])) {
    if (!item) continue;
    const mid = str(item.mid || item.id);
    const mblogid = str(item.mblogid);
    const full = str(lt[mblogid] || lt[mid]);
    const shortText = str(item.text_raw || stripHtml(item.text)).replace(/\u200b/g, '');
    // 有全文用全文；没有就退回短文本并去掉微博的「…全文」尾巴
    const text = (full || shortText).replace(/\u200b/g, '').replace(/…全文$/, '').trim();
    if (!mid || !text) continue;
    const isTop = !!(item.isTop || item.is_top || item.title && /置顶/.test(str(item.title.text)));
    const act = detectActivityRange(text, now);
    const isNew = isInterestingText(text);
    posts.push({
      mid,
      mblogid,
      text,
      pics: po[mid] || po[mblogid] || picsOf(item),
      createdAt: parseCreatedAt(item.created_at || item.createdAt),
      isTop,
      isNew,
      actStart: act ? act.startDate : '',
      actEnd: act ? act.endDate : '',
      link: mblogid ? `https://weibo.com/${UID}/${mblogid}` : `https://weibo.com/${UID}/${mid}`,
    });
  }
  return posts;
}

/** 主存档（客户端/首页用）：只保留置顶 / 【上新】·活动类 / 带活动时间段 */
export function mapMymblogList(list, nowMs, longTexts, picOverrides) {
  return mapMymblogAll(list, nowMs, longTexts, picOverrides)
    .filter((p) => p.isTop || p.isNew || (p.actStart && p.actEnd));
}

async function fetchWithTimeout(url, opts, ms) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms || CRAWL_TIMEOUT_MS);
  try {
    return await fetch(url, Object.assign({}, opts, { signal: ctrl.signal }));
  } finally {
    clearTimeout(timer);
  }
}

function weiboHeaders(cookie) {
  return {
    'User-Agent': UA,
    Accept: 'application/json, text/plain, */*',
    Referer: `https://weibo.com/u/${UID}`,
    Origin: 'https://weibo.com',
    'X-Requested-With': 'XMLHttpRequest',
    Cookie: cookie,
  };
}

/** 用单个 id 调一次长文接口 */
async function fetchLongTextById(id, cookie) {
  if (!id) return '';
  try {
    const r = await fetchWithTimeout(`https://weibo.com/ajax/statuses/longtext?id=${encodeURIComponent(id)}`, {
      headers: weiboHeaders(cookie),
    }, 6000);
    if (!r.ok) return '';
    const j = await r.json();
    const d = (j && j.data) || {};
    const raw = d.longTextContent_raw || d.longTextContent || '';
    return stripHtml(raw).trim();
  } catch (e) {
    return '';
  }
}

/** 取单条长文全文：mblogid 与数字 mid 都试一遍（不同接口对 id 的接受度不一样） */
async function fetchLongText(mblogid, mid, cookie) {
  const ids = [];
  if (mblogid) ids.push(mblogid);
  if (mid && mid !== mblogid) ids.push(mid);
  for (const id of ids) {
    const full = await fetchLongTextById(id, cookie);
    if (full) return full;
  }
  return '';
}

/** 用单个 id 调一次博文详情接口，拿到完整 pic_ids / pic_infos（列表接口对 >9 图只给前 9 张） */
async function fetchStatusDetailById(id, cookie) {
  if (!id) return null;
  try {
    const r = await fetchWithTimeout(`https://weibo.com/ajax/statuses/show?id=${encodeURIComponent(id)}&locale=zh-CN`, {
      headers: weiboHeaders(cookie),
    }, 6000);
    if (!r.ok) return null;
    const j = await r.json();
    const d = j && (j.data || j);
    return d && typeof d === 'object' ? d : null;
  } catch (e) {
    return null;
  }
}

/** 详情接口 mblogid / 数字 mid 都试一遍 */
async function fetchStatusDetail(mblogid, mid, cookie) {
  const ids = [];
  if (mblogid) ids.push(mblogid);
  if (mid && mid !== mblogid) ids.push(mid);
  for (const id of ids) {
    const d = await fetchStatusDetailById(id, cookie);
    if (d && Array.isArray(d.pic_ids) && d.pic_ids.length) return d;
  }
  return null;
}

/**
 * 列表接口对图片 >9 张的博文只给前 9 张（pic_ids/pic_infos 都被截断，pic_num 才是真实张数），
 * 例如 9 宫格拼图海报 + 4 张长图公告 = 13 张，后 4 张长图就丢了。
 * 这里挑出 pic_num 大于实际拿到的图片数的条目，调详情接口补齐全量图片。
 */
async function collectPicExtras(list, cookie, diag) {
  const out = {};
  const jobs = [];
  for (const item of (Array.isArray(list) ? list : [])) {
    if (!item) continue;
    const mblogid = str(item.mblogid);
    const mid = str(item.mid || item.id);
    const id = mblogid || mid;
    if (!id) continue;
    const base = picsOf(item);
    const picNum = Number(item.pic_num) || 0;
    if (diag && (picNum || base.length)) diag.push({ id, picNum, base: base.length });
    if (picNum <= base.length) continue;
    jobs.push(fetchStatusDetail(mblogid, mid, cookie).then((detail) => {
      const full = detail ? picsOf(detail) : [];
      if (full.length > base.length) out[mid || id] = full;
      if (diag) diag.push({ id, mid, picNum, base: base.length, detail: detail ? 'ok' : 'null', got: full.length });
    }));
  }
  if (jobs.length) await Promise.all(jobs);
  return out;
}

function isLongItem(item) {
  if (!item) return false;
  if (item.isLongText || item.is_long_text) return true;
  if (item.longText && (item.longText.longTextContent || item.longText.longTextContent_raw)) return true;
  const html = str(item.text);
  if (/全文/.test(html)) return true;
  const short = str(item.text_raw || stripHtml(html));
  // 兜底：长文截断点约 140 字，超过 120 字且结尾不是句末标点，也去要一次全文
  return short.length >= 120 && !/[。！？!?】」”"）)]$/.test(short);
}

/** 并发给 list 里的长文补全全文，返回 { [mblogid|mid]: fullText } */
async function collectLongTexts(list, cookie, diag) {
  const out = {};
  const jobs = [];
  for (const item of (Array.isArray(list) ? list : [])) {
    if (!item) continue;
    const mblogid = str(item.mblogid);
    const mid = str(item.mid || item.id);
    const id = mblogid || mid;
    if (!id) continue;
    const inline = item.longText && (item.longText.longTextContent_raw || item.longText.longTextContent);
    if (inline) {
      out[id] = stripHtml(inline).trim();
      if (diag) diag.push({ id, inline: true, len: out[id].length });
      continue;
    }
    if (!isLongItem(item)) {
      if (diag) diag.push({ id, mid, skip: true, isLongText: !!item.isLongText, rawLen: str(item.text_raw).length });
      continue;
    }
    jobs.push(fetchLongText(mblogid, mid, cookie).then((full) => {
      if (full) out[id] = full;
      if (diag) diag.push({ id, mid, isLongText: !!item.isLongText, rawLen: str(item.text_raw).length, fullLen: full.length });
    }));
  }
  if (jobs.length) await Promise.all(jobs);
  return out;
}

/**
 * 抓一次并入库。返回：
 *   { ok:true, stats, postsAdded, updatedAt } 或 { ok:false, skipped:'no-cookie' } 或 { ok:false, error }
 */
export async function crawlWeibo(env, nowMs, opts) {
  const o = opts || {};
  let held = false;
  if (env && env.AUTH_STORE && !o.noLock) {
    try {
      const prev = Number(await env.AUTH_STORE.get('weibo:crawl:lock')) || 0;
      const t = Number.isFinite(nowMs) ? nowMs : Date.now();
      if (prev && t - prev < 90000) return { ok: true, skipped: 'locked' };
      await env.AUTH_STORE.put('weibo:crawl:lock', String(t), { expirationTtl: 120 });
      held = true;
    } catch (e) { /* 锁异常不阻塞抓取 */ }
  }
  try {
    return await crawlWeiboInner(env, nowMs, opts);
  } finally {
    if (held) { try { await env.AUTH_STORE.delete('weibo:crawl:lock'); } catch (e) { /* ignore */ } }
  }
}

async function crawlWeiboInner(env, nowMs, opts) {
  const now = Number.isFinite(nowMs) ? nowMs : Date.now();
  const o = opts || {};
  const cookie = await resolveWeiboCookie(env, o.cfg);
  if (!cookie) return { ok: false, skipped: 'no-cookie', message: '未配置微博 Cookie（后台→微博自动抓取 或环境变量 WEIBO_COOKIE）' };
  let r, text;
  try {
    r = await fetchWithTimeout(AJAX_URL, {
      headers: {
        'User-Agent': UA,
        Accept: 'application/json, text/plain, */*',
        Referer: `https://weibo.com/u/${UID}`,
        Origin: 'https://weibo.com',
        'X-Requested-With': 'XMLHttpRequest',
        Cookie: cookie,
      },
    }, CRAWL_TIMEOUT_MS);
    text = await r.text();
  } catch (e) {
    return { ok: false, error: 'network:' + String((e && e.message) || e).slice(0, 120) };
  }
  let data = null;
  try { data = JSON.parse(text); } catch (e) { data = null; }
  if (!r.ok || !data || data.ok !== 1) {
    const msg = (data && (data.message || data.msg || data.error)) || String(text || '').slice(0, 120);
    return { ok: false, error: `fetch_failed:${r.status}:${msg}`.slice(0, 220) };
  }
  const list = (data.data && data.data.list) || [];
  const diag = o.diag ? [] : null;
  const longTexts = await collectLongTexts(list, cookie, diag);
  const picOverrides = await collectPicExtras(list, cookie, diag);
  const allPosts = mapMymblogAll(list, now, longTexts, picOverrides);
  const posts = allPosts.filter((p) => p.isTop || p.isNew || (p.actStart && p.actEnd));
  // 补修历史入库时被截断的旧博文：它们可能已不在第 1 页里，按 mblogid 单独拉一次全文 / 全量配图
  // （发完文本后「发完文本立刻落盘」的旧帖不会被再次覆盖，所以要在采集端主动修）
  let doRepair = true;
  if (env && env.AUTH_STORE) {
    try {
      const lastRepair = Number(await env.AUTH_STORE.get('weibo:repairAt')) || 0;
      if (lastRepair && now - lastRepair < 6 * 3600 * 1000) doRepair = false;
      else await env.AUTH_STORE.put('weibo:repairAt', String(now), { expirationTtl: 86400 });
    } catch (e) { /* 读不到节流标记就照常检查 */ }
  }
  if (doRepair) try {
    const oldStore = await readWeibo(env);
    const textCands = [], picCands = [];
    for (const sp of (oldStore.posts || [])) {
      if (!sp || !sp.mblogid || !sp.text) continue;
      if (posts.some((p) => p.mblogid === sp.mblogid || p.mid === sp.mid)) continue;
      const t = str(sp.text);
      // 疑似被截断：120 字以上且结尾不是句末标点（常见是「※ 抽奖结果」这种半截话）
      const needText = t.length >= 120 && !/[。！？!?】」”"）)~]$/.test(t);
      // 疑似配图被截：旧版 picsOf 写死 slice(0,9)，9 张只是微博九宫格上限，不代表全部
      const needPics = Array.isArray(sp.pics) && sp.pics.length === 9;
      if (!needText && !needPics) continue;
      if (needText) textCands.push({ sp, needText, needPics, t });
      else picCands.push({ sp, needText, needPics, t });
    }
    const cands = textCands.concat(picCands).slice(0, 5);
    // 并行补修（修复只每 6 小时最多跑一次；并行把最坏耗时从 5×6s 压到 ~6s）
    const repaired = await Promise.all(cands.map(async (c) => {
      const { sp, needText, needPics, t } = c;
      const next = Object.assign({}, sp);
      let changed = false;
      if (needText) {
        const full = await fetchLongText(sp.mblogid, str(sp.mid), cookie);
        if (full && full.length > t.length) {
          next.text = full; changed = true;
          if (diag) diag.push({ id: sp.mblogid, repaired: true, from: t.length, to: full.length });
        }
      }
      if (needPics) {
        const detail = await fetchStatusDetail(sp.mblogid, str(sp.mid), cookie);
        const fullPics = detail ? picsOf(detail) : [];
        if (fullPics.length > sp.pics.length) {
          next.pics = fullPics; changed = true;
          if (diag) diag.push({ id: sp.mblogid, picsRepaired: true, from: sp.pics.length, to: fullPics.length });
        }
      }
      return changed ? next : null;
    }));
    for (const p of repaired) { if (p) posts.push(p); }
  } catch (e) { /* 补修失败不影响正常抓取 */ }
  const { store, stats } = await mergeWeibo(env, { posts }, now, { noticeCode: o.noticeCode || '' });
  // QQ 推送收件箱：收录本页全部博文（不限置顶/上新），由 tickQqPush 按时间顺序逐条推、发完即落盘
  let qqFeed = null;
  try { qqFeed = await mergeQqFeed(env, allPosts, now, { store }); } catch (e) { qqFeed = null; }
  let push = null, qq = null;
  if (!o.skipPush) {
    try { push = await tickWeiboPush(env, now); } catch (e) { push = null; }
    try { qq = await tickQqPush(env, now); } catch (e) { qq = null; }
  }
  return { ok: true, updatedAt: store.updatedAt, scanned: posts.length, scannedAll: allPosts.length, stats, qqFeed, push, qq, diag: diag || undefined };
}

/** 采集 + 推送（先写完收件箱再分别推 PushPlus / QQ，任一步失败不影响另一步） */
export async function runWeiboPipeline(env, opts) {
  const o = opts || {};
  const now = Number.isFinite(o.now) ? o.now : Date.now();
  let crawl = null;
  try { crawl = await crawlWeibo(env, now, { skipPush: true, cfg: o.cfg }); }
  catch (e) { crawl = { ok: false, error: String((e && e.message) || e) }; }
  if (!crawl || !crawl.ok) return { crawl };
  let push = null, qq = null;
  try { push = await tickWeiboPush(env, now); } catch (e) { push = null; }
  try { qq = await tickQqPush(env, now); } catch (e) { qq = { ok: false, error: String((e && e.message) || e) }; }
  return { crawl, push, qq };
}

export default { crawlWeibo, mapMymblogAll, mapMymblogList, resolveWeiboCookie };
