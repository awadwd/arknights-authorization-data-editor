// 更新反馈状态API
// 用于更新单个反馈的状态（approve/reject）
// 只允许仓库 owner 调用（审核后台通过 axios 拦截器带 Authorization）。
// 工单存 KV（见 _lib/feedbackStore.js），不再写 repository 里的 feedback.json。

import { verifyRequest } from './_lib/auth.js';
import { readFeedbackStore, writeFeedbackStore } from './_lib/feedbackStore.js';

export async function onRequestPut(context) {
  try {
    const { request, env } = context;
    const auth = await verifyRequest(request);
    if (!auth) {
      return new Response(JSON.stringify({ success: false, error: 'not authenticated' }), {
        status: 401,
        headers: { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*' }
      });
    }
    if (!auth.isOwner) {
      return new Response(JSON.stringify({ success: false, error: 'forbidden: only owner' }), {
        status: 403,
        headers: { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*' }
      });
    }
    const { feedbackId, status, reason } = await request.json();

    if (!feedbackId || !status) {
      return new Response(JSON.stringify({
        success: false,
        error: '缺少必要参数'
      }), {
        status: 400,
        headers: {
          'Content-Type': 'application/json',
          'Access-Control-Allow-Origin': '*'
        }
      });
    }

    let store;
    try {
      store = await readFeedbackStore(env);
    } catch (e) {
      throw new Error('读取反馈数据失败: ' + (e && e.message));
    }

    // 2. 更新反馈状态
    const feedbackIndex = store.list.findIndex(f => f && String(f.id) === String(feedbackId));
    if (feedbackIndex === -1) {
      return new Response(JSON.stringify({
        success: false,
        error: '反馈不存在'
      }), {
        status: 404,
        headers: {
          'Content-Type': 'application/json',
          'Access-Control-Allow-Origin': '*'
        }
      });
    }

    store.list[feedbackIndex].status = status;
    store.list[feedbackIndex].reviewInfo = {
      reviewer: auth.username || 'admin',
      reviewTime: new Date().toISOString(),
      reason: reason || ''
    };

    // 3. 写回 KV
    await writeFeedbackStore(store, store.list, `更新反馈状态: #${feedbackId} -> ${status}`);

    return new Response(JSON.stringify({
      success: true,
      message: '反馈状态已更新'
    }), {
      headers: {
        'Content-Type': 'application/json',
        'Access-Control-Allow-Origin': '*'
      }
    });

  } catch (error) {
    console.error('更新反馈状态失败:', error);
    return new Response(JSON.stringify({
      success: false,
      error: error.message
    }), {
      status: 500,
      headers: {
        'Content-Type': 'application/json',
        'Access-Control-Allow-Origin': '*'
      }
    });
  }
}
