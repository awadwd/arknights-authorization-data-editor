// POST|GET /api/weibo/crawl —— 服务端自动抓取朝陇山官博（需要配置微博 Cookie）
// 鉴权：X-Sync-Token 或 owner 会话；未配置 Cookie 时直接 skipped（匿名也可触发，不会有副作用）。
// 抓取成功后自动入库并触发提醒推送 / QQ 群推送。
import { verifySyncRequest, syncCors } from '../_lib/syncAuth.js';
import { getAppConfig } from '../_lib/appConfig.js';
import { resolveWeiboCookie, crawlWeibo } from '../_lib/weiboCrawl.js';

function json(data, status) {
  return new Response(JSON.stringify(data), { status: status || 200, headers: syncCors('GET, POST, OPTIONS') });
}

export async function onRequest(context) {
  const { request, env } = context;
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: syncCors('GET, POST, OPTIONS') });
  let cfg = null;
  try { cfg = await getAppConfig(env); } catch (e) { cfg = null; }
  const cookie = await resolveWeiboCookie(env, cfg);
  if (!cookie) return json({ ok: false, skipped: 'no-cookie' }, 200);
  // 和 /api/weibo/push 同样的策略：允许不带凭据的定时触发（只做增量采集，不泄露数据）；
  // 带了 X-Sync-Token 就强制校验，填错直接 401。
  const auth = await verifySyncRequest(request, env);
  const tokenHeader = request.headers.get('X-Sync-Token') || '';
  if (tokenHeader && (!auth || !auth.isOwner)) return json({ ok: false, error: 'unauthorized' }, 401);
  if (cfg && cfg.weibo && cfg.weibo.autoCrawl === false && new URL(request.url).searchParams.get('force') !== '1') {
    return json({ ok: false, skipped: 'autoCrawl-off' }, 200);
  }
  const sp = new URL(request.url).searchParams;
  const result = await crawlWeibo(env, Date.now(), {
    cfg,
    diag: sp.get('diag') === '1',
    // push=0：只采集入库并写 QQ 收件箱，不在这里推（由后续 /api/weibo/push 单独推，避免单次请求过长被掐断）
    skipPush: sp.get('push') === '0',
  });
  return json(result, 200);
}
