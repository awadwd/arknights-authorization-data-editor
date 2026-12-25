// /api/admin/weibo — 后台「配置管理」里的微博存档面板
//   GET  : 当前 KV `weibo:home` 全量（轮播 / 博文 / 推送标记），仅 owner
//   POST : { action: 'tick' } 立即跑一次提醒检查（force，跳过 5 分钟节流）
// 只读 + 触发推送，不接受任意写入（采集仍只走 X-Collect-Token 的 /api/weibo/ingest）。

import { verifyRequest } from '../_lib/auth.js';
import { readWeibo, pruneWeibo, writeWeibo, CAROUSEL_TTL_MS } from '../_lib/weiboStore.js';
import { tickWeiboPush } from '../_lib/weiboPush.js';
import { getAppConfig } from '../_lib/appConfig.js';
import { collectTokenStatus } from '../_lib/collectAuth.js';
import { resolvePushToken } from '../_lib/pushplus.js';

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
    const posts = store.posts.map((p) => ({
      mid: p.mid,
      mblogid: p.mblogid || '',
      text: p.text || '',
      pics: p.pics || [],
      createdAt: p.createdAt || 0,
      isTop: !!p.isTop,
      isNew: !!p.isNew,
      link: p.link || '',
      targetTime: p.targetTime || 0,
      targetLabel: p.targetLabel || '',
      notified: { pre: false, on: false, after: false, ...(p.notified || {}) },
      firstSeenAt: p.firstSeenAt || 0,
      lastSeenAt: p.lastSeenAt || 0,
    }));

    return json({
      success: true,
      now,
      updatedAt: store.updatedAt || 0,
      carousel,
      posts,
      collectToken: cfg ? collectTokenStatus(cfg) : { set: false, hint: '', updatedAt: null },
      pushConfigured,
      scriptUrl: new URL('/weibo.user.js', new URL(request.url).origin).toString(),
    });
  }

  if (request.method === 'POST') {
    let body = {};
    try { body = await request.json(); } catch (e) { body = {}; }
    const action = String((body && body.action) || 'tick');
    if (action !== 'tick') return json({ success: false, error: 'unknown action: ' + action }, 400);
    const result = await tickWeiboPush(env, now, { force: true });
    return json({ success: true, result });
  }

  return json({ success: false, error: 'method_not_allowed' }, 405);
}
