// 反馈工单自动清理：把「已拒绝且超过保留期」的记录从反馈存储（KV）里摘掉。
//
// 为什么需要
// ------------------------------------------------------------------
// 工单列表在 KV 里是**整份 JSON 读写**：被拒绝的工单没有任何再读价值，却永久留在
// 列表里把读写体积越拖越大（每条还挂着 client 掩码、图片链接、长说明）。清掉它们是纯收益。
//
// 触发点（三处，全部幂等）
//   1) POST /api/feedback 提交成功后走 context.waitUntil 异步跑一次（不拖慢提交）
//   2) GET  /api/feedback?cleanup=1 且带 owner 令牌 → 同步清理，把结果带回响应
//   3) POST /api/admin/cleanup-feedback → 手动触发 / dryRun 预览
//
// 节流：KV 记 feedback:lastPurge，默认 12 小时内不重复跑。
// 读写统一走 _lib/feedbackStore.js（KV）；写完即生效，不再有 git sha 冲突。

import { getAppConfig } from './appConfig.js';
import { toTs } from './timeParse.js';
import { readFeedbackStore, writeFeedbackStore } from './feedbackStore.js';

const DEFAULT_DAYS = 30;
const MIN_RUN_GAP_MS = 12 * 3600 * 1000;
const THROTTLE_KEY = 'feedback:lastPurge';

// 历史上前端只写过 'rejected'；这里多认几种写法，避免早期手工改过的数据漏清。
const REJECTED = new Set(['rejected', 'reject', 'declined', 'denied', 'refused']);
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
 * 同步执行一次清理（读写 KV 反馈存储）。
 * @param {object} env
 * @param {{days?:number, dryRun?:boolean, force?:boolean}} opts
 * @returns {{ok:boolean, dryRun?:boolean, days?:number, total?:number, removed?:Array, kept?:number, error?:string, skipped?:boolean}}
 */
export async function purgeRejected(env, opts) {
	const o = opts || {};

	let cfg = null;
	try { cfg = await getAppConfig(env); } catch (e) { /* KV 挂了就用默认值 */ }
	const fb = (cfg && cfg.feedback) || {};
	const days = Math.max(1, Number(o.days || fb.retentionDays || DEFAULT_DAYS) || DEFAULT_DAYS);

	let store;
	try {
		store = await readFeedbackStore(env);
	} catch (e) {
		return { ok: false, error: '读取反馈存储失败: ' + (e && e.message) };
	}
	const list = store.list;

	// 判定全在 planPurge 里（纯函数，有属性测试兜底）
	const { removed, kept } = planPurge(list, { days });

	if (!removed.length) {
		return { ok: true, days, total: list.length, removed: [], kept: list.length, dryRun: !!o.dryRun };
	}
	if (o.dryRun) {
		return { ok: true, days, total: list.length, removed, kept: kept.length, dryRun: true };
	}

	try {
		await writeFeedbackStore(store, kept, `清理已拒绝反馈 ${removed.length} 条（超过 ${days} 天）`);
	} catch (e) {
		return { ok: false, error: '写回反馈存储失败: ' + (e && e.message) };
	}
	return { ok: true, days, total: list.length, removed, kept: kept.length, dryRun: false };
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
