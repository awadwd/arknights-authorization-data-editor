// 反馈清理逻辑的属性测试
// ---------------------------------------------------------------------------
// 目标：这是**唯一一处会真删线上数据**的判定，不能靠「我看了两眼觉得对」。
//
// 覆盖的隐式不变量（写之前谁都没明说过，但代码默认成立）：
//   I1 划分完备    removed ∪ kept = list，且 kept 保持原相对顺序
//                  （feedback.json 的追加顺序是历史语义，清理不能重排）
//   I2 幂等        planPurge(kept) 的 removed 必为空 —— 否则「清一次没清干净，
//                  再清一次又能删」，说明阈值判定不自洽
//   I3 保守性      非 rejected 的工单永不被删（status 判定的唯一职责）
//   I4 未知即留    拒绝时间解析不出来（at === 0）的工单永不被删
//   I5 严格下界    恰好 at === cutoff 保留，at === cutoff-1 删除
//                  （切在开区间，多留一天无害，少留一天是事故）
//   I6 双实现一致  服务端 _lib/timeParse.js 与前端 src/utils/feedbackTime.js
//                  对同一输入必须给出相同时间戳 —— 否则「后台说 3 天前、
//                  清理逻辑认为超期」，两边各说各话
//
// 已找到的反例（修之前）：
//   Date.parse("0") === 946656000000  → 2000-01-01
//   一条 createTime 为 "0" 的 rejected 工单会被判「超期 25 年」删除，
//   绕过 I4「未知即留」。所以 rejectedAt 改走位数解析（toTs）。
// ---------------------------------------------------------------------------

import { suite, G, show } from './pbt-runner.mjs';
import { planPurge, rejectedAt, isRejected } from '../functions/api/_lib/feedbackCleanup.js';
import { toTs as serverToTs } from '../functions/api/_lib/timeParse.js';
import { toTs as clientToTs } from '../src/utils/feedbackTime.js';

// ---------- 生成器 ----------

const STATUS_POOL = [
	'rejected', 'reject', 'REJECTED', ' Rejected ', 'declined', 'denied', 'refused',
	'approved', 'pending', '', ' ', 'REJECT', null, undefined, 0, 1, {}, [],
];

const statusGen = (rng) => {
	const r = rng();
	if (r < 0.55) return STATUS_POOL[Math.floor(rng() * 7) % 7]; // 多数是 rejected 变体
	return STATUS_POOL[Math.floor(rng() * STATUS_POOL.length) % STATUS_POOL.length];
};
statusGen.shrinks = (v) => {
	const out = [];
	if (v !== 'rejected') out.push('rejected');
	if (v !== 'approved') out.push('approved');
	return out;
};

// 时间字段：真实形态 + 边界脏值
const TIME_POOL = [
	'2026-12-05T15:00:18.318Z', '2026-06-26T08:52:32.199Z',
	'1796306198436', '1796306198', 1796306198436, 1796306198,
	'0', 0, '', ' ', null, undefined, 'null', 'NaN', 'abc', '2026-12-05',
	'2026-12-05 15:00:18', '2026/12/05', 946656000000,
];
// 1973~2001 的毫秒戳（曾让 `> 1e12` 分界算错 1000 倍），以及 2000-01-01 陷阱
const EDGE_MS = [0, 1, 999, 1000, 9999999999, 10000000000, 471983701921, 946656000000, 1e12, 1e12 + 1];

const timeGen = (rng) => {
	const r = rng();
	if (r < 0.35) {
		const s = Math.floor(rng() * 4e9);
		return rng() < 0.5 ? s : String(s);
	}
	if (r < 0.55) {
		const ms = Math.floor(rng() * 2e12);
		return rng() < 0.5 ? ms : String(ms);
	}
	if (r < 0.65) return EDGE_MS[Math.floor(rng() * EDGE_MS.length) % EDGE_MS.length];
	return TIME_POOL[Math.floor(rng() * TIME_POOL.length) % TIME_POOL.length];
};
timeGen.shrinks = (v) => {
	const out = [];
	if (v !== undefined) out.push(undefined);
	if (v !== 0) out.push(0);
	if (v !== '') out.push('');
	return out;
};

const feedbackGen = (rng) => {
	const f = { status: statusGen(rng), createTime: timeGen(rng) };
	// 一半放 reviewInfo.reviewTime，一半放顶层字段，模拟历史数据形态漂移
	const slot = Math.floor(rng() * 3);
	if (slot === 0) f.reviewInfo = { reviewTime: timeGen(rng), reviewer: 'admin' };
	else if (slot === 1) f.rejectTime = timeGen(rng);
	if (rng() < 0.4) f.updateTime = timeGen(rng);
	f.id = Math.floor(rng() * 1e6);
	return f;
};
feedbackGen.shrinks = (v) => {
	const out = [];
	if (v.status !== 'rejected') out.push(Object.assign({}, v, { status: 'rejected' }));
	if (v.status === 'rejected') out.push(Object.assign({}, v, { status: 'approved' }));
	return out;
};

const listGen = G.arrayOf(feedbackGen, 6);
const DAYS = 30;
const NOW = 1796482715853; // 2026-12-09 附近，固定住让反例稳定

/** 判一条工单在 planPurge 视角下应不应该被删 */
function shouldRemove(f, now, days) {
	if (!isRejected(f)) return false;
	const at = rejectedAt(f);
	return at > 0 && at < now - days * 86400000;
}

const specs = [
	{
		name: 'I1 划分完备且 kept 保持原顺序',
		gens: [listGen],
		prop: (list) => {
			const { removed, kept } = planPurge(list, { days: DAYS, now: NOW });
			if (removed.length + kept.length !== list.length) return false;
			// kept 必须能按原顺序从 list 里逐个对上（引用相等）
			let j = 0;
			for (let i = 0; i < list.length; i++) {
				if (j < kept.length && kept[j] === list[i]) j++;
			}
			return j === kept.length;
		},
	},
	{
		name: 'I2 幂等：清完再清不会再有可删项',
		gens: [listGen],
		prop: (list) => {
			const first = planPurge(list, { days: DAYS, now: NOW });
			const second = planPurge(first.kept, { days: DAYS, now: NOW });
			return second.removed.length === 0;
		},
	},
	{
		name: 'I3 非 rejected 的工单永不被删',
		gens: [listGen],
		prop: (list) => {
			const { kept } = planPurge(list, { days: DAYS, now: NOW });
			const keptSet = new Set(kept);
			for (const f of list) {
				if (!isRejected(f) && !keptSet.has(f)) return false;
			}
			return true;
		},
	},
	{
		name: 'I4 拒绝时间解析失败（0）的工单永不被删',
		gens: [listGen],
		prop: (list) => {
			const { kept } = planPurge(list, { days: DAYS, now: NOW });
			const keptSet = new Set(kept);
			for (const f of list) {
				if (isRejected(f) && rejectedAt(f) === 0 && !keptSet.has(f)) return false;
			}
			return true;
		},
	},
	{
		name: 'I5 严格下界：cutoff 保留 / cutoff-1 删除 / cutoff+1 保留',
		gens: [G.int(-5, 5)],
		prop: (delta) => {
			const cutoff = NOW - DAYS * 86400000;
			const at = cutoff + delta;
			// 用 ISO 串喂进去，避开秒/毫秒歧义
			const f = { status: 'rejected', reviewInfo: { reviewTime: new Date(at).toISOString() } };
			const { removed } = planPurge([f], { days: DAYS, now: NOW });
			const expectRemove = delta < 0;
			if (expectRemove !== (removed.length === 1)) {
				return false;
			}
			return true;
		},
	},
	{
		name: 'I6 双实现一致：服务端 timeParse ≡ 前端 feedbackTime',
		gens: [timeGen],
		prop: (v) => serverToTs(v) === clientToTs(v),
	},
	{
		name: '回归：Date.parse("0") 陷阱不再把「时间未知」当 2000 年',
		gens: [G.oneOf(G.str(), timeGen)],
		prop: () => {
			// "0" / 0 / "" / null 都必须解析成 0（未知），不能是 946656000000
			for (const v of ['0', 0, '', ' ', null, undefined]) {
				if (rejectedAt({ status: 'rejected', createTime: v }) !== 0) return false;
			}
			// 且这类工单即使 status=rejected 也必须留在 kept 里
			const list = ['0', 0, '', null].map((v, i) => ({ status: 'rejected', createTime: v, id: i }));
			return planPurge(list, { days: DAYS, now: NOW }).removed.length === 0;
		},
	},
	{
		name: '删除集合与独立判定函数逐条一致（防实现漂移）',
		gens: [listGen],
		prop: (list) => {
			const { removed, kept } = planPurge(list, { days: DAYS, now: NOW });
			const expected = list.filter((f) => shouldRemove(f, NOW, DAYS));
			if (expected.length !== removed.length) return false;
			// removed 里记的 id 必须来自 expected（同序）
			for (let i = 0; i < expected.length; i++) {
				const eid = expected[i].id != null ? expected[i].id : null;
				if (removed[i].id !== eid) return false;
			}
			return true;
		},
	},
];

const failed = suite('feedbackCleanup · planPurge', specs);
if (failed) {
	console.log('\n' + failed + ' 个属性失败');
	process.exit(1);
}
console.log('\n全部通过');
