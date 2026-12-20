// 属性测试：functions/api/_lib/feedbackTrack.js
// ---------------------------------------------------------------------------
// 覆盖「我的反馈工单」链路里最容易出错、又最要命的几条不变量：
//
//   T1  随机 token 恒为 64 位小写 hex，且两次生成不相同
//   T2  哈希是带域前缀的 SHA-256（与独立 oracle 比对），同一 token 结果稳定
//   T3  只有 id + 正确 token 才能校验通过；缺哈希的旧工单、畸形哈希、错 token 一律拒绝
//   T4  PR 链接只认数据仓库 awadwd/arknights-authorization-data，其它仓库/仿冒域名不解析
//   T5  状态派生分类完整且与文案表一一对应；已拒绝永远优先且不受 PR 状态影响
//   T6  对提交者的视图是白名单：不泄露 ownerTokenHash / contact / client / reviewInfo 等字段
//
// 跑法：node tests/feedbackTrack.pbt.mjs
// ---------------------------------------------------------------------------

import { createHash } from 'node:crypto';
import {
	TICKET_STATUS_TEXT,
	generateTrackToken,
	hashTrackToken,
	isValidTrackToken,
	verifyTrackToken,
	parseDataPrUrl,
	classifyTicket,
	buildTicketView,
} from '../functions/api/_lib/feedbackTrack.js';
import { suite, G, makeRng, show } from './pbt-runner.mjs';

/** 固定边界池（随机采样几乎碰不到的临界值） */
function edges(arr) {
	const g = (rng) => arr[Math.floor(rng() * arr.length) % arr.length];
	g.shrinks = () => [arr[0]];
	return g;
}

const STATUS_POOL = ['pending', 'approved', 'rejected', ' PENDING ', 'Approved', '', null, undefined, 'unknown'];
const statusGen = G.oneOf(edges(STATUS_POOL), G.str(10));

const reviewGen = G.oneOf(
	edges([null, undefined, {}, { reason: '' }, { reason: '图不对' }, { prUrl: 'x' }]),
	G.record({
		reviewer: G.str(10),
		reviewTime: G.str(24),
		reason: G.str(40),
		prUrl: G.str(60),
	})
);

const ticketGen = G.record({
	id: edges([1730000000000, 1, 0, '1730000000000', '', null, undefined]),
	boxId: G.str(16),
	type: G.str(12),
	status: statusGen,
	createTime: G.str(24),
	description: G.str(40),
	contact: G.str(16),
	client: edges([{ ipHash: 'a1b2c3d4e5f6', ua: 'Mozilla/5.0 test' }, null]),
	ownerTokenHash: G.str(70),
	reviewInfo: reviewGen,
});

const prGen = G.oneOf(
	edges([null, undefined, {}, { merged: false }, { error: true }, { merged: true, inMain: true, baseRef: 'main' }]),
	G.record({
		merged: G.oneOf(G.bool(), edges([undefined])),
		baseRef: G.oneOf(edges(['dev', 'main', 'feature', '']), G.str(8)),
		inMain: G.oneOf(G.bool(), edges([undefined])),
		inDev: G.oneOf(G.bool(), edges([undefined])),
		error: G.oneOf(G.bool(), edges([undefined])),
	}),
);

const ALLOWED_VIEW_KEYS = [
	'id', 'boxId', 'type', 'createTime', 'description',
	'status', 'statusText', 'reviewTime', 'reason',
];
const FORBIDDEN_VIEW_KEYS = [
	'ownerTokenHash', 'token', 'trackToken', 'contact', 'client',
	'reviewInfo', 'reviewer', 'prUrl', 'ipHash', 'userName', 'username',
];

// ---------------------------------------------------------------------------
// 同步属性：状态派生 / PR 链接解析 / 视图白名单
// ---------------------------------------------------------------------------
const syncFailures = suite('feedbackTrack 属性测试（同步部分）', [
	{
		name: 'T4 数据仓库 PR 链接：标准写法（含 www / 尾斜杠 / query / 大小写域名）都能解析出同一 PR 号',
		runs: 500,
		gens: [G.int(1, 999999), G.oneOf(edges(['', '/', '?x=1', '#files', '/files?a=1#b'])), G.oneOf(edges(['', 'www.'])), G.oneOf(edges(['http://', 'https://']))],
		prop: (num, tail, www, scheme) => {
			if (num < 1 || num > 9999999999) return true;
			const url = `${scheme}${www}github.com/awadwd/arknights-authorization-data/pull/${num}${tail}`;
			const r = parseDataPrUrl(url);
			return r !== null && r.number === num && r.owner === 'awadwd' && r.repo === 'arknights-authorization-data';
		},
	},
	{
		name: 'T4b 数据仓库 PR 链接：其它仓库 / 伪造域名 / 非数字 PR 号一律返回 null',
		runs: 800,
		gens: [G.oneOf(edges([
			'',
			'https://github.com/awadwd/arknights-authorization-data/pull/abc',
			'https://github.com/awadwd/arknights-authorization-data/pull/',
			'https://github.com/awadwd/arknights-authorization-data/pull/12abc',
			'https://github.com/awadwd/arknights-authorization-data/issues/1',
			'https://github.com/awadwd/arknights-authorization-data/pull',
			'https://github.com/evil/arknights-authorization-data/pull/1',
			'https://github.com/awadwd/arknights-authorization-data-evil/pull/1',
			'https://github.com/awadwd/arknights-authorization-data/pullx/1',
			'https://github.com.evil.com/awadwd/arknights-authorization-data/pull/1',
			'https://evil.com/https://github.com/awadwd/arknights-authorization-data/pull/1',
			'https://github.com@evil.com/awadwd/arknights-authorization-data/pull/1',
			'http://github.com/awadwd/arknights-authorization-data/pull/12345678901',
			'git@github.com:awadwd/arknights-authorization-data/pull/1',
			'javascript:alert(1)//github.com/awadwd/arknights-authorization-data/pull/1',
			null, undefined, 12345, {}, ['not-a-url'],
		]))],
		prop: (url) => parseDataPrUrl(url) === null,
	},
	{
		name: 'T5a classifyTicket 永远返回文案表里的状态且文案一一对应',
		runs: 800,
		gens: [ticketGen, prGen],
		prop: (t, pr) => {
			const r = classifyTicket(t, pr);
			if (!r || typeof r !== 'object') return false;
			if (!Object.prototype.hasOwnProperty.call(TICKET_STATUS_TEXT, r.status)) return false;
			return r.statusText === TICKET_STATUS_TEXT[r.status];
		},
	},
	{
		name: 'T5b 已拒绝永远优先：不管 PR 进度如何都返回 rejected',
		runs: 600,
		gens: [ticketGen, prGen],
		prop: (t, pr) => {
			const rejected = Object.assign({}, t, { status: 'rejected' });
			return classifyTicket(rejected, pr).status === 'rejected';
		},
	},
	{
		name: 'T5c 未审核 / 未知状态（非 approved、非 rejected）一律归为审核中',
		runs: 600,
		gens: [ticketGen, prGen],
		prop: (t, pr) => {
			const raw = String((t && t.status) != null ? t.status : '').trim().toLowerCase();
			if (raw === 'approved' || raw === 'rejected') return true;
			return classifyTicket(t, pr).status === 'pending';
		},
	},
	{
		name: 'T5d 已通过的 PR 进度映射：未合并→approved_pending，合并进 dev→merged_dev，合并进 main→merged_stable，查询失败→approved_unknown',
		runs: 600,
		gens: [ticketGen],
		prop: (t) => {
			const tk = Object.assign({}, t, { status: 'approved' });
			if (classifyTicket(tk, null).status !== 'approved_pending') return false;
			if (classifyTicket(tk, { error: true }).status !== 'approved_unknown') return false;
			if (classifyTicket(tk, { merged: false, baseRef: 'dev' }).status !== 'approved_pending') return false;
			if (classifyTicket(tk, { merged: true, baseRef: 'dev', inDev: true, inMain: false }).status !== 'merged_dev') return false;
			if (classifyTicket(tk, { merged: true, baseRef: 'main', inMain: true, inDev: true }).status !== 'merged_stable') return false;
			if (classifyTicket(tk, { merged: true, baseRef: 'dev', inDev: true, inMain: true }).status !== 'merged_stable') return false;
			return true;
		},
	},
	{
		name: 'T6a buildTicketView 只输出白名单字段，绝不带出凭据哈希 / 联系方式 / 来源 / reviewInfo',
		runs: 800,
		gens: [ticketGen, prGen],
		prop: (t, pr) => {
			// 放进不会与其他字段撞值的唯一标记，确认视图不会把内部数据夹带出来
			const HASH_MARK = '5f3c9a1e7b2d4f6089abcdef0123456789abcdef0123456789abcdef01234567';
			const CONTACT_MARK = 'secret-contact-marker-xyz@example.com';
			const t2 = Object.assign({}, t, {
				ownerTokenHash: HASH_MARK,
				contact: CONTACT_MARK,
				description: '正常描述',
				reviewInfo: { reviewer: 'reviewer-marker', reason: 'reject-reason-marker', prUrl: 'pr-url-marker' },
			});
			const view = buildTicketView(t2, pr);
			const keys = Object.keys(view);
			for (const k of keys) if (!ALLOWED_VIEW_KEYS.includes(k)) return false;
			for (const k of FORBIDDEN_VIEW_KEYS) if (k in view) return false;
			const json = JSON.stringify(view);
			for (const marker of [HASH_MARK, CONTACT_MARK, 'reviewer-marker', 'pr-url-marker']) {
				if (json.includes(marker)) return false;
			}
			// 拒绝原因只在 rejected 时允许出现
			if (view.status !== 'rejected' && json.includes('reject-reason-marker')) return false;
			return true;
		},
	},
	{
		name: 'T6b buildTicketView 只在已拒绝时带原因，且描述 / 原因长度受限',
		runs: 600,
		gens: [ticketGen, prGen],
		prop: (t, pr) => {
			const view = buildTicketView(t, pr);
			if (view.status === 'rejected') {
				if (view.reason.length > 300) return false;
			} else if (view.reason !== '') return false;
			return typeof view.description === 'string' && view.description.length <= 160;
		},
	},
	{
		name: 'T6c buildTicketView 的状态与 classifyTicket 完全一致',
		runs: 500,
		gens: [ticketGen, prGen],
		prop: (t, pr) => {
			const a = classifyTicket(t, pr);
			const v = buildTicketView(t, pr);
			return v.status === a.status && v.statusText === a.statusText;
		},
	},
]);

// ---------------------------------------------------------------------------
// 异步属性（crypto.subtle）：手写异步采样循环，同步 runner 不 await Promise
// ---------------------------------------------------------------------------
function sha256Hex(text) {
	return createHash('sha256').update(text, 'utf8').digest('hex');
}

function flipHex(s, pos) {
	const arr = s.split('');
	arr[pos] = arr[pos] === '0' ? '1' : '0';
	return arr.join('');
}

async function runAsync(name, gens, prop, runs) {
	const seed = Math.floor(Math.random() * 1e9) + 1;
	const rng = makeRng(seed);
	for (let i = 0; i < runs; i++) {
		const args = gens.map((g) => g(rng));
		let ok = false;
		try {
			ok = (await prop(...args)) !== false;
		} catch (e) {
			console.log('  ✗ ' + name + '  (' + (i + 1) + ' 例, seed=' + seed + ')');
			console.log('    异常: ' + (e && e.message || e));
			console.log('    入参: ' + args.map((x, k) => '#arg' + k + '=' + show(x)).join(' '));
			return 1;
		}
		if (!ok) {
			console.log('  ✗ ' + name + '  (' + (i + 1) + ' 例, seed=' + seed + ')');
			console.log('    反例: ' + args.map((x, k) => '#arg' + k + '=' + show(x)).join(' '));
			return 1;
		}
	}
	console.log('  ✓ ' + name + '  (' + runs + ' 例, seed=' + seed + ')');
	return 0;
}

console.log('\n▌feedbackTrack 属性测试（异步部分）');
let asyncFailures = 0;

// T1 token 形态与随机性
asyncFailures += await runAsync(
	'T1 随机 token 恒为 64 位小写 hex，且连续两次生成不相同',
	[],
	async () => {
		const a = generateTrackToken();
		const b = generateTrackToken();
		return /^[a-f0-9]{64}$/.test(a) && /^[a-f0-9]{64}$/.test(b) && a !== b && isValidTrackToken(a);
	},
	120
);

// T2 哈希 = 带域前缀的 SHA-256
asyncFailures += await runAsync(
	'T2 hashTrackToken 与独立 SHA-256 oracle 一致（带 ak-passport-feedback-track-v1 前缀）',
	[G.oneOf(edges(['', 'abc', '测试', 'x'.repeat(200)]), G.str(64))],
	async (token) => {
		const got = await hashTrackToken(token);
		return got === sha256Hex('ak-passport-feedback-track-v1|' + String(token)) && /^[a-f0-9]{64}$/.test(got);
	},
	200
);

// T3 校验只在 id + 正确 token 时通过
asyncFailures += await runAsync(
	'T3 正确 token 通过；改一位 / 空串 / 缺哈希 / 畸形哈希一律拒绝',
	[],
	async () => {
		const token = generateTrackToken();
		const hash = await hashTrackToken(token);
		const ticket = { id: 1730000000000, status: 'pending', ownerTokenHash: hash };

		if (!(await verifyTrackToken(ticket, token))) return false;
		// 翻转哈希或 token 的任意一位都应失败
		const pos = Math.floor(Math.random() * 64);
		if (await verifyTrackToken(ticket, flipHex(token, pos))) return false;
		const badStored = Object.assign({}, ticket, { ownerTokenHash: flipHex(hash, pos) });
		if (await verifyTrackToken(badStored, token)) return false;

		// 旧工单（无哈希）/ 空哈希 / 非 hex 哈希 / 空 token / 非字符串 token
		for (const t of [
			{ id: 1, status: 'pending' },
			{ id: 1, status: 'pending', ownerTokenHash: '' },
			{ id: 1, status: 'pending', ownerTokenHash: 'not-a-hash' },
			{ id: 1, status: 'pending', ownerTokenHash: null },
			null,
		]) {
			if (await verifyTrackToken(t, token)) return false;
		}
		for (const bad of ['', null, undefined, '1234', token.toUpperCase(), ' ' + token, token + ' ']) {
			if (await verifyTrackToken(ticket, bad)) return false;
		}
		// 库中哈希大小写不同（迁移 / 二次写入）仍应识别为同一 token
		const upper = Object.assign({}, ticket, { ownerTokenHash: hash.toUpperCase() });
		if (!(await verifyTrackToken(upper, token))) return false;
		return true;
	},
	150
);

// T3b 两个不同 token 不能互开
asyncFailures += await runAsync(
	'T3b 任意两个不同 token 的哈希互不可通过对方工单',
	[],
	async () => {
		const a = generateTrackToken();
		const b = generateTrackToken();
		const ticketA = { ownerTokenHash: await hashTrackToken(a) };
		return (await verifyTrackToken(ticketA, a)) && !(await verifyTrackToken(ticketA, b));
	},
	100
);

const total = syncFailures + asyncFailures;
if (total > 0) {
	console.log('\n✗ feedbackTrack 属性测试失败：' + total + ' 条');
	process.exit(1);
}
console.log('\n✓ feedbackTrack 属性测试全部通过');
