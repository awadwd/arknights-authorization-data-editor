// /api/qq/local —— 本机 QQ 机器人服务与 Cloudflare 之间的控制接口
//   POST { action:'set-token', token }       owner Bearer 鉴权：设置本机配对令牌（KV qqbot:localToken）
//   POST { action:'register', url }          本机令牌：登记 cloudflared 隧道地址（KV qqbot:tunnel）
//   POST { action:'token' }                  本机令牌：领取 QQ access_token（WS 保活脚本用，不暴露 appSecret）
//   POST { action:'reply', groupOpenid, msgId, texts, images }  本机令牌：代为发送被动回复（WS 模式用）
//   POST { action:'simulate', content, ... } owner Bearer：干跑一条群 @ 事件（不真发 QQ），用于联调
//   GET  ?action=status                      owner Bearer 或本机令牌：查看隧道/最近事件状态
import { verifyRequest } from '../_lib/auth.js';
import { resolveQqConfig, getQqAccessToken } from '../_lib/qqBot.js';
import {
  handleQqEvent, sendQqReplies, readTunnel, readLocalToken, readWebhookLast, replyContextOf,
  LOCAL_TOKEN_KEY, TUNNEL_KEY, OFFLINE_TEXT,
} from '../_lib/qqBridge.js';

function json(data, status) {
  return new Response(JSON.stringify(data), {
    status: status || 200,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
  });
}

async function isOwnerReq(request) {
  try {
    const auth = await verifyRequest(request);
    return !!(auth && auth.isOwner);
  } catch (e) { return false; }
}

async function localTokenOk(request, env) {
  const header = String(request.headers.get('X-QQ-Local') || '').trim();
  const saved = await readLocalToken(env);
  if (!header || !saved || header.length !== saved.length) return false;
  let diff = 0;
  for (let i = 0; i < header.length; i++) diff |= header.charCodeAt(i) ^ saved.charCodeAt(i);
  return diff === 0;
}

export async function onRequest(context) {
  const { request, env } = context;
  const url = new URL(request.url);
  if (request.method === 'GET' && url.searchParams.get('action') === 'status') {
    const owner = await isOwnerReq(request);
    const local = owner ? false : await localTokenOk(request, env);
    if (!owner && !local) return json({ ok: false, error: 'forbidden' }, 403);
    const cfg = await resolveQqConfig(env);
    const tunnel = await readTunnel(env);
    const token = await readLocalToken(env);
    const last = await readWebhookLast(env);
    return json({
      ok: true,
      groupOpenid: cfg.groupOpenid,
      groupNumber: cfg.groupNumber,
      localTokenConfigured: !!token,
      tunnel: tunnel ? { url: tunnel.url, at: tunnel.at } : null,
      last,
      offlineText: OFFLINE_TEXT,
    });
  }
  if (request.method !== 'POST') return json({ ok: false, error: 'method_not_allowed' }, 405);
  let body = {};
  try { body = await request.json(); } catch (e) { body = {}; }
  const action = String((body && body.action) || '');

  if (action === 'set-token') {
    if (!(await isOwnerReq(request))) return json({ ok: false, error: 'forbidden' }, 403);
    const token = String(body.token || '').trim();
    if (!/^[A-Za-z0-9_-]{16,128}$/.test(token)) return json({ ok: false, error: 'bad_token' }, 400);
    await env.AUTH_STORE.put(LOCAL_TOKEN_KEY, token);
    return json({ ok: true, localTokenConfigured: true });
  }

  if (action === 'simulate') {
    if (!(await isOwnerReq(request))) return json({ ok: false, error: 'forbidden' }, 403);
    const cfg = await resolveQqConfig(env);
    const content = String(body.content || '').trim();
    if (!content) return json({ ok: false, error: 'content_required' }, 400);
    const msgId = String(body.msgId || ('SIM' + Date.now()));
    const c2c = !!body.c2c;
    const payload = {
      id: 'SIM_EVENT_' + Date.now(),
      op: 0,
      t: c2c ? 'C2C_MESSAGE_CREATE' : 'GROUP_AT_MESSAGE_CREATE',
      d: {
        id: msgId,
        content,
        group_openid: c2c ? undefined : cfg.groupOpenid,
        timestamp: new Date().toISOString(),
        author: c2c
          ? { user_openid: String(body.openid || 'sim-user'), id: String(body.openid || 'sim-user') }
          : {
              id: String(body.authorId || 'sim-user'),
              member_openid: String(body.authorId || 'sim-user'),
              username: String(body.authorName || '联调测试'),
              member_nickname: String(body.authorName || '联调测试'),
            },
      },
    };
    const result = await handleQqEvent(env, payload, { cfg, timeoutMs: Number(body.timeoutMs) || 4500 });
    let sent = null;
    if (body.dryRun === false && result && !result.ignored) {
      sent = await sendQqReplies(env, cfg, replyContextOf(payload, cfg), result);
    }
    return json({ ok: true, result, sent });
  }

  // 以下动作只认本机令牌
  if (!(await localTokenOk(request, env))) return json({ ok: false, error: 'unauthorized' }, 401);

  if (action === 'register') {
    const tunnelUrl = String(body.url || '').trim();
    let parsedUrl = null;
    try { parsedUrl = new URL(tunnelUrl); } catch (e) { parsedUrl = null; }
    if (!parsedUrl || parsedUrl.protocol !== 'https:' || !String(parsedUrl.hostname || '').includes('.') || tunnelUrl.length > 300) {
      return json({ ok: false, error: 'bad_tunnel_url' }, 400);
    }
    const rec = { url: tunnelUrl.replace(/\/+$/, ''), at: Date.now() };
    await env.AUTH_STORE.put(TUNNEL_KEY, JSON.stringify(rec), { expirationTtl: 7 * 24 * 3600 });
    return json({ ok: true, tunnel: rec });
  }

  if (action === 'token') {
    const cfg = await resolveQqConfig(env);
    const tk = await getQqAccessToken(env, cfg, !!body.force);
    if (!tk.token) return json({ ok: false, error: tk.error || 'token_failed' }, 500);
    return json({ ok: true, appId: cfg.appId, token: tk.token });
  }

  if (action === 'reply') {
    const cfg = await resolveQqConfig(env);
    const c2c = !!body.c2c;
    const groupOpenid = String(body.groupOpenid || cfg.groupOpenid || '');
    const openid = String(body.openid || '');
    const msgId = String(body.msgId || '');
    if (!msgId) return json({ ok: false, error: 'msgId_required' }, 400);
    const texts = Array.isArray(body.texts) ? body.texts : (body.text ? [body.text] : []);
    const images = Array.isArray(body.images) ? body.images : [];
    const sent = await sendQqReplies(env, cfg, { c2c, openid, groupOpenid, msgId }, { texts, images });
    return json({ ok: true, sent });
  }

  return json({ ok: false, error: 'unknown_action' }, 400);
}
