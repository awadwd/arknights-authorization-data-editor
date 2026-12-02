// 反馈来源封禁名单（管理端）
// ---------------------------------------------------------------------------
// GET  /api/admin/block-ip          读名单
// POST /api/admin/block-ip  { action: 'block'|'unblock', hash, masked?, region?, reason? }
//
// 名单存 KV（AUTH_STORE）的 blockedIps；hash 是提交时算好的加盐哈希，
// 没有明文 IP，所以即使名单泄露也定位不到具体地址。

import { verifyRequest } from '../_lib/auth.js';
import { readBlocks, addBlock, removeBlock } from '../_lib/abuseGuard.js';

function cors() {
	return {
		'Content-Type': 'application/json; charset=utf-8',
		'Access-Control-Allow-Origin': '*',
		'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
		'Access-Control-Allow-Headers': 'Content-Type, Authorization',
		'Cache-Control': 'no-store'
	};
}

function json(data, status) {
	return new Response(JSON.stringify(data), { status: status || 200, headers: cors() });
}

export async function onRequestGet(context) {
	const auth = await verifyRequest(context.request);
	if (!auth) return json({ success: false, error: 'not authenticated' }, 401);
	try {
		const list = await readBlocks(context.env);
		return json({ success: true, list: list });
	} catch (e) {
		return json({ success: false, error: e && e.message || 'read failed' }, 500);
	}
}

export async function onRequestPost(context) {
	const auth = await verifyRequest(context.request);
	if (!auth) return json({ success: false, error: 'not authenticated' }, 401);

	let body = {};
	try {
		body = await context.request.json();
	} catch (e) {
		return json({ success: false, error: '请求体不是合法 JSON' }, 400);
	}

	const action = String(body.action || 'block');
	const env = context.env;

	try {
		if (action === 'unblock') {
			if (!body.hash) return json({ success: false, error: '缺少 hash' }, 400);
			const list = await removeBlock(env, String(body.hash));
			return json({ success: true, list: list });
		}

		if (!body.hash) return json({ success: false, error: '缺少 hash（该反馈没有记录来源信息）' }, 400);
		const list = await addBlock(env, {
			hash: String(body.hash),
			masked: String(body.masked || ''),
			region: String(body.region || ''),
			reason: String(body.reason || '人工封禁'),
			by: (auth && auth.username) || ''
		});
		return json({ success: true, list: list });
	} catch (e) {
		return json({ success: false, error: e && e.message || 'write failed' }, 500);
	}
}

export async function onRequestOptions() {
	return new Response(null, { headers: cors() });
}
