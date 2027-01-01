// POST /api/qq/webhook —— QQ 开放平台 Webhook 回调（事件订阅切换到 Webhook 时填这个地址）
//   op 13：回调地址验证，用 Bot Secret 对 event_ts + plain_token 做 Ed25519 签名返回；
//   op 0 ：事件推送，先验签（X-Signature-Ed25519 = Ed25519(timestamp + body)），
//          立刻回 {op:12}，后台 waitUntil 转发到本机插件服务；本机不在线回离线提示。
import { resolveQqConfig } from '../_lib/qqBot.js';
import { signQqMessage, timingSafeEqualHex } from '../_lib/qqCrypto.js';
import { handleQqEvent, sendQqReplies, recordWebhookLast } from '../_lib/qqBridge.js';

function json(data, status) {
  return new Response(JSON.stringify(data), {
    status: status || 200,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
  });
}

export async function onRequest(context) {
  const { request, env } = context;
  if (request.method !== 'POST') return json({ error: 'method_not_allowed' }, 405);

  const raw = await request.text();
  let payload = null;
  try { payload = JSON.parse(raw); } catch (e) { payload = null; }
  if (!payload || typeof payload !== 'object') return json({ error: 'bad_json' }, 400);

  const cfg = await resolveQqConfig(env);
  if (!cfg.appSecret) return json({ error: 'missing_app_secret' }, 500);

  // 1) 回调地址验证（op 13）：不验签，按 event_ts + plain_token 签名
  if (payload.op === 13) {
    const d = payload.d || {};
    try {
      const signature = await signQqMessage(cfg.appSecret, String(d.event_ts || '') + String(d.plain_token || ''));
      return json({ plain_token: String(d.plain_token || ''), signature });
    } catch (e) {
      return json({ error: 'sign_failed' }, 500);
    }
  }

  // 2) 事件推送：验签（timestamp + 原始 body 字节，必须用原始文本，不能重新序列化）
  const sig = request.headers.get('X-Signature-Ed25519') || '';
  const ts = request.headers.get('X-Signature-Timestamp') || '';
  if (!sig || !ts) return json({ error: 'missing_signature' }, 401);
  let expected = '';
  try { expected = await signQqMessage(cfg.appSecret, ts + raw); } catch (e) { expected = ''; }
  if (!timingSafeEqualHex(sig, expected)) return json({ error: 'bad_signature' }, 401);

  // 3) 业务事件：QQ 要求 3 秒内 ACK，用 waitUntil 异步处理「转发本机 + 发 QQ 回复」
  if (payload.op === 0) {
    const task = (async () => {
      let result = null;
      let replies = [];
      try {
        result = await handleQqEvent(env, payload, { cfg });
        if (result && !result.ignored) {
          const d = payload.d || {};
          replies = await sendQqReplies(env, cfg, { groupOpenid: d.group_openid, msgId: d.id }, result);
        }
      } catch (e) {
        result = { via: 'error', ignored: false, error: String((e && e.message) || e), texts: [], images: [] };
      }
      await recordWebhookLast(env, {
        type: payload.t,
        msgId: (payload.d && payload.d.id) || '',
        via: result && result.via,
        ignored: !!(result && result.ignored),
        error: (result && result.error) || '',
        texts: result && result.texts ? result.texts.length : 0,
        images: result && result.images ? result.images.length : 0,
        replies: replies.map((r) => ({ kind: r.kind, ok: r.ok, error: r.error || '' })),
      });
    })();
    if (typeof context.waitUntil === 'function') context.waitUntil(task);
    else await task;
  }

  return json({ op: 12 });
}
