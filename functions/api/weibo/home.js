// GET /api/weibo/home
// 下发服务端保存的微博主图（轮播）+ 博文快照；客户端优先用这份，超时/失败再回退直链。
// 顺带触发一次推送检查（5 分钟节流，失败不影响响应）。

import { readWeibo, pruneWeibo, writeWeibo, normalizePassLinks } from '../_lib/weiboStore.js';
import { buildActivities, rangeState, parseDateToTs, bjDate } from '../_lib/activities.js';

const CORS = {
  'Content-Type': 'application/json; charset=utf-8',
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  // 后台会随时修改博文的人工标注（提炼标题 / 关联通行证 / 首页近期消息），不能给长缓存
  'Cache-Control': 'no-store',
};

export async function onRequest(context) {
  const { request, env } = context;
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
  if (request.method !== 'GET') {
    return new Response(JSON.stringify({ ok: false, error: 'method_not_allowed' }), { status: 405, headers: CORS });
  }
  const now = Date.now();
  const store = await readWeibo(env);
  const changed = pruneWeibo(store, now);
  if (changed) { try { await writeWeibo(env, store); } catch (e) {} }

  // 推送由定时任务及采集写入触发，内容读取无需重复执行推送检查。

  const posts = store.posts.map((p) => {
    const passLinks = normalizePassLinks(p);
    const first = passLinks[0] || { box: '', category: '' };
    let activity = null;
    if (p.actStart) {
      const sTs = parseDateToTs(p.actStart), eTs = parseDateToTs(p.actEnd || p.actStart) || sTs;
      const st = rangeState(sTs, eTs, now);
      if (st) activity = Object.assign({ startDate: bjDate(sTs), endDate: bjDate(eTs), startLabel: p.actStart, endLabel: p.actEnd || p.actStart }, st);
    }
    return {
      mid: p.mid,
      mblogid: p.mblogid || '',
      text: p.text,
      pics: p.pics || [],
      createdAt: p.createdAt,
      isTop: !!p.isTop,
      isNew: !!p.isNew,
      link: p.link,
      targetTime: p.targetTime || 0,
      targetLabel: p.targetLabel || '',
      label: p.label || '',
      passLinks,
      passBox: first.box || '',
      passCategory: first.category || '',
      isHomeNotice: !!p.isHomeNotice,
      actStart: p.actStart || '',
      actEnd: p.actEnd || '',
      actLabel: p.actLabel || '',
      activity,
    };
  });
  let activities = [];
  try { activities = await buildActivities(env, now, { store }); } catch (e) { activities = []; }
  // 顺手做一次「机会式」采集+推送（后台 waitUntil，不阻塞响应；5 分钟内最多一次）。
  // 定时任务偶尔延迟时，只要有人打开小程序/桌面端也能尽快把新博文送到 QQ 群。
  try {
    if (context.waitUntil && env && env.AUTH_STORE) {
      context.waitUntil((async () => {
        try {
          const last = Number(await env.AUTH_STORE.get('weibo:opp:at')) || 0;
          if (last && now - last < 300000) return;
          await env.AUTH_STORE.put('weibo:opp:at', String(now), { expirationTtl: 600 });
          const { runWeiboPipeline } = await import('../_lib/weiboCrawl.js');
          await runWeiboPipeline(env, { now });
        } catch (e) { /* 机会式触发失败不影响首页 */ }
      })());
    }
  } catch (e) { /* ignore */ }
  return new Response(JSON.stringify({
    ok: true,
    updatedAt: store.updatedAt,
    profile: 'https://weibo.com/u/6441489862',
    carousel: store.carousel,
    posts,
    activities,
  }), { status: 200, headers: CORS });
}
