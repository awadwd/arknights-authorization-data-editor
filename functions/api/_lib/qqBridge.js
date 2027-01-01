// QQ 群 @消息 → 本机通行证插件（Cloudflare Pages Function 与本地服务之间的桥）
// 流程：QQ Webhook → Cloudflare 验签 → 转发到本机 cloudflared 隧道 → 本机插件处理
//       → 回复文本/图片；本机不在线（隧道不通/超时）→ 直接回离线提示。
import { resolveQqConfig, sendQqPassiveText, sendQqPassiveImage } from './qqBot.js';

export const OFFLINE_TEXT = '当前服务不在线，请在在线后重试\n点击右上角“三”进入群信息页面，下滑点击“群机器人”，状态栏显示“在线”即可使用';
export const TUNNEL_KEY = 'qqbot:tunnel';
export const LOCAL_TOKEN_KEY = 'qqbot:localToken';
export const LAST_KEY = 'qqbot:webhook:last';

function str(v) { return String(v == null ? '' : v).trim(); }

async function kvGetJson(env, key) {
  if (!env || !env.AUTH_STORE) return null;
  try {
    const raw = await env.AUTH_STORE.get(key);
    return raw ? JSON.parse(raw) : null;
  } catch (e) { return null; }
}

export async function readTunnel(env) {
  const d = await kvGetJson(env, TUNNEL_KEY);
  if (!d || !d.url) return null;
  return { url: str(d.url), at: Number(d.at) || 0 };
}

export async function readLocalToken(env) {
  if (!env || !env.AUTH_STORE) return '';
  try { return str(await env.AUTH_STORE.get(LOCAL_TOKEN_KEY)); } catch (e) { return ''; }
}

export async function readWebhookLast(env) {
  return await kvGetJson(env, LAST_KEY);
}

export async function recordWebhookLast(env, data) {
  if (!env || !env.AUTH_STORE) return;
  try {
    await env.AUTH_STORE.put(LAST_KEY, JSON.stringify(Object.assign({ at: Date.now() }, data)));
  } catch (e) { /* ignore */ }
}

/** 调本机插件服务：成功返回 { ok:true, texts, images, ignored }；失败抛错（由调用方回离线提示） */
async function callLocalPlugin(env, localEvent, timeoutMs) {
  const tunnel = await readTunnel(env);
  const token = await readLocalToken(env);
  if (!tunnel || !tunnel.url) throw new Error('tunnel_not_registered');
  if (!token) throw new Error('local_token_not_configured');
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs || 4500);
  try {
    const r = await fetch(tunnel.url.replace(/\/+$/, '') + '/event', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Local-Secret': token },
      body: JSON.stringify(localEvent),
      signal: ctrl.signal,
    });
    if (!r.ok) throw new Error('tunnel_http_' + r.status);
    const data = await r.json();
    if (!data || data.ok !== true) throw new Error('local_bad_response');
    const texts = (Array.isArray(data.texts) ? data.texts : []).map(str).filter(Boolean);
    const images = (Array.isArray(data.images) ? data.images : []).map(str).filter((u) => /^https?:\/\//i.test(u));
    return { ok: true, texts, images, ignored: !!data.ignored || (!texts.length && !images.length) };
  } finally {
    clearTimeout(timer);
  }
}

/** 提取回复目标：群聊走 group_openid，单聊走 user_openid */
export function replyContextOf(payload, cfg) {
  const d = (payload && payload.d) || {};
  const t = str(payload && payload.t);
  const author = d.author || {};
  if (t === 'C2C_MESSAGE_CREATE') {
    return {
      c2c: true,
      openid: str(author.user_openid) || str(author.id),
      groupOpenid: '',
      msgId: str(d.id),
    };
  }
  return {
    c2c: false,
    openid: '',
    groupOpenid: str(d.group_openid) || str((cfg || {}).groupOpenid),
    msgId: str(d.id),
  };
}

/**
 * 处理一条 QQ 事件（群 @ / 单聊消息）：本机在线 → 本机插件结果；不在线 → 离线提示。
 * 返回 { via:'local'|'offline', ignored, texts, images, ctx, error? }
 */
export async function handleQqEvent(env, payload, opts) {
  const o = opts || {};
  const cfg = o.cfg || await resolveQqConfig(env);
  const t = str(payload && payload.t);
  if (t !== 'GROUP_AT_MESSAGE_CREATE' && t !== 'C2C_MESSAGE_CREATE') {
    return { via: 'skipped', ignored: true, texts: [], images: [], skipped: 'unsupported_event:' + t };
  }
  const d = (payload && payload.d) || {};
  const author = d.author || {};
  const isC2C = t === 'C2C_MESSAGE_CREATE';
  const ctx = replyContextOf(payload, cfg);
  const content = Array.isArray(d.content) ? d.content.join('') : str(d.content);
  const localEvent = {
    eventId: str(payload.id),
    type: t,
    msgId: ctx.msgId,
    c2c: isC2C,
    groupOpenid: ctx.groupOpenid,
    openid: ctx.openid,
    content,
    timestamp: str(d.timestamp),
    author: {
      id: isC2C ? ctx.openid : (str(author.member_openid) || str(author.id)),
      username: str(author.username) || str(author.member_nickname) || '',
    },
  };
  try {
    const r = await callLocalPlugin(env, localEvent, o.timeoutMs || 4500);
    return Object.assign({ via: 'local', ctx }, r);
  } catch (e) {
    return { via: 'offline', ignored: false, texts: [OFFLINE_TEXT], images: [], ctx, error: String((e && e.message) || e) };
  }
}

/** 把长文本切成不超过 limit 的若干段（按换行优先，避免截断指令/列表） */
export function splitReplyText(text, limit) {
  const max = limit || 1500;
  const s = String(text || '').trim();
  if (!s) return [];
  if (s.length <= max) return [s];
  const out = [];
  let rest = s;
  while (rest.length > max) {
    let cut = rest.lastIndexOf('\n', max);
    if (cut < max * 0.5) cut = max;
    out.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest) out.push(rest);
  return out.slice(0, 4);
}

/**
 * 通过被动回复把结果发回 QQ 群（同一 msg_id 的 msg_seq 递增，最多 5 条）。
 * result: { texts:[], images:[] }
 */
export async function sendQqReplies(env, cfg, ctx, result) {
  const isC2C = !!(ctx && ctx.c2c);
  const openid = isC2C ? str(ctx.openid) : '';
  const groupOpenid = isC2C ? '' : (str(ctx && ctx.groupOpenid) || cfg.groupOpenid);
  const msgId = str(ctx && ctx.msgId);
  const texts = Array.isArray(result && result.texts) ? result.texts : [];
  const images = Array.isArray(result && result.images) ? result.images : [];
  const jobs = [];
  for (const tx of texts) {
    for (const part of splitReplyText(tx)) jobs.push({ kind: 'text', text: part });
  }
  for (const u of images) jobs.push({ kind: 'image', url: u });
  const limited = jobs.slice(0, 5);
  const sent = [];
  let seq = 1;
  for (const job of limited) {
    if (job.kind === 'text') {
      const r = await sendQqPassiveText(env, { cfg, c2c: isC2C, openid, groupOpenid, msgId, content: job.text, msgSeq: seq });
      sent.push({ kind: 'text', ok: !!r.ok, error: r.error || '', id: r.id || '' });
    } else {
      const r = await sendQqPassiveImage(env, { cfg, c2c: isC2C, openid, groupOpenid, msgId, imageUrl: job.url, msgSeq: seq });
      sent.push({ kind: 'image', ok: !!r.ok, error: r.error || '', id: r.id || '' });
    }
    seq += 1;
  }
  return sent;
}
