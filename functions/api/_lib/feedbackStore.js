// 反馈工单存储（KV）
// ---------------------------------------------------------------------------
// 2026-12 之前，工单存在仓库根目录的 feedback.json 里：每次提交 / 改状态 / 撤回
// 都会产生一次 git commit，既把提交记录刷满，也让联系方式等运行期数据永久留在
// 公开历史里。现在统一放 KV：AUTH_STORE 的 `feedback:list` 一个 key。
//
// 迁移：KV 里还没有这个 key 时，从「删除 feedback.json 之前的最后一次提交」读一次
// 旧文件作为种子并写入 KV；之后不再读仓库文件。
// 写入时整份写回，读接口会返回 store.list / store.key / store.kv / store.token。

import { getAppConfig } from './appConfig.js';

export const FEEDBACK_KV_KEY = 'feedback:list';

// 旧 feedback.json 最后所在的提交（删除该文件前的主分支 HEAD，历史记录可回溯）
const LEGACY_REF = '52a27f89f2425e6c3cf0d9f1026b1a39976e787a';
const LEGACY_URL =
	'https://raw.githubusercontent.com/awadwd/arknights-authorization-data-editor/' +
	LEGACY_REF + '/feedback.json';

async function readLegacyFeedback() {
	let res;
	try {
		res = await fetch(LEGACY_URL, { headers: { 'User-Agent': 'Arknights-Feedback-Store' } });
	} catch (e) {
		throw new Error('读取历史反馈失败: ' + (e && e.message));
	}
	if (res.status === 404) return [];
	if (!res.ok) throw new Error(`读取历史反馈失败: ${res.status}`);
	let list;
	try {
		list = await res.json();
	} catch (e) {
		throw new Error('历史 feedback.json 不是合法 JSON');
	}
	if (!Array.isArray(list)) throw new Error('历史 feedback.json 顶层不是数组');
	return list;
}

export async function readFeedbackStore(env) {
	const kv = env && env.AUTH_STORE;
	if (!kv) throw new Error('服务器配置错误：缺少 KV 绑定 AUTH_STORE');
	let cfg = null;
	try { cfg = await getAppConfig(env); } catch (e) { /* KV 挂了就用默认 key */ }
	const fb = (cfg && cfg.feedback) || {};
	const key = fb.kvKey || FEEDBACK_KV_KEY;

	let raw = await kv.get(key);
	if (raw === null || raw === undefined) {
		// 首次迁移：把历史 feedback.json 灌进 KV
		const legacy = await readLegacyFeedback();
		raw = JSON.stringify(legacy);
		try { await kv.put(key, raw); } catch (e) { /* 下次写回会再落盘 */ }
	}

	let list;
	try {
		list = JSON.parse(raw);
	} catch (e) {
		throw new Error('反馈存储不是合法 JSON');
	}
	if (!Array.isArray(list)) throw new Error('反馈存储顶层不是数组');

	return {
		list,
		key,
		kv,
		token: String((env && env.GITHUB_TOKEN) || '').trim(),
	};
}

// 保留 (store, list, message) 的旧签名：message 只用于语义说明，KV 写入不需要 commit message
export async function writeFeedbackStore(store, list, message) {
	if (!store || !store.kv) throw new Error('反馈存储未初始化');
	const next = Array.isArray(list) ? list : store.list;
	await store.kv.put(store.key, JSON.stringify(next));
	store.list = next;
	return { ok: true };
}
