// PushPlus（微信服务号）推送封装
// ---------------------------------------------------------------------------
// 用途：把「新反馈工单」这类需要人立刻看到的事，推到管理员的微信上。
//
// 设计约束：
//   1. 推送失败绝不能影响主流程。所有导出函数都只返回 {ok:false,...}，不抛异常；
//      调用方捕获后照常把「反馈已保存」返回给用户。
//   2. token 只从「环境变量 / KV 配置」读，绝不写进仓库 —— 本仓库是 public。
//   3. Workers 单次请求有 CPU/时长限制，PushPlus 慢的时候必须及时放弃：
//      设 6 秒超时，超时就当失败，不要拖着用户的提交请求一起等。
//   4. 同一条工单可能因为客户端重试被提交两次，用 KV 做 15 分钟去重。
//
// token 解析顺序：
//   1) 环境变量 PUSHPLUS_TOKEN（Cloudflare Pages → Settings → Environment variables）
//   2) KV 配置 notify.pushplusToken（后台配置页填写，写进 AUTH_STORE 的 config）
//   两边都没有时静默跳过，返回 skipped: 'no-token'。

import { getAppConfig } from './appConfig.js';

const ENDPOINT = 'https://www.pushplus.plus/send';
const TIMEOUT_MS = 6000;
const DEDUPE_TTL_SEC = 900;

/** 拼 HTML 时的转义，避免用户填的昵称/描述把消息结构弄坏 */
export function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export async function resolvePushToken(env) {
  const fromEnv = env && env.PUSHPLUS_TOKEN ? String(env.PUSHPLUS_TOKEN).trim() : '';
  if (fromEnv) return fromEnv;
  try {
    const cfg = await getAppConfig(env);
    const t = cfg && cfg.notify && cfg.notify.pushplusToken;
    return t ? String(t).trim() : '';
  } catch (e) {
    return '';
  }
}

// djb2：只需要「稳定且短」，不需要抗碰撞
function dedupeKeyOf(key) {
  const s = String(key || '');
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h * 33) ^ s.charCodeAt(i)) >>> 0;
  return 'push:seen:' + h.toString(36);
}

async function alreadySent(env, key) {
  if (!key || !env || !env.AUTH_STORE) return false;
  try {
    const v = await env.AUTH_STORE.get(dedupeKeyOf(key));
    return !!v;
  } catch (e) {
    return false;
  }
}

async function markSent(env, key) {
  if (!key || !env || !env.AUTH_STORE) return;
  try {
    await env.AUTH_STORE.put(dedupeKeyOf(key), String(Date.now()), { expirationTtl: DEDUPE_TTL_SEC });
  } catch (e) {
    /* 去重标记写失败不影响已经发出去的消息 */
  }
}

/**
 * 发一条 PushPlus。
 * @param {any} env Cloudflare Pages 的 env
 * @param {{title?:string, content:string, template?:'html'|'txt'|'markdown'|'json', dedupeKey?:string}} opts
 * @returns {Promise<{ok:boolean, skipped?:string, error?:string, msg?:string, code?:number}>}
 */
export async function pushAdmin(env, opts) {
  const o = opts || {};
  try {
    const token = await resolvePushToken(env);
    if (!token) return { ok: false, skipped: 'no-token' };

    const dedupeKey = o.dedupeKey || '';
    if (dedupeKey && (await alreadySent(env, dedupeKey))) {
      return { ok: false, skipped: 'duplicate' };
    }

    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
    let res;
    try {
      res = await fetch(ENDPOINT, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          token,
          title: String(o.title || '通行证工具通知').slice(0, 100),
          content: String(o.content || ''),
          template: o.template || 'html',
          channel: 'wechat',
        }),
        signal: ctrl.signal,
      });
    } finally {
      clearTimeout(timer);
    }

    const text = await res.text();
    let data = {};
    try {
      data = JSON.parse(text);
    } catch (e) {
      data = { raw: String(text || '').slice(0, 200) };
    }
    const ok = res.ok && (data.code === 200 || data.code === undefined);
    if (ok) {
      await markSent(env, dedupeKey);
      return { ok: true, code: data.code, msg: data.msg || '' };
    }
    return {
      ok: false,
      code: data.code,
      msg: data.msg || data.raw || ('HTTP ' + res.status),
    };
  } catch (e) {
    const msg = (e && e.name === 'AbortError') ? 'pushplus timeout' : ((e && e.message) || 'push failed');
    console.warn('[pushplus]', msg);
    return { ok: false, error: msg };
  }
}
