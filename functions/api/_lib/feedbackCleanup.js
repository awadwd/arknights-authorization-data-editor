// 反馈工单自动清理：把「已拒绝且超过保留期」的记录从 feedback.json 里摘掉。
//
// 为什么需要
// ------------------------------------------------------------------
// feedback.json 是**整文件读写**：每次提交反馈、每次打开审核后台，都要把全量 JSON
// 拉一遍，改状态时还要整份写回去。被拒绝的工单没有任何再读价值，却永久留在文件里
// 把读写体积越拖越大（每条还挂着 client 掩码、图片链接、长说明）。清掉它们是纯收益。
//
// 触发点（三处，全部幂等）
//   1) POST /api/feedback 提交成功后走 context.waitUntil 异步跑一次（不拖慢提交）
//   2) GET  /api/feedback?cleanup=1 且带 owner 令牌 → 同步清理，把结果带回响应
//   3) POST /api/admin/cleanup-feedback → 手动触发 / dryRun 预览
//
// 节流：KV 记 feedback:lastPurge，默认 12 小时内不重复跑。没有这层的话，一天来
// 十条反馈就会对 GitHub 写十次 feedback.json，纯属自找 409。
//
// 并发：清理是「读 sha → 写回」，和用户提交/改状态共用同一个文件，必然有概率撞
// 409（sha 过期）。撞了就重读一次重算，第二次还失败就放弃 —— 下次触发自会再来。

import { getAppConfig } from './appConfig.js';
import { toTs } from './timeParse.js';

const REPO = { owner: 'awadwd', repo: 'arknights-authorization-data-editor' };
const DEFAULT_DAYS = 30;
const MIN_RUN_GAP_MS = 12 * 3600 * 1000;
const THROTTLE_KEY = 'feedback:lastPurge';

// 历史上前端只写过 'rejected'；这里多认几种写法，避免早期手工改过的数据漏清。
const REJECTED = new Set(['rejected', 'reject', 'declined', 'denied', 'refused']);

function ghHeaders(token) {
	return {
		Authorization: 'Bearer ' + token,
		Accept: 'application/vnd.github+json',
		'Content-Type': 'application/json; charset=utf-8',
		'User-Agent': 'Arknights-Feedback-Cleanup'
	};
}

function decodeContent(fileData) {
	const bin = atob(fileData.content || '');
	const bytes = new Uint8Array(bin.length);
	for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
	return new TextDecoder('utf-8').decode(bytes);
}

function encodeContent(text) {
	const bytes = new TextEncoder().encode(text);
	let bin = '';
	const chunk = 0x8000;
	for (let i = 0; i < bytes.length; i += chunk) {
		bin += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
	}
	return btoa(bin);
}

/** 判定一条工单是不是「已拒绝」 */
export function isRejected(f) {
	if (!f || typeof f !== 'object') return false;
	return REJECTED.has(String(f.status || '').trim().toLowerCase());
}

/**
 * 拒绝时间：优先 reviewInfo.reviewTime（改状态时写入），再退几个常见字段，
 * 最后退 createTime。拿不到任何时间戳时返回 0 → 视为「时间未知」，不清理。
 *
 * 解析走 toTs（位数判秒/毫秒），不用 Date.parse —— 后者对纯数字串直接返回 NaN，
 * 更糟的是把 "0" 解析成 946656000000（2000-01-01），足以让一条时间未知的工单
 * 被判「超期 25 年」而删掉。详见 _lib/timeParse.js 的注释。
 */
export function rejectedAt(f) {
	const cands = [
		f && f.reviewInfo && f.reviewInfo.reviewTime,
		f && f.rejectTime,
		f && f.reviewTime,
		f && f.updateTime,
		f && f.update_at,
		f && f.createTime
	];
	for (let i = 0; i < cands.length; i++) {
		const t = toTs(cands[i]);
		if (t) return t;
	}
	return 0;
}

/**
 * 纯函数：给定工单数组，算出该删哪些、该留哪些。不发请求、不读 KV、不看 env。
 *
 * 抽出来的唯一目的是可测 —— 这是唯一一处会**真删数据**的判定，
 * tests/feedbackCleanup.pbt.mjs 对它做随机测试。放进异步流程里就只能靠肉眼看。
 *
 * @param {Array} list 工单数组
 * @param {{days?:number, now?:number}} [opts]
 * @returns {{removed:Array, kept:Array, cutoff:number}}
 */
export function planPurge(list, opts) {
	const o = opts || {};
	const days = Math.max(1, Number(o.days) || DEFAULT_DAYS);
	const now = Number.isFinite(o.now) && o.now > 0 ? o.now : Date.now();
	const cutoff = now - days * 86400000;

	const removed = [];
	const kept = [];
	for (let i = 0; i < list.length; i++) {
		const f = list[i];
		if (isRejected(f)) {
			const at = rejectedAt(f);
			// at === 0 表示时间拿不到：宁可留着，也别误删刚拒绝的。
			// 严格 `<` 也是保守选择：恰好落在 cutoff 那一刻的工单保留，多留一天无害。
			if (at > 0 && at < cutoff) {
				removed.push({
					id: f && f.id != null ? f.id : null,
					boxId: (f && f.boxId) || '',
					type: (f && f.type) || '',
					rejectedAt: new Date(at).toISOString(),
					reviewer: (f && f.reviewInfo && f.reviewInfo.reviewer) || ''
				});
				continue;
			}
		}
		kept.push(f);
	}
	return { removed, kept, cutoff };
}

/**
 * 同步执行一次清理。
 * @param {object} env
 * @param {{days?:number, dryRun?:boolean, force?:boolean}} opts
 * @returns {{ok:boolean, dryRun?:boolean, days?:number, total?:number, removed?:Array, kept?:number, error?:string, skipped?:boolean}}
 */
export async function purgeRejected(env, opts) {
	const o = opts || {};
	const token = String((env && env.GITHUB_TOKEN) || '').trim();
	if (!token) return { ok: false, error: '缺少 GITHUB_TOKEN，无法清理' };

	let cfg = null;
	try { cfg = await getAppConfig(env); } catch (e) { /* KV 挂了就用默认值 */ }
	const fb = (cfg && cfg.feedback) || {};
	const filePath = fb.storagePath || 'feedback.json';
	const branch = fb.branch || 'master';
	const days = Math.max(1, Number(o.days || fb.retentionDays || DEFAULT_DAYS) || DEFAULT_DAYS);

	// 最多两轮：第一轮撞 sha 冲突就重读重算，第二轮仍失败就放弃
	for (let attempt = 0; attempt < 2; attempt++) {
		const getRes = await fetch(
			`https://api.github.com/repos/${REPO.owner}/${REPO.repo}/contents/${filePath}?ref=${encodeURIComponent(branch)}`,
			{ headers: ghHeaders(token) }
		);

		if (getRes.status === 404) {
			return { ok: true, days, total: 0, removed: [], kept: 0, dryRun: !!o.dryRun };
		}
		if (!getRes.ok) {
			const t = await getRes.text().catch(() => '');
			return { ok: false, error: `读取 ${filePath} 失败: ${getRes.status} ${t.slice(0, 120)}` };
		}

		const fileData = await getRes.json();
		let list;
		try {
			list = JSON.parse(decodeContent(fileData));
		} catch (e) {
			return { ok: false, error: 'feedback.json 不是合法 JSON，已放弃（避免写坏数据）' };
		}
		if (!Array.isArray(list)) {
			return { ok: false, error: 'feedback.json 顶层不是数组，已放弃' };
		}

		// 判定全在 planPurge 里（纯函数，有属性测试兜底）
		const { removed, kept } = planPurge(list, { days });

		if (!removed.length) {
			return { ok: true, days, total: list.length, removed: [], kept: list.length, dryRun: !!o.dryRun };
		}
		if (o.dryRun) {
			return { ok: true, days, total: list.length, removed, kept: kept.length, dryRun: true };
		}

		const putRes = await fetch(
			`https://api.github.com/repos/${REPO.owner}/${REPO.repo}/contents/${filePath}`,
			{
				method: 'PUT',
				headers: ghHeaders(token),
				body: JSON.stringify({
					message: `清理已拒绝反馈 ${removed.length} 条（超过 ${days} 天）`,
					content: encodeContent(JSON.stringify(kept, null, 2)),
					branch,
					sha: fileData.sha
				})
			}
		);

		if (putRes.ok) {
			return { ok: true, days, total: list.length, removed, kept: kept.length, dryRun: false };
		}

		// 409 / 422 = sha 过期（有人同时提交或改状态），重读一次再来
		const status = putRes.status;
		if (attempt === 0 && (status === 409 || status === 422)) {
			continue;
		}
		const t = await putRes.text().catch(() => '');
		return { ok: false, error: `写回 ${filePath} 失败: ${status} ${t.slice(0, 120)}` };
	}

	return { ok: false, error: '写回冲突，已放弃（下次触发会重试）' };
}

/**
 * 带节流的清理：默认 12 小时内最多跑一次。给 POST /api/feedback 的 waitUntil 用。
 * force=true 时无视节流（手动按钮、后台打开列表时用）。
 */
export async function maybePurgeRejected(env, opts) {
	const o = opts || {};
	const kv = env && env.AUTH_STORE;
	const now = Date.now();

	if (!o.force && kv) {
		try {
			const last = Number(await kv.get(THROTTLE_KEY)) || 0;
			if (last && now - last < MIN_RUN_GAP_MS) {
				return { ok: true, skipped: true, reason: '12 小时内已清理过' };
			}
		} catch (e) { /* KV 读失败就照跑，不能因为节流判断失败而不清理 */ }
	}

	const res = await purgeRejected(env, o);
	// 只有真的成功才记时间点；失败要允许下一次立刻重试
	if (res && res.ok && !res.dryRun && kv) {
		try { await kv.put(THROTTLE_KEY, String(now)); } catch (e) {}
	}
	return res;
}
