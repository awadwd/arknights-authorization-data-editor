// POST /api/admin/test-push — 给管理员自己发一条测试推送
// 用来验证 PushPlus token 到底通不通，不用等真的有人提交反馈。
//
// 两个坑（2026-12 修）：
//   1. 只读 KV 里的 token → 用户刚在输入框粘贴完、还没点「保存配置」就点测试，
//      必然报「还没有配置 token」；就算保存了，KV 是全球最终一致，换一个边缘节点
//      读回来最长要等 60 秒，同样报没配置。所以请求体里带了 token 就直接用它。
//   2. 失败信息太笼统。PushPlus 自己的 code/msg（token 无效、账号未绑定微信、
//      当日额度用完）才是真正有用的，原样透出来。

import { verifyRequest } from '../_lib/auth.js';
import { pushAdmin, resolvePushToken, getLastPush } from '../_lib/pushplus.js';

function cors() {
  return {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
  };
}

async function requireOwner(context) {
  const auth = await verifyRequest(context.request);
  if (!auth) return { ok: false, error: 'not authenticated', status: 401 };
  if (!auth.isOwner) return { ok: false, error: 'forbidden: only owner', status: 403 };
  return { ok: true };
}

// GET /api/admin/test-push — 诊断：到底有没有 token、上一次真推是什么结果
export async function onRequestGet(context) {
  const guard = await requireOwner(context);
  if (!guard.ok) {
    return new Response(JSON.stringify({ success: false, error: guard.error }), {
      status: guard.status, headers: cors(),
    });
  }
  const env = context.env;
  const fromEnv = !!(env && env.PUSHPLUS_TOKEN);
  let fromKv = false;
  try {
    fromKv = !!(await resolvePushToken(env));
  } catch (e) { /* 读失败就当没有 */ }
  const last = await getLastPush(env);
  return new Response(JSON.stringify({
    success: true,
    configured: !!(fromEnv || fromKv),
    fromEnv,
    fromKv,
    last,
  }), { headers: cors() });
}

export async function onRequestPost(context) {
  const guard = await requireOwner(context);
  if (!guard.ok) {
    return new Response(JSON.stringify({ success: false, error: guard.error }), {
      status: guard.status, headers: cors(),
    });
  }

  const env = context.env;

  // 请求体可选：{ token } —— 页面上刚粘贴、还没落库的 token 也能直接测
  let bodyToken = '';
  try {
    const body = await context.request.json();
    bodyToken = String((body && body.token) || '').trim();
  } catch (e) { /* 没有 body 就用已保存的 */ }

  const token = bodyToken || await resolvePushToken(env);
  if (!token) {
    return new Response(JSON.stringify({
      success: false,
      error: '还没有配置 PushPlus token（环境变量 PUSHPLUS_TOKEN 或本页的 token 输入框）',
    }), { status: 400, headers: cors() });
  }

  const r = await pushAdmin(env, {
    token,
    title: '通行证工具 · 测试推送',
    content: '<div style="font-size:14px">这条是后台「发一条测试消息」发出的。'
      + '<br/>收到它说明新反馈工单的微信推送链路是通的。</div>',
    // 测试消息不去重，点几次发几次
    dedupeKey: '',
  });

  const error = r.ok ? '' : (
    r.skipped === 'no-token'
      ? '没有读到 token（可能刚保存还在 KV 同步，请重试一次）'
      : (r.msg || r.error || 'push failed')
  );

  return new Response(JSON.stringify({
    success: !!r.ok,
    error,
    // 带上 PushPlus 原始 code，方便区分「token 失效」和「网络超时」
    code: r.code,
  }), { headers: cors() });
}

export async function onRequestOptions() {
  return new Response(null, { headers: cors() });
}
