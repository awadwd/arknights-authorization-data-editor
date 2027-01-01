// /api/admin/weibo — 后台「配置管理」里的微博存档面板
//   GET  : 当前 KV `weibo:home` 全量（轮播 / 博文 / 推送标记），仅 owner
//   POST : { action: 'tick' } 立即跑一次提醒检查（force，跳过 5 分钟节流）
// 只读 + 触发推送，不接受任意写入（采集仍只走 X-Collect-Token 的 /api/weibo/ingest）。

import { verifyRequest } from '../_lib/auth.js';
import { readWeibo, pruneWeibo, writeWeibo, CAROUSEL_TTL_MS, cleanPassLinks, normalizePassLinks } from '../_lib/weiboStore.js';
import { tickWeiboPush } from '../_lib/weiboPush.js';
import { getAppConfig } from '../_lib/appConfig.js';
import { collectTokenStatus } from '../_lib/collectAuth.js';
import { resolvePushToken } from '../_lib/pushplus.js';
import { loadBoxData } from '../_lib/boxData.js';
import { resolveQqConfig, readQqLast, readQqFeed } from '../_lib/qqBot.js';
import { crawlWeibo } from '../_lib/weiboCrawl.js';
import { rangeState, parseDateToTs, bjDate } from '../_lib/activities.js';

function cors() {
  return {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
  };
}

async function requireOwner(context) {
  const auth = await verifyRequest(context.request);
  if (!auth) return { ok: false, error: 'not authenticated', status: 401 };
  if (!auth.isOwner) return { ok: false, error: 'forbidden: only owner', status: 403 };
  return { ok: true };
}

function json(data, status) {
  return new Response(JSON.stringify(data), { status: status || 200, headers: cors() });
}

function serializePost(p) {
  const passLinks = normalizePassLinks(p);
  const first = passLinks[0] || { box: '', category: '' };
  return {
    mid: p.mid,
    mblogid: p.mblogid || '',
    text: p.text || '',
    pics: p.pics || [],
    createdAt: p.createdAt || 0,
    isTop: !!p.isTop,
    isNew: !!p.isNew,
    manual: !!p.manual,
    noticeRef: !!p.noticeRef,
    link: p.link || '',
    targetTime: p.targetTime || 0,
    targetLabel: p.targetLabel || '',
    actStart: p.actStart || '',
    actEnd: p.actEnd || '',
    actLabel: p.actLabel || '',
    activity: p.actStart ? (() => {
      const sTs = parseDateToTs(p.actStart), eTs = parseDateToTs(p.actEnd || p.actStart) || sTs;
      const st = rangeState(sTs, eTs, Date.now());
      return st ? Object.assign({ startDate: bjDate(sTs), endDate: bjDate(eTs), startLabel: p.actStart, endLabel: p.actEnd || p.actStart }, st) : null;
    })() : null,
    // 人工标注：提炼标题 / 首页近期消息 / 关联通行证（可多条）
    label: p.label || '',
    isHomeNotice: !!p.isHomeNotice,
    passLinks,
    // 旧字段保留（仅第一条），兼容老版本客户端
    passBox: first.box || '',
    passCategory: first.category || '',
    notified: { pre: false, on: false, after: false, ...(p.notified || {}) },
    firstSeenAt: p.firstSeenAt || 0,
    lastSeenAt: p.lastSeenAt || 0,
  };
}

function cleanText(v, max) {
  return String(v == null ? '' : v).trim().slice(0, max || 40);
}

export async function onRequest(context) {
  const { request, env } = context;
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors() });

  const guard = await requireOwner(context);
  if (!guard.ok) return json({ success: false, error: guard.error }, guard.status);

  const now = Date.now();

  if (request.method === 'GET') {
    const store = await readWeibo(env);
    const changed = pruneWeibo(store, now);
    if (changed) { try { await writeWeibo(env, store); } catch (e) {} }

    let cfg = null;
    try { cfg = await getAppConfig(env); } catch (e) { cfg = null; }
    let pushConfigured = false;
    try { pushConfigured = !!(await resolvePushToken(env)); } catch (e) { pushConfigured = false; }

    const carousel = store.carousel.map((c) => ({
      id: c.id,
      imageUrl: c.imageUrl,
      linkUrl: c.linkUrl,
      title: c.title || '',
      firstSeenAt: c.firstSeenAt || 0,
      lastSeenAt: c.lastSeenAt || 0,
      expiresAt: (Number(c.lastSeenAt) || Number(c.firstSeenAt) || 0) + CAROUSEL_TTL_MS,
    }));
    const posts = store.posts.map(serializePost);

    // 盒号下拉：直接复用数据仓的 Box_Id.json（失败不影响微博面板其余部分）
    let boxes = [];
    try {
      const bd = await loadBoxData();
      if (bd && bd.records) boxes = Object.keys(bd.records);
    } catch (e) { boxes = []; }

    return json({
      success: true,
      now,
      updatedAt: store.updatedAt || 0,
      carousel,
      posts,
      boxes,
      collectToken: cfg ? collectTokenStatus(cfg) : { set: false, hint: '', updatedAt: null },
      pushConfigured,
      scriptUrl: new URL('/weibo.user.js', new URL(request.url).origin).toString(),
      qq: await (async () => {
        try {
          const q = await resolveQqConfig(env, cfg);
          return { enabled: q.enabled, appId: q.appId, secretConfigured: q.secretConfigured, groupNumber: q.groupNumber, groupConfigured: q.groupConfigured, pushNewPosts: q.pushNewPosts, last: await readQqLast(env) };
        } catch (e) { return null; }
      })(),
      weiboCookieConfigured: !!(cfg && cfg.weibo && cfg.weibo.cookie) || !!(env && env.WEIBO_COOKIE),
      autoCrawl: !(cfg && cfg.weibo && cfg.weibo.autoCrawl === false),
      qqFeed: await (async () => {
        try {
          const f = await readQqFeed(env);
          const list = f.posts || [];
          return {
            updatedAt: f.updatedAt || 0,
            total: list.length,
            pending: list.filter((p) => p && p.text && Number(p.pushedAt) === 0).length,
            recent: list.slice(0, 8).map((p) => ({ mid: p.mid, createdAt: p.createdAt || 0, pushedAt: p.pushedAt || 0, pushMode: p.pushMode || '', title: String(p.text || '').replace(/\s+/g, ' ').slice(0, 32) })),
          };
        } catch (e) { return null; }
      })(),
    });
  }

  if (request.method === 'POST') {
    let body = {};
    try { body = await request.json(); } catch (e) { body = {}; }
    const action = String((body && body.action) || 'tick');

    if (action === 'updatePost') {
      const mid = cleanText(body.mid, 64);
      if (!mid) return json({ success: false, error: 'mid required' }, 400);
      const store = await readWeibo(env);
      const idx = store.posts.findIndex((p) => p && String(p.mid) === mid);
      if (idx < 0) return json({ success: false, error: 'post not found' }, 404);
      const p = store.posts[idx];
      if (Object.prototype.hasOwnProperty.call(body, 'label')) p.label = cleanText(body.label, 40);
      if (Object.prototype.hasOwnProperty.call(body, 'passLinks')) {
        // 多盒关联：只增删由后台显式提交整个数组，这里整体覆盖
        p.passLinks = cleanPassLinks(body.passLinks);
      } else if (Object.prototype.hasOwnProperty.call(body, 'passBox') || Object.prototype.hasOwnProperty.call(body, 'passCategory')) {
        // 兼容旧调用：单值改动时同步成单条 passLinks
        if (Object.prototype.hasOwnProperty.call(body, 'passBox')) p.passBox = cleanText(body.passBox, 40);
        if (Object.prototype.hasOwnProperty.call(body, 'passCategory')) p.passCategory = cleanText(body.passCategory, 60);
        const legacy = (p.passBox || p.passCategory) ? [{ box: p.passBox || '', category: p.passCategory || '' }] : [];
        p.passLinks = legacy;
      }
      const links = normalizePassLinks(p);
      p.passLinks = links;
      p.passBox = links[0] ? links[0].box : '';
      p.passCategory = links[0] ? links[0].category : '';
      if (Object.prototype.hasOwnProperty.call(body, 'isHomeNotice')) {
        const flag = !!body.isHomeNotice;
        if (flag) {
          // 只允许存在一个「首页近期消息」博文：设置新的会取消其它博文上的标记
          store.posts.forEach((x) => { if (x) x.isHomeNotice = String(x.mid) === mid; });
        } else {
          p.isHomeNotice = false;
        }
      }
      store.updatedAt = now;
      await writeWeibo(env, store);
      return json({ success: true, post: serializePost(p), posts: store.posts.map(serializePost) });
    }

    if (action === 'crawl') {
      const r = await crawlWeibo(env, now, { cfg: await getAppConfig(env) });
      return json({ success: true, result: r });
    }
    if (action === 'qqTest') {
      const { tickQqPush } = await import('../_lib/qqBot.js');
      const r = await tickQqPush(env, now, { test: true });
      return json({ success: !!r.ok, result: r });
    }
    if (action === 'qqTick') {
      const { tickQqPush } = await import('../_lib/qqBot.js');
      const r = await tickQqPush(env, now, { force: true });
      return json({ success: !!r.ok, result: r });
    }
    if (action !== 'tick') return json({ success: false, error: 'unknown action: ' + action }, 400);
    const result = await tickWeiboPush(env, now, { force: true });
    return json({ success: true, result });
  }

  return json({ success: false, error: 'method_not_allowed' }, 405);
}
