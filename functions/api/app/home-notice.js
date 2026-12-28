// GET /api/app/home-notice — 首页「近期消息」的人工兜底
// ---------------------------------------------------------------------------
// 默认（enabled=false）客户端**不读这个接口**，按 Box_Id.json 的
// release_date / replicate_date 自己算「最近一次上新/复刻」。
// 只有后台「客户端版本 → 首页消息」里打开开关并填了内容，客户端才拿它覆盖自动结果。
//
// 返回字段刻意做小（几百字节），失败一律 ok:false，客户端静默忽略：
//   { ok, enabled, title, date, sub, url, updatedAt }

import { getAppConfig } from '../_lib/appConfig.js';
import { readWeibo, normalizePassLinks } from '../_lib/weiboStore.js';
import { buildActivities, shortTitle } from '../_lib/activities.js';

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
    // 后台在微博博文上勾选的「首页近期消息」优先（只允许一条），没有再回落到人工配置
    try {
      const st = await readWeibo(context.env);
      const p = (st.posts || []).find((x) => x && x.isHomeNotice);
      if (p) {
        const title = String(p.label || '').trim() || shortTitle(p.text);
        // 带活动时间段的博文：日期取活动开始日，这样倒计时口径和活动一致
        const ts = (p.actStart ? Date.parse(p.actStart + 'T00:00:00+08:00') : 0) || Number(p.targetTime) || Number(p.createdAt) || Number(st.updatedAt) || 0;
        const date = p.actStart ? String(p.actStart) : beijingDate(ts);
        if (title && date) {
          return new Response(JSON.stringify({
            ok: true,
            enabled: true,
            title,
            date,
            sub: normalizePassLinks(p).map((l) => [l.box, l.category].filter(Boolean).join(' ')).filter(Boolean).join(' · '),
            url: String(p.link || ''),
            mid: String(p.mid || ''),
            source: 'weibo',
            actStart: p.actStart || '',
            actEnd: p.actEnd || '',
            updatedAt: (cfg && cfg._savedAt) || null,
            activities,
            rotateSeconds: Number(cfg && cfg.activities && cfg.activities.rotateSeconds) || 4,
          }), { headers: cors() });
        }
      }
    } catch (e) { /* 回落人工配置 */ }
    const n = (cfg && cfg.homeNotice) || {};
    const title = String(n.title || '').trim();
    const date = String(n.date || '').trim();
    // 没标题或不带日期的一律当没配：倒计时算不出来，交给客户端自动推导
    const enabled = !!n.enabled && !!title && !!date;
    return new Response(JSON.stringify({
      ok: true,
      enabled,
      title: enabled ? title : '',
      date: enabled ? date : '',
      sub: enabled ? String(n.sub || '').trim() : '',
      url: enabled ? String(n.url || '').trim() : '',
      updatedAt: (cfg && cfg._savedAt) || null,
      activities,
      rotateSeconds: Number(cfg && cfg.activities && cfg.activities.rotateSeconds) || 4,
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
