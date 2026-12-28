// GET /api/app/home-notice — 首页「近期消息」的人工兜底
// ---------------------------------------------------------------------------
// 现在这里只负责下发 activities（活动时间段 + 置顶/上新/预售/参展/线下活动博文），
// 不再受后台「首页消息 / 设为首页近期消息」设置影响：人工覆盖字段恒为 enabled=false。
//
// 返回字段刻意做小（几百字节），失败一律 ok:false，客户端静默忽略：
//   { ok, enabled, title, date, sub, url, updatedAt }

import { getAppConfig } from '../_lib/appConfig.js';
import { buildActivities } from '../_lib/activities.js';

function cors() {
  return {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
  };
}

function beijingDate(ts) {
  const t = Number(ts) || 0;
  if (!t) return '';
  try {
    return new Date(t + 8 * 3600 * 1000).toISOString().slice(0, 10);
  } catch (e) { return ''; }
}

export async function onRequestGet(context) {
  try {
    const cfg = await getAppConfig(context.env);
    let activities = [];
    try { activities = await buildActivities(context.env, Date.now(), { cfg }); } catch (e) { activities = []; }
    // 首页近期消息不再受后台「首页消息 / 设为首页近期消息」设置影响：
    // 所有符合条件的消息（带活动时间段的活动 + 置顶/上新/预售/参展/线下活动博文）统一在 activities 里下发，
    // enabled 恒为 false 让旧客户端丢弃人工覆盖字段。
    const rs = Number(cfg && cfg.activities && cfg.activities.rotateSeconds) || 4;
    return new Response(JSON.stringify({
      ok: true,
      enabled: false,
      title: '',
      date: '',
      sub: '',
      url: '',
      updatedAt: (cfg && cfg._savedAt) || null,
      activities,
      rotateSeconds: rs,
    }), { headers: cors() });
  } catch (e) {
    return new Response(JSON.stringify({ ok: false, enabled: false, error: String(e && e.message || e) }), {
      status: 200,
      headers: cors(),
    });
  }
}

export async function onRequestOptions() {
  return new Response(null, { headers: cors() });
}
