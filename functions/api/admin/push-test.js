// POST /api/admin/test-push — 给管理员自己发一条测试推送
// 用来验证 PushPlus token 到底通不通，不用等真的有人提交反馈。

import { verifyRequest } from '../_lib/auth.js';
import { pushAdmin, resolvePushToken } from '../_lib/pushplus.js';

function cors() {
  return {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
  };
}

export async function onRequestPost(context) {
  const auth = await verifyRequest(context.request);
  if (!auth) return new Response(JSON.stringify({ success: false, error: 'not authenticated' }), { status: 401, headers: cors() });
  if (!auth.isOwner) return new Response(JSON.stringify({ success: false, error: 'forbidden: only owner' }), { status: 403, headers: cors() });

  const token = await resolvePushToken(context.env);
  if (!token) {
    return new Response(JSON.stringify({
      success: false,
      error: '还没有配置 PushPlus token（环境变量 PUSHPLUS_TOKEN 或本页的 token 输入框）',
    }), { status: 400, headers: cors() });
  }

  const r = await pushAdmin(context.env, {
    title: '通行证工具 · 测试推送',
    content: '<div style="font-size:14px">这条是后台「发一条测试消息」发出的。'
      + '<br/>收到它说明新反馈工单的微信推送链路是通的。</div>',
    // 测试消息不去重，点几次发几次
    dedupeKey: '',
  });

  return new Response(JSON.stringify({
    success: !!r.ok,
    error: r.ok ? '' : (r.msg || r.error || 'push failed'),
  }), { headers: cors() });
}

export async function onRequestOptions() {
  return new Response(null, { headers: cors() });
}
