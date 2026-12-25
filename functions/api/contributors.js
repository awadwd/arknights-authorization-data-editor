// GET /api/contributors
//
// 「关于我们 → 玩家贡献」的自动上榜数据。
//
// 规则（与产品约定一致）：
//   · 只有 status === 'approved' 的反馈才算「有效贡献」——审核通过并开出数据修改单，
//     灌水、重复提交、被拒的都天然不计；
//   · 必须 allowCredit === true（提交时用户勾了「同意公开署名」才上榜）——
//     用户名能不能公开由用户自己决定，没勾的只用于审核回信；
//   · 按提交时填的 userName 归并（忽略大小写、去首尾空格），同一用户名 >= 3 次才上榜；
//   · 老工单没有 userName / allowCredit 的（改造前提交）不参与统计；
//   · 排序：次数降序 → 最近一次有效贡献时间降序。
//
// 之所以放在服务端算：客户端拿不到完整工单列表（里面还有联系方式、来源哈希），
// 也不可能把几百条工单下发到手机上去聚合。工单现已存 KV（见 _lib/feedbackStore.js）。
//
// 缓存：模块内存 5 分钟 + 节点级边缘缓存 5 分钟，客户端再加 10 分钟本地缓存。
// 有效贡献次数不会秒级变化，没必要每次进「关于我们」都读 KV。

import { readFeedbackStore } from './_lib/feedbackStore.js';
import { edgeGet, edgePut } from './_lib/edgeCache.js';

const MIN_COUNT = 3;
const MEM_TTL = 5 * 60 * 1000;
const EDGE_TTL = 300;

let _mem = { at: 0, data: null };

function json(data, status, maxAge) {
  return new Response(JSON.stringify(data), {
    status: status || 200,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'public, max-age=' + (maxAge || 0),
      'Access-Control-Allow-Origin': '*'
    }
  });
}

/** 昵称清洗：去控制字符、限长，避免把奇怪的东西原样贴到「关于我们」 */
function cleanName(v) {
  return String(v == null ? '' : v)
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 24);
}

// 导出仅为本地单测/排查用；Pages Functions 只认 onRequest* 导出，多余的导出无副作用
export function aggregate(list) {
  const map = new Map();
  for (const f of list) {
    if (!f || typeof f !== 'object') continue;
    if (String(f.status || '') !== 'approved') continue;
    // 没明确同意公开署名的一律不上榜（老工单没有这个字段 → 同样不上榜）
    if (f.allowCredit !== true) continue;
    const name = cleanName(f.userName || f.user_name || f.username);
    if (!name) continue;
    const key = name.toLowerCase();
    const time = String(
      (f.reviewInfo && (f.reviewInfo.approvedAt || f.reviewInfo.at)) ||
      f.reviewedAt || f.createTime || ''
    );
    const cur = map.get(key) || { name, count: 0, lastAt: '' };
    cur.count += 1;
    if (time && time > cur.lastAt) cur.lastAt = time;
    map.set(key, cur);
  }
  return Array.from(map.values())
    .filter((c) => c.count >= MIN_COUNT)
    .sort((a, b) => b.count - a.count || String(b.lastAt).localeCompare(String(a.lastAt)))
    .map((c) => ({ name: c.name, count: c.count, lastAt: c.lastAt }));
}

export async function onRequest(context) {
  const { request, env } = context;
  if (request.method === 'OPTIONS') {
    return new Response(null, {
      status: 204,
      headers: { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET, OPTIONS' }
    });
  }

  const cached = await edgeGet('feedback-contributors');
  if (cached) return cached;

  const now = Date.now();
  if (_mem.data && now - _mem.at < MEM_TTL) {
    return json(_mem.data, 200, EDGE_TTL);
  }

  let list = null;
  try {
    const store = await readFeedbackStore(env);
    list = store.list;
  } catch (e) {
    console.error('[contributors] 读反馈存储失败：', e && e.message);
  }
  if (!list) {
    // 拿不到工单：不要把「没人贡献」这种假结论缓存下来，直接让客户端用静态名单
    return json(
      { ok: false, error: 'feedback_unavailable', min: MIN_COUNT, list: [] },
      503,
      0
    );
  }

  const data = {
    ok: true,
    min: MIN_COUNT,
    total: list.length,
    approved: list.filter((f) => f && String(f.status || '') === 'approved').length,
    updatedAt: new Date().toISOString(),
    list: aggregate(list)
  };
  _mem = { at: now, data };
  const res = json(data, 200, EDGE_TTL);
  await edgePut(context, 'feedback-contributors', res, EDGE_TTL);
  return res;
}
