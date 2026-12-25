// POST /api/weibo/ingest
// 油猴脚本（public/weibo.user.js）采集后上传。鉴权：X-Collect-Token（后台「采集令牌」）
// 或环境变量 WEIBO_COLLECT_TOKEN。body:
//   { carousel:[{id,imageUrl,linkUrl,title}], posts:[{mid,mblogid,text,pics,createdAt,isTop,isNew,link}] }
// 返回 { ok, updatedAt, stats }

import { getAppConfig } from '../_lib/appConfig.js';
import { verifyCollectToken } from '../_lib/collectAuth.js';
import { mergeWeibo } from '../_lib/weiboStore.js';
import { tickWeiboPush } from '../_lib/weiboPush.js';

const CORS = {
  'Content-Type': 'application/json; charset=utf-8',
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, X-Collect-Token',
};

function json(data, status) {
  return new Response(JSON.stringify(data), { status: status || 200, headers: CORS });
}

export async function onRequest(context) {
  const { request, env } = context;
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
  if (request.method !== 'POST') return json({ ok: false, error: 'method_not_allowed' }, 405);

  let cfg = null;
  try { cfg = await getAppConfig(env); } catch (e) { cfg = null; }
  const envToken = env && env.WEIBO_COLLECT_TOKEN ? String(env.WEIBO_COLLECT_TOKEN) : '';
  const got = request.headers.get('X-Collect-Token') || '';
  const envOk = !!envToken && got === envToken;
  if (!envOk && !(cfg && verifyCollectToken(request, cfg))) {
    return json({ ok: false, error: 'unauthorized', message: '采集令牌无效，请在油猴脚本里填入后台-采集令牌' }, 401);
  }

  let body;
  try { body = await request.json(); } catch (e) { return json({ ok: false, error: 'bad_json' }, 400); }
  if (!body || typeof body !== 'object') return json({ ok: false, error: 'bad_body' }, 400);
  if (!Array.isArray(body.carousel) && !Array.isArray(body.posts)) {
    return json({ ok: false, error: 'empty_payload' }, 400);
  }

  const now = Date.now();
  const { store, stats } = await mergeWeibo(env, body, now);
  let push = null;
  try { push = await tickWeiboPush(env, now); } catch (e) { /* ignore */ }
  return json({ ok: true, updatedAt: store.updatedAt, stats, push });
}
