// 反馈 API - 接收用户反馈并保存到 GitHub（反馈仓库 = 部署仓库自身）
import { getAppConfig } from './_lib/appConfig.js';
import { pushAdmin, esc } from './_lib/pushplus.js';

// 反馈存储仓库固定为部署仓库自身（即本 Pages 项目对应的 GitHub 仓库）
const FEEDBACK_REPO = { owner: 'awadwd', repo: 'arknights-authorization-data-editor' };

export async function onRequestPost(context) {
  try {
    const { request, env } = context;
    const feedback = await request.json();

    // 没有盒号的「非数据类」反馈（问题反馈/功能建议）也收：
    // 审核端看到 modifyData 为空会走人工处理，不会去改 Box_Id.json。
    const NON_DATA_TYPES = ['问题反馈', '功能建议', '使用问题', '功能异常', '条码缺失', '其他'];

    // 验证必要字段
    if (!feedback || !String(feedback.type || '').trim()) {
      return new Response(JSON.stringify({
        success: false,
        error: '缺少必要字段'
      }), {
        status: 400,
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'Access-Control-Allow-Origin': '*'
        }
      });
    }

    if (!feedback.boxId) {
      if (!NON_DATA_TYPES.includes(String(feedback.type).trim())) {
        return new Response(JSON.stringify({
          success: false,
          error: '缺少盒号'
        }), {
          status: 400,
          headers: {
            'Content-Type': 'application/json; charset=utf-8',
            'Access-Control-Allow-Origin': '*'
          }
        });
      }
      feedback.boxId = '通用';
    }

    // 从环境变量获取 GitHub Token（secret，不入 KV）
    const githubToken = env.GITHUB_TOKEN;
    if (!githubToken) {
      return new Response(JSON.stringify({
        success: false,
        error: '服务器配置错误：缺少 GitHub Token',
        debug: { hint: '请在 Cloudflare Pages Settings 中配置环境变量 GITHUB_TOKEN' }
      }), {
        status: 500,
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'Access-Control-Allow-Origin': '*'
        }
      });
    }

    // 清理 Token（移除可能的换行符、空格）
    const cleanToken = githubToken.trim();
    if (cleanToken !== githubToken) {
      console.warn('GitHub Token 包含首尾空格，已自动清理');
    }

    const cfg = await getAppConfig(env);
    const fb = (cfg && cfg.feedback) || {};
    const filePath = fb.storagePath || 'feedback.json';
    const branch = fb.branch || 'master';

    // 1. 读取现有的 feedback.json
    let feedbackList = [];
    let fileSha = null;

    try {
      const getResponse = await fetch(
        `https://api.github.com/repos/${FEEDBACK_REPO.owner}/${FEEDBACK_REPO.repo}/contents/${filePath}`,
        {
          headers: {
            'Authorization': 'token ' + cleanToken,
            'Accept': 'application/vnd.github.v3+json',
            'User-Agent': 'Cloudflare-Worker'
          }
        }
      );

      if (getResponse.ok) {
        const fileData = await getResponse.json();
        fileSha = fileData.sha;
        // 解码 base64 内容（处理 UTF-8）
        const binaryString = atob(fileData.content);
        const bytes = new Uint8Array(binaryString.length);
        for (let i = 0; i < binaryString.length; i++) {
          bytes[i] = binaryString.charCodeAt(i);
        }
        const content = new TextDecoder('utf-8').decode(bytes);
        feedbackList = JSON.parse(content);
      } else if (getResponse.status === 404) {
        // 文件不存在，创建新数据
        feedbackList = [];
      } else {
        const responseText = await getResponse.text();
        let errorDetail = responseText;
        try {
          const errorData = JSON.parse(responseText);
          errorDetail = errorData.message || errorData.error || responseText;
        } catch (e) {}
        throw new Error(`GitHub API 错误 ${getResponse.status}: ${errorDetail}`);
      }
    } catch (error) {
      console.error('读取 feedback.json 失败:', error);
      if (error.message.includes('404') === false && error.message.includes('Not Found') === false) {
        return new Response(JSON.stringify({
          success: false,
          error: '读取反馈数据失败',
          debug: { message: error.message }
        }), {
          status: 500,
          headers: {
            'Content-Type': 'application/json; charset=utf-8',
            'Access-Control-Allow-Origin': '*'
          }
        });
      }
    }

    // 2. 添加新反馈
    feedback.id = Date.now();
    feedback.createTime = new Date().toISOString();
    feedback.status = 'pending';
    feedbackList.push(feedback);

    // 3. 写回 GitHub（UTF-8 编码后转 base64）
    const encoder = new TextEncoder();
    const data = encoder.encode(JSON.stringify(feedbackList, null, 2));
    let binary = '';
    for (let i = 0; i < data.length; i++) {
      binary += String.fromCharCode(data[i]);
    }
    const content = btoa(binary);

    const updateData = {
      message: `新增反馈: ${feedback.boxId} - ${feedback.type}`,
      content: content,
      branch: branch
    };
    if (fileSha) updateData.sha = fileSha;

    const updateResponse = await fetch(
      `https://api.github.com/repos/${FEEDBACK_REPO.owner}/${FEEDBACK_REPO.repo}/contents/${filePath}`,
      {
        method: 'PUT',
        headers: {
          'Authorization': 'token ' + cleanToken,
          'Accept': 'application/vnd.github.v3+json',
          'Content-Type': 'application/json; charset=utf-8',
          'User-Agent': 'Cloudflare-Worker'
        },
        body: JSON.stringify(updateData)
      }
    );

    if (!updateResponse.ok) {
      const responseText = await updateResponse.text();
      let errorDetail = responseText;
      try {
        const errorData = JSON.parse(responseText);
        errorDetail = errorData.message || errorData.error || responseText;
      } catch (e) {}
      throw new Error(`GitHub API 更新失败 ${updateResponse.status}: ${errorDetail}`);
    }

    // 落库成功 → 立刻推一条给管理员。推送失败不影响用户侧的「提交成功」。
    let notified = { ok: false, skipped: 'disabled' };
    try {
      const cfg2 = await getAppConfig(env);
      if (!cfg2 || !cfg2.notify || cfg2.notify.feedbackPush !== false) {
        const origin = new URL(request.url).origin;
        notified = await pushAdmin(env, {
          title: '新反馈 · ' + feedback.type + ' · ' + feedback.boxId,
          content: buildFeedbackHtml(feedback, origin),
          dedupeKey: 'feedback:' + feedback.id,
        });
      }
    } catch (e) {
      console.error('推送新反馈失败:', e && e.message);
    }

    return new Response(JSON.stringify({
      success: true,
      message: '反馈提交成功',
      id: feedback.id,
      notified: notified && notified.ok === true
    }), {
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Access-Control-Allow-Origin': '*'
      }
    });

  } catch (error) {
    console.error('反馈提交失败:', error);
    return new Response(JSON.stringify({
      success: false,
      error: error.message
    }), {
      status: 500,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Access-Control-Allow-Origin': '*'
      }
    });
  }
}

// 处理 GET 请求（获取反馈列表）
export async function onRequestGet(context) {
  try {
    const { env } = context;

    const githubToken = env.GITHUB_TOKEN;
    if (!githubToken) {
      return new Response(JSON.stringify({
        success: false,
        error: '服务器配置错误：缺少 GitHub Token'
      }), {
        status: 500,
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'Access-Control-Allow-Origin': '*'
        }
      });
    }

    const cleanToken = githubToken.trim();
    const cfg = await getAppConfig(env);
    const fb = (cfg && cfg.feedback) || {};
    const filePath = fb.storagePath || 'feedback.json';

    const getResponse = await fetch(
      `https://api.github.com/repos/${FEEDBACK_REPO.owner}/${FEEDBACK_REPO.repo}/contents/${filePath}`,
      {
        headers: {
          'Authorization': 'token ' + cleanToken,
          'Accept': 'application/vnd.github.v3+json',
          'User-Agent': 'Cloudflare-Worker'
        }
      }
    );

    if (getResponse.ok) {
      const fileData = await getResponse.json();
      const binaryString = atob(fileData.content);
      const bytes = new Uint8Array(binaryString.length);
      for (let i = 0; i < binaryString.length; i++) {
        bytes[i] = binaryString.charCodeAt(i);
      }
      const content = new TextDecoder('utf-8').decode(bytes);
      const feedbackList = JSON.parse(content);

      return new Response(JSON.stringify({
        success: true,
        data: feedbackList
      }), {
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'Access-Control-Allow-Origin': '*'
        }
      });
    } else if (getResponse.status === 404) {
      return new Response(JSON.stringify({
        success: true,
        data: []
      }), {
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'Access-Control-Allow-Origin': '*'
        }
      });
    } else {
      const responseText = await getResponse.text();
      let errorDetail = responseText;
      try {
        const errorData = JSON.parse(responseText);
        errorDetail = errorData.message || errorData.error || responseText;
      } catch (e) {}
      throw new Error(`GitHub API 错误 ${getResponse.status}: ${errorDetail}`);
    }

  } catch (error) {
    console.error('读取反馈列表失败:', error);
    return new Response(JSON.stringify({
      success: false,
      error: error.message
    }), {
      status: 500,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Access-Control-Allow-Origin': '*'
      }
    });
  }
}

// ---------------------------------------------------------------------------
// 推送消息体
// ---------------------------------------------------------------------------

// Workers 里 toLocaleString 的时区支持不稳定，直接按 UTC+8 手算。
function fmtCnTime(iso) {
  const t = Date.parse(iso || '') || Date.now();
  const d = new Date(t + 8 * 3600 * 1000);
  const p = (n) => String(n).padStart(2, '0');
  return d.getUTCFullYear() + '-' + p(d.getUTCMonth() + 1) + '-' + p(d.getUTCDate()) +
    ' ' + p(d.getUTCHours()) + ':' + p(d.getUTCMinutes());
}

function buildFeedbackHtml(fb, origin) {
  const rows = [];
  const row = (k, v) => {
    if (v === undefined || v === null || v === '') return;
    rows.push('<tr><td style="padding:3px 12px 3px 0;color:#6b7688;white-space:nowrap">' + esc(k) +
      '</td><td style="padding:3px 0;color:#1f2d3d">' + esc(v) + '</td></tr>');
  };
  row('类型', fb.type);
  row('盒号', fb.boxId);
  row('提交人', fb.contact || '匿名');
  row('时间', fmtCnTime(fb.createTime));

  const modify = fb.modifyData && typeof fb.modifyData === 'object' ? fb.modifyData : {};
  const diffs = Object.keys(modify).map((k) => {
    const v = modify[k];
    const shown = v && typeof v === 'object' ? JSON.stringify(v) : String(v == null ? '' : v);
    return '<li style="margin:2px 0"><code>' + esc(k) + '</code> → ' + esc(shown.slice(0, 80)) + '</li>';
  }).join('');

  const descRaw = String(fb.description || '').trim();
  const desc = descRaw
    ? '<div style="margin-top:8px;color:#3d4c63">说明：' + esc(descRaw.slice(0, 300)) +
      (descRaw.length > 300 ? '…' : '') + '</div>'
    : '';

  return '<div style="font-size:14px;line-height:1.65">' +
    '<div style="font-weight:700;font-size:16px;margin-bottom:6px">收到一条新反馈</div>' +
    '<table style="border-collapse:collapse;font-size:13px">' + rows.join('') + '</table>' +
    (diffs ? '<div style="margin-top:8px">改动：<ul style="margin:4px 0 0 18px;padding:0">' + diffs + '</ul></div>' : '') +
    desc +
    '<div style="margin-top:12px"><a href="' + esc(origin) + '/" style="color:#7c6af0">打开审核后台</a>' +
    '<span style="color:#98a2b3"> · 工单 #' + esc(fb.id) + '</span></div>' +
    '</div>';
}

// 处理 OPTIONS 请求（CORS 预检）
export async function onRequestOptions(context) {
  return new Response(null, {
    headers: {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type'
    }
  });
}
