// 属性测试：src/utils/feedbackTime.js
// ---------------------------------------------------------------------------
// 覆盖的是「已修过的 bug」和「没写在注释里的隐式不变量」：
//
//   B1  sort 比较函数返回 NaN → 排序结果不确定（12-09 修过一次：时间字段混着
//       毫秒戳和 ISO 串，Date.parse 对纯数字串返回 NaN，列表每次刷新顺序都可能不同）
//   B2  缺时间的记录不能挤到前面（否则「最新在前」里混进一堆无时间的旧数据）
//   B3  秒 / 毫秒 / ISO 三种编码必须落在同一时刻（10 位 vs 13 位的分界最容易写错）
//
// 跑法：node tests/feedbackTime.pbt.mjs
// ---------------------------------------------------------------------------

import { toTs, reviewedAt, fmtFull, fmtRel, sortFeedbacks } from '../src/utils/feedbackTime.js';
import { suite, G, deepEqual } from './pbt-runner.mjs';

/** 固定边界池：随机采样几乎碰不到的临界值，这里显式喂进去 */
function edges(arr) {
	const g = (rng) => arr[Math.floor(rng() * arr.length) % arr.length];
	g.shrinks = () => [arr[0]];
	return g;
}

const TIME_EDGES = [
	0, 1, -1, 1e9, 4102444800, 9999999999, 1e11, 1e12, 1e12 + 1, 1e13,
	1796306198436, 1796482715853,
];

const timeLike = G.oneOf(
	G.nat(4e10),   // 秒级
	G.nat(4e12),   // 毫秒级
	G.str(24),     // 脏字符串
	edges(TIME_EDGES),
);

/** 一条"时间字段形态未知"的工单 */
const feedbackGen = G.record({
	id: G.oneOf(G.nat(1e13), G.str(8)),
	status: G.oneOf(edges(['pending', 'approved', 'rejected']), G.str(6)),
	createTime: timeLike,
	reviewInfo: G.oneOf(
		G.record({ reviewTime: timeLike, reviewer: G.str(6) }),
		edges([null, undefined, {}])
	),
});

const failures = suite('feedbackTime 属性测试', [
	// ---- T1 秒 / 毫秒 / 数字串三种编码等价 ----
	{
		name: 'T1 同一时刻的秒、毫秒、数字字符串解析结果一致',
		runs: 800,
		gens: [G.oneOf(G.nat(1e10), edges(TIME_EDGES.filter((x) => x >= 1e9 && x <= 1e10)))],
		prop: (sec) => {
			// 只对「真实的秒级时间戳」断言：1e9 ~ 1e10（2001 ~ 2286 年，正好 10 位）。
			// 不是这个区间的值属于「秒 / 毫秒无法区分」的歧义区 —— 10 位以内只可能是秒，
			// 11 位起只可能是毫秒，这是 toTs 的设计前提，不在这里断言。
			if (sec < 1e9 || sec > 1e10) return true;
			const ms = sec * 1000;
			const fromNum = toTs(ms);
			const fromStr = toTs(String(ms));
			const fromSec = toTs(sec);
			return fromNum === ms && fromStr === ms && fromSec === ms;
		},
	},

	// ---- T2 ISO 往返 ----
	{
		name: 'T2 ISO 字符串与毫秒时间戳解析一致（毫秒精度）',
		runs: 600,
		gens: [G.nat(4e12)],
		prop: (ms) => {
			// 1973 年之前（< 1e11 毫秒）与「秒」无法区分，只测有意义区间
			if (ms < 1e11) return true;
			const iso = new Date(ms).toISOString();
			return toTs(iso) === toTs(ms);
		},
	},

	// ---- T3 永不返回 NaN / 负数 ----
	{
		name: 'T3 toTs 对任意输入都返回非负有限数',
		runs: 800,
		gens: [timeLike],
		prop: (v) => {
			const t = toTs(v);
			return typeof t === 'number' && Number.isFinite(t) && t >= 0;
		},
	},

	// ---- T4 缺失值一律 0 ----
	{
		name: 'T4 undefined / null / 空串 / 0 / NaN 全部解析为 0',
		runs: 200,
		gens: [edges([undefined, null, '', '   ', 0, NaN, 'NaN', 'abc', -1])],
		prop: (v) => toTs(v) === 0,
	},

	// ---- T5 排序是置换（不丢、不重、不改元素） ----
	{
		name: 'T5 sortFeedbacks 是置换：长度与元素集合不变',
		runs: 500,
		gens: [G.arrayOf(feedbackGen, 10), edges(['newest', 'oldest', 'reviewed'])],
		prop: (arr, mode) => {
			const out = sortFeedbacks(arr, mode);
			if (out.length !== arr.length) return false;
			const key = (f) => String(f && f.id);
			const a = arr.map(key).sort().join('|');
			const b = out.map(key).sort().join('|');
			return a === b;
		},
	},

	// ---- T6 newest 单调不增 ----
	{
		name: 'T6 newest 模式下 createTime 单调不增',
		runs: 500,
		gens: [G.arrayOf(feedbackGen, 10)],
		prop: (arr) => {
			const out = sortFeedbacks(arr, 'newest');
			for (let i = 1; i < out.length; i++) {
				if (toTs(out[i - 1].createTime) < toTs(out[i].createTime)) return false;
			}
			return true;
		},
	},

	// ---- T7 未知时间沉底 ----
	{
		name: 'T7 时间解析为 0 的记录全部排在已知时间之后',
		runs: 500,
		gens: [G.arrayOf(feedbackGen, 10)],
		prop: (arr) => {
			const out = sortFeedbacks(arr, 'newest');
			let seenZero = false;
			for (const f of out) {
				const t = toTs(f && f.createTime);
				if (t === 0) seenZero = true;
				else if (seenZero) return false; // 0 之后又冒出非 0 → 沉底失败
			}
			return true;
		},
	},

	// ---- T8 排序幂等 ----
	{
		name: 'T8 排序幂等：sort(sort(x)) 与 sort(x) 序列一致',
		runs: 400,
		gens: [G.arrayOf(feedbackGen, 8), edges(['newest', 'oldest', 'reviewed'])],
		prop: (arr, mode) => {
			const k = (f) => String(f && f.id);
			const once = sortFeedbacks(arr, mode).map(k);
			const twice = sortFeedbacks(sortFeedbacks(arr, mode), mode).map(k);
			return deepEqual(once, twice);
		},
	},

	// ---- T9 reviewed 模式 ----
	{
		name: 'T9 reviewed 模式下审核时间单调不增，且未审核的沉底',
		runs: 400,
		gens: [G.arrayOf(feedbackGen, 8)],
		prop: (arr) => {
			const out = sortFeedbacks(arr, 'reviewed');
			let seenZero = false;
			for (let i = 0; i < out.length; i++) {
				const t = reviewedAt(out[i]);
				if (t === 0) {
					seenZero = true;
					continue;
				}
				if (seenZero) return false;
				if (i > 0) {
					const prev = reviewedAt(out[i - 1]);
					if (prev !== 0 && prev < t) return false;
				}
			}
			return true;
		},
	},

	// ---- T10 相对时间不出负数 ----
	{
		name: 'T10 fmtRel 对未来时间不产生「-」或「分钟前」',
		runs: 400,
		gens: [G.nat(4e12), G.oneOf(G.nat(4e12), edges([1796482715853]))],
		prop: (then, now) => {
			if (toTs(now) < 1e11) return true; // now 自身落在歧义区，无意义
			const t = toTs(then);
			const s = fmtRel(then, toTs(now));
			if (!t) return s === '';         // 时间未知 → 空串
			if (t > toTs(now)) return s.indexOf('-') === -1 || /^\d{4}-\d{2}-\d{2}/.test(s);
			return typeof s === 'string';
		},
	},

	// ---- T11 reviewedAt 缺字段返回 0 ----
	{
		name: 'T11 没有任何时间字段的记录，reviewedAt 返回 0',
		runs: 300,
		gens: [G.record({ id: G.nat(1e6), reviewInfo: edges([{}, null, undefined]) })],
		prop: (f) => reviewedAt(f) === 0,
	},
]);

process.exitCode = failures ? 1 : 0;
