// 手动清理已拒绝反馈（管理员）
//
//   POST /api/admin/cleanup-feedback
//   Authorization: Bearer <owner token>
//   body: { days?: 30, dryRun?: boolean }
//
// 平时不用点它 —— POST /api/feedback 提交成功后会异步跑一次带节流的清理，
// 打开审核后台带 ?cleanup=1 也会同步跑一次。这个端点留给「想立刻清」和
// 「先看看会删哪些」两种场景（dryRun 只回清单，不写文件）。

import { verifyRequest } from '../_lib/auth.js';
import { purgeRejected, maybePurgeRejected } from '../_lib/feedbackCleanup.js';

function cors() {
	return {
		'Content-Type': 'application/json; charset=utf-8',
		'Access-Control-Allow-Origin': '*',
		'Access-Control-Allow-Methods': 'POST, OPTIONS',
		'Access-Control-Allow-Headers': 'Content-Type, Authorization',
		'Cache-Control': 'no-store'
	};
}

function json(data, status) {
	return new Response(JSON.stringify(data), { status: status || 200, headers: cors() });
}

export async function onRequestPost(context) {
	const auth = await verifyRequest(context.request);
	if (!auth) return json({ success: false, error: 'not authenticated（登录状态可能已过期，请重新登录）' }, 401);
	if (!auth.isOwner) {
		return json({ success: false, error: 'forbidden: only repo owner can purge feedback', currentUser: auth.username }, 403);
	}

	let body = {};
	try { body = (await context.request.json()) || {}; } catch (e) { body = {}; }

	const days = Number(body.days) > 0 ? Math.floor(Number(body.days)) : undefined;
	const dryRun = body.dryRun === true;

	try {
		const res = dryRun
			? await purgeRejected(context.env, { days, dryRun: true })
			: await maybePurgeRejected(context.env, { days, force: true });

		if (!res || !res.ok) {
			return json({ success: false, error: (res && res.error) || '清理失败' }, 500);
		}
		return json({
			success: true,
			dryRun,
			days: res.days,
			total: res.total,
			kept: res.kept,
			removedCount: (res.removed || []).length,
			removed: res.removed || []
		});
	} catch (e) {
		return json({ success: false, error: (e && e.message) || '清理异常' }, 500);
	}
}

export async function onRequestGet(context) {
	return json({
		success: true,
		hint: 'POST 这个地址才会清理；body 可传 { days: 30, dryRun: true } 先看清单'
	});
}

export async function onRequestOptions() {
	return new Response(null, { headers: cors() });
}
