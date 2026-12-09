// GET /api/app/home-notice — 首页「近期消息」的人工兜底
// ---------------------------------------------------------------------------
// 默认（enabled=false）客户端**不读这个接口**，按 Box_Id.json 的
// release_date / replicate_date 自己算「最近一次上新/复刻」。
// 只有后台「客户端版本 → 首页消息」里打开开关并填了内容，客户端才拿它覆盖自动结果。
//
// 返回字段刻意做小（几百字节），失败一律 ok:false，客户端静默忽略：
//   { ok, enabled, title, date, sub, url, updatedAt }

import { getAppConfig } from '../_lib/appConfig.js';

function cors() {
  return {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
  };
}

export async function onRequestGet(context) {
  try {
    const cfg = await getAppConfig(context.env);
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
