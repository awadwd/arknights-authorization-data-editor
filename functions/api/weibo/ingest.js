// POST /api/weibo/ingest
// 油猴脚本（public/weibo.user.js）采集后上传。鉴权：X-Collect-Token（后台「采集令牌」）
// 或环境变量 WEIBO_COLLECT_TOKEN。body:
//   { carousel:[{id,imageUrl,linkUrl,title}], posts:[{mid,mblogid,text,pics,createdAt,isTop,isNew,link}] }
// 返回 { ok, updatedAt, stats }

import { getAppConfig } from '../_lib/appConfig.js';
import { verifyCollectToken } from '../_lib/collectAuth.js';
import { mergeWeibo, readWeibo } from '../_lib/weiboStore.js';

/** 后台「首页消息」跳转链接里的博文代码（mblogid）；没配/没开则空串 */
async function noticePostCode(env) {
  try {
    const c = await getAppConfig(env);
    const n = (c && c.homeNotice) || {};
    if (!n.enabled) return '';
    const m = String(n.url || '').match(/weibo\.com\/(?:\d+|u\/\d+)\/([A-Za-z0-9]+)/);
    if (m) return m[1];
  } catch (e) { /* ignore */ }
  // 后台把某条博文设为「首页近期消息」后，即使不是置顶/上新也要留住它
  try {
    const st = await readWeibo(env);
    const hit = (st.posts || []).find((p) => p && p.isHomeNotice);
    if (hit) return String(hit.mblogid || hit.mid || '');
  } catch (e) { /* ignore */ }
  return '';
}
import { tickWeiboPush } from '../_lib/weiboPush.js';
import { tickQqPush } from '../_lib/qqBot.js';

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
  const noticeCode = await noticePostCode(env);
  const { store, stats } = await mergeWeibo(env, body, now, { noticeCode });
  let push = null;
  try { push = await tickWeiboPush(env, now); } catch (e) { /* ignore */ }
  let qq = null;
  try { qq = await tickQqPush(env, now); } catch (e) { /* ignore */ }
  return json({
    ok: true,
    updatedAt: store.updatedAt,
    stats,
    push,
    qq,
    // 客户端（油猴脚本）拿到 wanted 后，如果本次扫描结果里有这条，会追加上传一次
    wanted: noticeCode ? [noticeCode] : [],
  });
}
