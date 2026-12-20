// POST /api/feedback-withdraw
//
// 提交者撤回自己「审核中」的工单。
//   · 必须同时提供工单 id 与提交时拿到的 trackToken（服务端比对哈希）。
//   · 只有 status === 'pending' 的工单可以撤回；已被审核（通过/拒绝）的不能撤回。
//   · 失败一律返回同一句提示，不区分「工单不存在」和「凭据不对」。

import { isValidTrackToken, verifyTrackToken } from './_lib/feedbackTrack.js';
import { readFeedbackStore, writeFeedbackStore } from './_lib/feedbackStore.js';

const CORS = {
	'Content-Type': 'application/json; charset=utf-8',
	'Cache-Control': 'no-store',
	'Access-Control-Allow-Origin': '*',
};

function json(data, status) {
	return new Response(JSON.stringify(data), { status: status || 200, headers: CORS });
}

async function readJsonBody(request, maxBytes) {
	const raw = await request.text();
	if (!raw || raw.length > maxBytes) return null;
	try {
		return JSON.parse(raw);
	} catch (e) {
		return null;
	}
}

export async function onRequestPost(context) {
	const { request, env } = context;
	try {
		const body = await readJsonBody(request, 2000);
		const id = body && body.id != null ? String(body.id).trim() : '';
		const token = body && body.token != null ? String(body.token).trim() : '';
		if (!/^[0-9]{10,20}$/.test(id) || !isValidTrackToken(token)) {
			return json({ success: false, error: '工单不存在或凭据已失效' }, 404);
		}

		// 最多两轮：写回撞 sha 冲突就重读（可能管理员正好在改状态）
		for (let attempt = 0; attempt < 2; attempt++) {
			let store;
			try {
				store = await readFeedbackStore(env);
			} catch (e) {
				console.error('[feedback-withdraw] 读取反馈失败:', e && e.message);
				return json({ success: false, error: '服务暂时不可用，请稍后再试' }, 500);
			}

			const idx = store.list.findIndex((f) => f && String(f.id) === id);
			const ticket = idx >= 0 ? store.list[idx] : null;
			if (!ticket || !(await verifyTrackToken(ticket, token))) {
				return json({ success: false, error: '工单不存在或凭据已失效' }, 404);
			}

			const status = String(ticket.status || '').trim().toLowerCase();
			if (status !== 'pending') {
				return json({ success: false, error: '工单已进入审核或已处理，无法撤回' }, 409);
			}

			store.list.splice(idx, 1);
			try {
				await writeFeedbackStore(store, store.list, `撤回反馈: #${id} - ${ticket.boxId || '通用'}`);
				return json({ success: true, id: ticket.id });
			} catch (e) {
				const st = e && e.status;
				if (attempt === 0 && (st === 409 || st === 422)) continue;
				console.error('[feedback-withdraw] 写回失败:', e && e.message);
				return json({ success: false, error: '撤回失败，请稍后再试' }, 500);
			}
		}
		return json({ success: false, error: '撤回失败，请稍后再试' }, 500);
	} catch (error) {
		console.error('[feedback-withdraw] 失败:', error && error.message);
		return json({ success: false, error: '撤回失败，请稍后再试' }, 500);
	}
}

export async function onRequestOptions() {
	return new Response(null, {
		status: 204,
		headers: {
			'Access-Control-Allow-Origin': '*',
			'Access-Control-Allow-Methods': 'POST, OPTIONS',
			'Access-Control-Allow-Headers': 'Content-Type',
		},
	});
}
