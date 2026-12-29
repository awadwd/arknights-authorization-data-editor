// /api/weibo/qq —— QQ 机器人状态 / 手动推送 / 测试
//   GET  : 仅 owner，返回 QQ 配置状态（不返回 secret）与最近一次发送结果
//   POST : { action:'test' }  发一条测试消息（owner）
//          { action:'tick' }  立刻检查并推送未推过的博文（X-Sync-Token 或 owner）
import { verifyRequest } from '../_lib/auth.js';
import { verifySyncRequest, syncCors } from '../_lib/syncAuth.js';
import { resolveQqConfig, readQqLast, tickQqPush, tickQqPushTest, sendQqGroupText } from '../_lib/qqBot.js';

function json(data, status) {
  return new Response(JSON.stringify(data), { status: status || 200, headers: syncCors('GET, POST, OPTIONS') });
}

export async function onRequest(context) {
  const { request, env } = context;
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: syncCors('GET, POST, OPTIONS') });
  if (request.method === 'GET') {
    const auth = await verifyRequest(request);
    if (!auth || !auth.isOwner) return json({ ok: false, error: 'forbidden' }, 403);
    const q = await resolveQqConfig(env);
    return json({
      ok: true,
      enabled: q.enabled,
      appId: q.appId,
      secretConfigured: q.secretConfigured,
      groupNumber: q.groupNumber,
      groupConfigured: q.groupConfigured,
      pushNewPosts: q.pushNewPosts,
      pushImages: q.pushImages,
      maxImages: q.maxImages,
      last: await readQqLast(env),
    });
  }
  if (request.method !== 'POST') return json({ ok: false, error: 'method_not_allowed' }, 405);
  let body = {};
  try { body = await request.json(); } catch (e) { body = {}; }
  const action = String((body && body.action) || 'tick');
  if (action === 'test') {
    const auth = await verifyRequest(request);
    if (!auth || !auth.isOwner) return json({ ok: false, error: 'forbidden' }, 403);
    const r = await sendQqGroupText(env, String(body.text || '【方舟通行证】QQ 机器人推送测试成功 ✅'));
    return json(r, 200);
  }
  const auth = await verifySyncRequest(request, env);
  if (!auth || !auth.isOwner) return json({ ok: false, error: 'unauthorized' }, 401);
  if (action === 'test_posts' || action === 'markdown_test' || action === 'card_test') {
    const mids = Array.isArray(body && body.mids) ? body.mids : undefined;
    const result = await tickQqPushTest(env, Date.now(), { count: Number(body && body.count) || 2, mids, markdown: action === 'markdown_test', card: action === 'card_test' });
    return json(result, 200);
  }
  const result = await tickQqPush(env, Date.now(), { force: true, onlyMids: Array.isArray(body && body.mids) ? body.mids : undefined });
  return json(result, 200);
}
