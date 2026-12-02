// GET /api/app/version — 客户端版本检查
// ---------------------------------------------------------------------------
// 微信小程序的 wx.getUpdateManager 只在冷启动时悄悄检查一次，而且拿不到
// 「这次更新了什么」。所以版本信息由服务端下发：
//
//   GET /api/app/version            → 全平台通用
//   GET /api/app/version?platform=mp-weixin
//
// 返回：
//   { ok, latest, minVersion, force, notes[], releasedAt, apkUrl, serverTime }
//
// 数据来源：KV 配置 appVersion（后台「配置管理」页可改），没配置时返回空 latest，
// 客户端看到空值就直接跳过，不会误报「有新版本」。
//
// 注意：这里只说「有没有新版本」，真正的升级动作仍由平台自己做
// （小程序 applyUpdate / Android 下载 apk）。服务端不做强制拦截，
// 只有 force=true 时客户端才不给「稍后」按钮。

import { getAppConfig } from '../_lib/appConfig.js';

function cors() {
  return {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
  };
}

function normNotes(v) {
  if (!v) return [];
  if (Array.isArray(v)) return v.map(x => String(x == null ? '' : x).trim()).filter(Boolean);
  return String(v).split('\n').map(x => x.trim()).filter(Boolean);
}

export async function onRequestGet(context) {
  const { env, request } = context;
  try {
    const cfg = await getAppConfig(env);
    const v = (cfg && cfg.appVersion) || {};
    const url = new URL(request.url);
    const platform = String(url.searchParams.get('platform') || '').trim();

    const body = {
      ok: true,
      platform: platform || 'all',
      latest: String(v.latest || '').trim(),
      minVersion: String(v.minVersion || '').trim(),
      force: !!v.force,
      notes: normNotes(v.notes),
      releasedAt: String(v.releasedAt || ''),
      apkUrl: String(v.apkUrl || ''),
      serverTime: new Date().toISOString(),
    };

    return new Response(JSON.stringify(body), {
      headers: {
        ...cors(),
        // 发版频率很低，缓存一分钟足够；改完配置最多 1 分钟生效，
        // 比"每次冷启动都回源"划算得多。
        'Cache-Control': 'public, max-age=60',
      },
    });
  } catch (e) {
    return new Response(JSON.stringify({ ok: false, error: (e && e.message) || 'version read failed' }), {
      status: 500,
      headers: cors(),
    });
  }
}

export async function onRequestOptions() {
  return new Response(null, { headers: cors() });
}
