// 反馈工单的时间工具（后台审核列表 + 属性测试共用）
//
// 为什么单独抽出来：feedback.json 是历史累积文件，时间字段的形态不统一 ——
//   早期记录是毫秒时间戳（数字或数字字符串），后期是 ISO 字符串（reviewInfo.reviewTime）。
// 排序、相对时间、清理阈值判定三处都要解析它，各自写一份必然漂移。
// 抽成一个模块后，`tests/feedbackTime.pbt.mjs` 才能对它做随机测试（属性而不是样例）。

/** 两位补零 */
export function pad2(n) {
	return n < 10 ? '0' + n : '' + n;
}

/**
 * 时间戳位数 → 毫秒数。返回 0 表示「这个数不可解释，当作未知」。
 *
 * 规则（纯位数判断，不猜）：
 *   < 10 位  → 0        早于 2001 年的秒级戳，或纯脏数据。2026 年的业务数据里
 *                       不可能出现，一律视为未知（排序沉底）
 *   = 10 位  → ×1000    秒级时间戳（2001-09 ~ 2286）
 *   ≥ 11 位  → 原样     毫秒级时间戳
 *
 * 不能写成 `n > 1e12`：1e11 ~ 1e12 这一段正好是 1973~2001 年的**毫秒**戳，
 * 会被误判成秒、放大 1000 倍（属性测试反例：471983701921，1984 年）。
 *
 * 这套规则必须与服务端 functions/api/_lib/timeParse.js 完全一致 ——
 * 否则「后台说 3 天前、清理逻辑认为超期 30 天」，两边各说各话。
 * tests/feedbackCleanup.pbt.mjs 的 I6 属性对两边做逐值 cross-check。
 */
function toMs(n) {
	const digits = String(Math.trunc(Math.abs(n))).length;
	if (digits < 10) return 0;
	return digits === 10 ? n * 1000 : n;
}

/**
 * 任意时间表示 → 毫秒时间戳；解析不出来返回 0。
 *
 * 返回 0 而不是 NaN 是有意的：调用方会拿它排序，NaN 参与比较会让 sort 的比较函数
 * 变成「不满足传递性」，同一个数组两次排序结果可能不同 —— 列表就会莫名乱序。
 * 0 是天然的下界，语义上等于「时间未知，排最后」。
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
		if (/^\d+$/.test(str)) {
			const n = Number(str);
			if (!Number.isFinite(n) || n <= 0) return 0;
			return toMs(n);
		}
		const t = Date.parse(str);
		return Number.isFinite(t) && t > 0 ? t : 0;
	}
	// Date 实例 / 其他带 valueOf 的对象
	if (v instanceof Date) {
		const t = v.getTime();
		return Number.isFinite(t) && t > 0 ? t : 0;
	}
	return 0;
}

/** 审核时间：reviewInfo.reviewTime → rejectTime → updateTime → 0 */
export function reviewedAt(f) {
	const ri = (f && f.reviewInfo) || {};
	const cands = [ri.reviewTime, f && f.rejectTime, ri.updateTime, f && f.reviewTime, f && f.updateTime];
	for (let i = 0; i < cands.length; i++) {
		const t = toTs(cands[i]);
		if (t) return t;
	}
	return 0;
}

/** 绝对时间「2026-12-09 11:32」；空值返回空串 */
export function fmtFull(v) {
	const t = toTs(v);
	if (!t) return '';
	const d = new Date(t);
	return (
		d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) +
		' ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes())
	);
}

/**
 * 相对时间：刚刚 / N 分钟前 / N 小时前 / N 天前 / 月-日 / 带年份。
 * @param {*} v 时间字段
 * @param {number} [now] 基准时刻（测试可注入，默认 Date.now()）
 */
export function fmtRel(v, now) {
	const t = toTs(v);
	if (!t) return '';
	const base = typeof now === 'number' && Number.isFinite(now) ? now : Date.now();
	const diff = base - t;
	// 未来时间（时钟回拨 / 客户端改时间）：不要显示「-3 分钟前」，直接给绝对时间
	if (diff < 0) return fmtFull(v);
	const min = Math.floor(diff / 60000);
	if (min < 1) return '刚刚';
	if (min < 60) return min + ' 分钟前';
	const hr = Math.floor(min / 60);
	if (hr < 24) return hr + ' 小时前';
	const day = Math.floor(hr / 24);
	if (day < 8) return day + ' 天前';
	const d = new Date(t);
	const nd = new Date(base);
	if (d.getFullYear() === nd.getFullYear()) {
		return pad2(d.getMonth() + 1) + '-' + pad2(d.getDate());
	}
	return fmtFull(v);
}

/** 按模式排序（newest / oldest / reviewed），返回新数组，不改入参 */
export function sortFeedbacks(list, mode) {
	const arr = Array.isArray(list) ? list.slice() : [];
	if (mode === 'oldest') {
		arr.sort((a, b) => toTs(a && a.createTime) - toTs(b && b.createTime));
	} else if (mode === 'reviewed') {
		arr.sort((a, b) => reviewedAt(b) - reviewedAt(a));
	} else {
		arr.sort((a, b) => toTs(b && b.createTime) - toTs(a && a.createTime));
	}
	return arr;
}
