// POST /api/feedback-mine
//
// 查询「我的反馈工单」进度。
// 隐私约定：
//   · 请求必须逐条带上提交时拿到的 trackToken；服务端只返回哈希校验通过的单据。
//   · 只按 id + token 匹配，绝不按 userName / contact / 来源去检索，防止看到别人的工单。
//   · 返回字段是白名单（buildTicketView），不含联系方式、来源哈希等内部数据。

import {
	parseDataPrUrl,
	isValidTrackToken,
	verifyTrackToken,
	buildTicketView,
} from './_lib/feedbackTrack.js';
import { readFeedbackStore } from './_lib/feedbackStore.js';

const CORS = {
	'Content-Type': 'application/json; charset=utf-8',
	'Cache-Control': 'no-store',
	'Access-Control-Allow-Origin': '*',
};

function json(data, status) {
	return new Response(JSON.stringify(data), { status: status || 200, headers: CORS });
}

const PR_CACHE = new Map();
const PR_CACHE_TTL = 60 * 1000;
const MAX_TICKETS = 40;

function ghHeaders(token) {
	return {
		Authorization: 'Bearer ' + token,
		Accept: 'application/vnd.github+json',
		'User-Agent': 'Arknights-Feedback-Track',
		'X-GitHub-Api-Version': '2022-11-28',
	};
}

async function fetchJson(url, token) {
	const ctrl = new AbortController();
	const timer = setTimeout(() => ctrl.abort(), 8000);
	try {
		const res = await fetch(url, { headers: ghHeaders(token), signal: ctrl.signal });
		if (!res.ok) return { ok: false, status: res.status };
		return { ok: true, data: await res.json() };
	} catch (e) {
		return { ok: false, status: 0 };
	} finally {
		clearTimeout(timer);
	}
}

/** sha 是否已经在 branch 的历史里（GitHub compare: base=sha, head=branch） */
async function branchContains(token, pr, sha, branch) {
	const url = `https://api.github.com/repos/${pr.owner}/${pr.repo}/compare/${encodeURIComponent(sha)}...${encodeURIComponent(branch)}`;
	const r = await fetchJson(url, token);
	if (!r.ok || !r.data) return null;
	return r.data.status === 'ahead' || r.data.status === 'identical';
}

/** 审核通过的工单：看关联 PR 是否并入 dev / main */
async function resolveProgress(ticket, token) {
	const prUrl = ticket && ticket.reviewInfo && ticket.reviewInfo.prUrl;
	const pr = parseDataPrUrl(prUrl);
	if (!pr) return null;

	const key = `${pr.owner}/${pr.repo}#${pr.number}`;
	const hit = PR_CACHE.get(key);
	if (hit && Date.now() - hit.at < PR_CACHE_TTL) return hit.info;

	let info;
	const prRes = await fetchJson(
		`https://api.github.com/repos/${pr.owner}/${pr.repo}/pulls/${pr.number}`,
		token
	);
	if (!prRes.ok || !prRes.data) {
		info = { error: true };
	} else {
		const j = prRes.data;
		const merged = !!j.merged;
		const baseRef = j.base && j.base.ref ? String(j.base.ref) : '';
		const sha = j.merge_commit_sha || '';
		if (!merged || !sha) {
			info = { merged: false, baseRef, inMain: false, inDev: false };
		} else if (baseRef === 'main') {
			info = { merged: true, baseRef, inMain: true, inDev: true };
		} else if (baseRef === 'dev') {
			// 已合并进 dev；再看是否已随 dev → main 发布到正式版
			const inMain = await branchContains(token, pr, sha, 'main');
			info = { merged: true, baseRef, inMain: inMain === true, inDev: true };
		} else {
			const [inMain, inDev] = await Promise.all([
				branchContains(token, pr, sha, 'main'),
				branchContains(token, pr, sha, 'dev'),
			]);
			info = { merged: true, baseRef, inMain: inMain === true, inDev: inDev === true };
		}
	}

	if (!info.error) {
		PR_CACHE.set(key, { at: Date.now(), info });
		if (PR_CACHE.size > 300) PR_CACHE.delete(PR_CACHE.keys().next().value);
	}
	return info;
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
		const body = await readJsonBody(request, 20000);
		if (!body || !Array.isArray(body.tickets)) {
			return json({ success: false, error: '请求格式不正确' }, 400);
		}

		const wanted = new Map();
		for (const item of body.tickets.slice(0, MAX_TICKETS)) {
			if (!item || item.id == null) continue;
			const id = String(item.id).trim();
			const token = String(item.token || '').trim();
			if (!/^[0-9]{10,20}$/.test(id)) continue;
			// 同一 id 出现多次只取第一条
			if (!wanted.has(id)) wanted.set(id, token);
		}
		if (!wanted.size) {
			return json({ success: true, tickets: [], missing: [] });
		}

		let store;
		try {
			store = await readFeedbackStore(env);
		} catch (e) {
			console.error('[feedback-mine] 读取反馈失败:', e && e.message);
			return json({ success: false, error: '服务暂时不可用，请稍后再试' }, 500);
		}

		const byId = new Map();
		for (const f of store.list) {
			if (f && f.id != null) byId.set(String(f.id), f);
		}

		const matched = [];
		const missing = [];
		for (const [id, token] of wanted) {
			const ticket = byId.get(id);
			if (!ticket || !(await verifyTrackToken(ticket, token))) {
				missing.push(id);
				continue;
			}
			matched.push(ticket);
		}

		const token = store.token;
		const views = await Promise.all(
			matched.map(async (ticket) => {
				const info = await resolveProgress(ticket, token);
				return buildTicketView(ticket, info);
			})
		);

		return json({ success: true, tickets: views, missing });
	} catch (error) {
		console.error('[feedback-mine] 失败:', error && error.message);
		return json({ success: false, error: '查询失败，请稍后再试' }, 500);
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
