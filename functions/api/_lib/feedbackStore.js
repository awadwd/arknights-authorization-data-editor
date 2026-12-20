// feedback.json 读写（跟踪 / 撤回接口共用）
// ---------------------------------------------------------------------------
// 与 feedback.js 使用同一份配置（cfg.feedback.storagePath / branch）。
// 写入时带 sha，冲突由调用方决定是否重读重试。

import { getAppConfig } from './appConfig.js';
import { FEEDBACK_REPO } from './feedbackTrack.js';

function ghHeaders(token) {
	return {
		Authorization: 'Bearer ' + token,
		Accept: 'application/vnd.github+json',
		'Content-Type': 'application/json; charset=utf-8',
		'User-Agent': 'Arknights-Feedback-Track',
	};
}

function decodeBase64Utf8(b64) {
	const bin = atob(String(b64 || ''));
	const bytes = new Uint8Array(bin.length);
	for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
	return new TextDecoder('utf-8').decode(bytes);
}

function encodeBase64Utf8(text) {
	const bytes = new TextEncoder().encode(text);
	let bin = '';
	const chunk = 0x8000;
	for (let i = 0; i < bytes.length; i += chunk) {
		bin += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
	}
	return btoa(bin);
}

export async function readFeedbackStore(env) {
	const token = String((env && env.GITHUB_TOKEN) || '').trim();
	if (!token) throw new Error('服务器配置错误：缺少 GitHub Token');
	let cfg = null;
	try { cfg = await getAppConfig(env); } catch (e) { /* KV 挂了就用默认值 */ }
	const fb = (cfg && cfg.feedback) || {};
	const path = fb.storagePath || 'feedback.json';
	const branch = fb.branch || 'master';

	const url = `https://api.github.com/repos/${FEEDBACK_REPO.owner}/${FEEDBACK_REPO.repo}/contents/${encodeURI(path)}?ref=${encodeURIComponent(branch)}`;
	const res = await fetch(url, { headers: ghHeaders(token) });
	if (res.status === 404) {
		return { list: [], sha: null, path, branch, token };
	}
	if (!res.ok) throw new Error(`读取 ${path} 失败: ${res.status}`);
	const file = await res.json();
	let list;
	try {
		list = JSON.parse(decodeBase64Utf8(file.content));
	} catch (e) {
		throw new Error(`${path} 不是合法 JSON`);
	}
	if (!Array.isArray(list)) throw new Error(`${path} 顶层不是数组`);
	return { list, sha: file.sha, path, branch, token };
}

export async function writeFeedbackStore(store, list, message) {
	const body = {
		message,
		content: encodeBase64Utf8(JSON.stringify(list, null, 2)),
		branch: store.branch,
	};
	if (store.sha) body.sha = store.sha;
	const res = await fetch(
		`https://api.github.com/repos/${FEEDBACK_REPO.owner}/${FEEDBACK_REPO.repo}/contents/${encodeURI(store.path)}`,
		{ method: 'PUT', headers: ghHeaders(store.token), body: JSON.stringify(body) }
	);
	if (!res.ok) {
		let detail = '';
		try {
			const j = await res.json();
			detail = j && j.message ? j.message : '';
		} catch (e) {}
		const err = new Error(`写入 ${store.path} 失败: ${res.status}${detail ? ' ' + detail : ''}`);
		err.status = res.status;
		throw err;
	}
	return await res.json().catch(() => ({}));
}
