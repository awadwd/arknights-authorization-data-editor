// POST|GET /api/weibo/push —— 定时检查博文时间点并推送（GitHub Actions cron / 手动）
// 鉴权：X-Sync-Token 或 owner 会话；?force=1 跳过 5 分钟节流

import { verifySyncRequest, syncCors } from '../_lib/syncAuth.js';
import { tickWeiboPush } from '../_lib/weiboPush.js';
import { tickQqPush } from '../_lib/qqBot.js';

function json(data, status) {
  return new Response(JSON.stringify(data), { status: status || 200, headers: syncCors('GET, POST, OPTIONS') });
}

export async function onRequest(context) {
  const { request, env } = context;
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: syncCors('GET, POST, OPTIONS') });
  // 允许不带任何凭据的只读触发（只做检查推送，不泄露数据）；带凭据时强制验证
  const auth = await verifySyncRequest(request, env);
  const tokenHeader = request.headers.get('X-Sync-Token') || '';
  if (tokenHeader && !auth) return json({ ok: false, error: 'unauthorized' }, 401);
  const url = new URL(request.url);
  const force = url.searchParams.get('force') === '1';
  const result = await tickWeiboPush(env, Date.now(), { force });
  let qq = null;
  try { qq = await tickQqPush(env, Date.now(), {}); } catch (e) { qq = null; }
  return json(Object.assign({}, result, { qq }), 200);
}
