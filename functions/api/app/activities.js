// GET /api/app/activities — 首页活动公告（时间段）
// 返回当前应显示的活动（进行中 / 未开始 / 结束不超过 7 天），已按展示顺序排好。
//   { ok, now, updatedAt, items:[{ id, source, title, desc, startDate, endDate, startLabel, endLabel,
//       status:'upcoming'|'ongoing'|'ended', startedToday, endsToday,
//       daysToStart, daysSinceStart, daysToEnd, daysSinceEnd, visible, url, link, mid, mblogid, pic }] }
import { buildActivities, bjTodayStart } from '../_lib/activities.js';
import { readWeibo } from '../_lib/weiboStore.js';
import { getAppConfig } from '../_lib/appConfig.js';

const CORS = {
  'Content-Type': 'application/json; charset=utf-8',
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Cache-Control': 'no-store',
};

export async function onRequest(context) {
  const { request, env } = context;
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
  if (request.method !== 'GET') {
    return new Response(JSON.stringify({ ok: false, error: 'method_not_allowed' }), { status: 405, headers: CORS });
  }
  const now = Date.now();
  try {
    let store = null, updatedAt = 0;
    try { store = await readWeibo(env); updatedAt = store.updatedAt || 0; } catch (e) { store = { posts: [] }; }
    const items = await buildActivities(env, now, { store });
    let rotateSeconds = 4;
    try { const cfg = await getAppConfig(env); rotateSeconds = Number(cfg && cfg.activities && cfg.activities.rotateSeconds) || 4; } catch (e) { /* ignore */ }
    return new Response(JSON.stringify({ ok: true, now, updatedAt, rotateSeconds, items }), { status: 200, headers: CORS });
  } catch (e) {
    return new Response(JSON.stringify({ ok: false, items: [], error: String((e && e.message) || e) }), { status: 200, headers: CORS });
  }
}
