// 时间字段解析（服务端专用）
//
// 为什么单独一份，不和 src/utils/feedbackTime.js 共享
// ------------------------------------------------------------------
// Cloudflare Pages 只打包 functions/ 目录，import 到 functions 之外的文件在
// 部署时会断链。所以这里必须有一份独立实现。
//
// 代价是「双实现」：一旦两边口径漂移，就会出现「后台显示 3 天前、清理逻辑认为
// 超期 30 天」这种撕裂。所以 tests/feedbackCleanup.pbt.mjs 里有一条 cross-check
// 属性，对同一批随机输入断言两边输出完全一致 —— 谁改了一侧忘了另一侧，测试立刻红。
//
// 为什么要自己解析，不用 Date.parse
// ------------------------------------------------------------------
// V8 的 Date.parse 对「纯数字字符串」的行为是**实现相关的**，实测：
//     Date.parse("1796306198436")  ->  NaN        （毫秒时间戳字符串，直接失败）
//     Date.parse("1796306198")     ->  NaN        （秒级时间戳字符串，直接失败）
//     Date.parse("0")              ->  946656000000  （!! 2000-01-01）
// 第三条是事故级的：一条 createTime 为 "0"（表示「时间未知」）的已拒绝工单，
// 会被解释成 2000 年 1 月 1 日 —— 即「超期 25 年」—— 从而绕过
// 「取不到时间就不删」这条保护，被清理逻辑删掉。
//
// 位数判断则没有这个缝：10 位以内只可能是秒（9999999999 = 2286 年），
// 11 位起只可能是毫秒。真实数据里不存在 1970 年代的毫秒时间戳。

/**
 * 时间戳位数 → 毫秒数。返回 0 表示「这个数不可解释，当作未知」。
 *
 * 规则（纯位数判断，不猜）：
 *   < 10 位  → 0        早于 2001 年的秒级戳，或纯脏数据。2026 年的业务数据里
 *                       不可能出现，一律视为未知，交给调用方按「宁可留着」处理
 *   = 10 位  → ×1000    秒级时间戳（2001-09 ~ 2286）
 *   ≥ 11 位  → 原样     毫秒级时间戳
 *
 * 不能用 `n > 1e12` 当分界：1e11 ~ 1e12 这一段正好是 1973~2001 年的**毫秒**戳，
 * 会被误判成秒、放大 1000 倍（属性测试反例：471983701921，1984 年）。
 */
function toMs(n) {
	const digits = String(Math.trunc(Math.abs(n))).length;
	if (digits < 10) return 0;
	return digits === 10 ? n * 1000 : n;
}

/**
 * 任意时间表示 → 毫秒时间戳；解析不出来返回 0。
 *
 * 返回 0 而不是 NaN 是硬要求：调用方会拿它做 `at > 0 && at < cutoff` 判定，
 * NaN 参与任何比较都是 false —— 看似「安全」，但一旦有人把判定改成
 * `!(at >= cutoff)` 形式，NaN 就会翻转成「该删」。0 是显式的「未知」哨兵，
 * 语义清楚，不会因为比较方向变了而翻转。
 */
export function toTs(v) {
	if (v === null || v === undefined || v === '') return 0;
	if (typeof v === 'number') {
		if (!Number.isFinite(v) || v <= 0) return 0;
		return toMs(v);
	}
	if (typeof v === 'string') {
		const str = v.trim();
		if (!str) return 0;
		// 纯数字串：按位数判秒/毫秒，绝不交给 Date.parse
		if (/^\d+$/.test(str)) {
			const n = Number(str);
			if (!Number.isFinite(n) || n <= 0) return 0;
			return toMs(n);
		}
		const t = Date.parse(str);
		return Number.isFinite(t) && t > 0 ? t : 0;
	}
	if (v instanceof Date) {
		const t = v.getTime();
		return Number.isFinite(t) && t > 0 ? t : 0;
	}
	return 0;
}
