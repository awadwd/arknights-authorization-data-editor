// 小程序端账号数据：「跟着微信账号走」的个人数据
//
// 与 /api/mp-profile（个性化设置）分开存，KV 仍是 AUTH_STORE：
//   mpdata:<openid> = {
//     gachaAk:[], gachaAe:[], gachaNext:[],        // 三套抽卡记录
//     fav:{ akBox, akChar, aeBox, aeChar },        // 收藏
//     pnlAk:{ total, daily, markers } | null,      // 通行证抽卡盈亏 + 盒标记
//     markersAe:{ startMarkers, endMarkers }|null, // 终末地盒标记
//     scanHistory:[],                              // 扫码历史
//     showcase:{ owned, wanted, trade, ach, at }|null, // 展柜 (卡券收藏/出物/想要/成就)
//     at
//   }
//
// 接口（全部需要 Authorization: Bearer <token>）：
//   GET  /api/mp-data                 → { ok, data, at }
//   POST /api/mp-data { 任意字段 }     → { ok, at }   局部更新（只覆盖传了的字段）
//
// 数据只对当前登录的微信可见；账号注销到期后随 mpdata:<openid> 一起清除。
// 注意：文件名不能是 test-*.js（.gitignore 会把它吃掉）。

import { readMpSession, sweepDeletions } from './_lib/mpAuth.js';

const DATA_PREFIX = 'mpdata:';
const RATE_PREFIX = 'mpdata_rl:';
const RATE_LIMIT = 600; // 每 IP 每天读写上限
const MAX_GACHA = 100; // ak / ae 抽卡记录上限
const MAX_GACHA_BYTES = 320 * 1024; // ak / ae 单个历史序列化后上限
const MAX_GACHA_NEXT = 300; // gacha_next 历史上限（页面本身保留 300 条）
const MAX_GACHA_NEXT_BYTES = 380 * 1024;
const MAX_FAV_EACH = 500; // 每类收藏上限
const MAX_FAV_ITEM_LEN = 120;
const MAX_SCAN = 60; // 扫码历史上限（页面显示 20 条，多留一些兼容旧数据）
const MAX_SCAN_BYTES = 32 * 1024;
const MAX_SHOWCASE_BYTES = 320 * 1024; // 展柜（持有/出物/想要/成就）整块上限
const MAX_BODY_BYTES = 900 * 1024; // 单次请求体上限

const CORS = {
	'Access-Control-Allow-Origin': '*',
	'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
	'Access-Control-Allow-Headers': 'content-type, authorization',
	'Access-Control-Max-Age': '86400',
	'Cache-Control': 'no-store'
};

function json(body, status = 200) {
	return new Response(JSON.stringify(body), {
		status,
		headers: { 'Content-Type': 'application/json; charset=utf-8', ...CORS }
	});
}

function emptyData() {
	return {
		gachaAk: [],
		gachaAe: [],
		gachaNext: [],
		fav: { akBox: [], akChar: [], aeBox: [], aeChar: [] },
		pnlAk: null,
		markersAe: null,
		scanHistory: [],
		showcase: null
	};
}

function strList(raw) {
	if (!Array.isArray(raw)) return [];
	const out = [];
	const seen = Object.create(null);
	for (let i = 0; i < raw.length && out.length < MAX_FAV_EACH; i++) {
		const s = String(raw[i] == null ? '' : raw[i]).trim();
		if (!s || s.length > MAX_FAV_ITEM_LEN || seen[s]) continue;
		seen[s] = 1;
		out.push(s);
	}
	return out;
}

function str(v, maxLen) {
	return String(v == null ? '' : v).slice(0, maxLen || 40);
}

function num(v) {
	if (typeof v !== 'number' || !isFinite(v)) return 0;
	return Math.round(v * 100) / 100;
}

function int(v) {
	const n = Number(v);
	return isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

function cleanMarkerMap(raw) {
	const out = {};
	if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
	const keys = Object.keys(raw);
	for (let i = 0; i < keys.length && i < 3000; i++) {
		const k = String(keys[i]).slice(0, 120);
		if (!k) continue;
		if (raw[keys[i]]) out[k] = true;
	}
	return out;
}

function cleanMarkers(raw) {
	const m = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
	return {
		startMarkers: cleanMarkerMap(m.startMarkers),
		endMarkers: cleanMarkerMap(m.endMarkers)
	};
}

/** 兜底清洗脏数据，保证返回结构稳定 */
function normalizeData(raw) {
	const base = emptyData();
	if (!raw || typeof raw !== 'object') return base;
	const fav = raw.fav && typeof raw.fav === 'object' ? raw.fav : {};
	return {
		gachaAk: Array.isArray(raw.gachaAk) ? raw.gachaAk.slice(0, MAX_GACHA) : [],
		gachaAe: Array.isArray(raw.gachaAe) ? raw.gachaAe.slice(0, MAX_GACHA) : [],
		gachaNext: Array.isArray(raw.gachaNext) ? raw.gachaNext.slice(0, MAX_GACHA_NEXT) : [],
		fav: {
			akBox: strList(fav.akBox),
			akChar: strList(fav.akChar),
			aeBox: strList(fav.aeBox),
			aeChar: strList(fav.aeChar)
		},
		pnlAk: raw.pnlAk && typeof raw.pnlAk === 'object' ? raw.pnlAk : null,
		markersAe: raw.markersAe && typeof raw.markersAe === 'object' ? raw.markersAe : null,
		scanHistory: Array.isArray(raw.scanHistory) ? raw.scanHistory.slice(0, MAX_SCAN) : [],
		showcase: raw.showcase && typeof raw.showcase === 'object' ? raw.showcase : null
	};
}

/** 校验并清洗抽卡历史：必须是对象数组、条数封顶、序列化不超限 */
function cleanGacha(raw, field, maxItems, maxBytes) {
	if (!Array.isArray(raw)) return { ok: false, error: field + ' 必须是数组' };
	const list = [];
	for (let i = 0; i < raw.length && list.length < maxItems; i++) {
		const it = raw[i];
		if (!it || typeof it !== 'object' || Array.isArray(it)) continue;
		let copy;
		try {
			copy = JSON.parse(JSON.stringify(it));
		} catch (e) {
			continue;
		}
		list.push(copy);
	}
	let size = 0;
	try {
		size = JSON.stringify(list).length;
	} catch (e) {
		return { ok: false, error: field + ' 内容无法保存' };
	}
	if (size > maxBytes) return { ok: false, error: field + ' 记录过大' };
	return { ok: true, value: list };
}

/** 抽卡盈亏 + 盒标记（通行证）：金额/抽数清洗 + 标记只保留 key */
function cleanPnl(raw, field) {
	if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
		return { ok: false, error: field + ' 格式不对' };
	}
	const t = raw.total && typeof raw.total === 'object' && !Array.isArray(raw.total) ? raw.total : {};
	const d = raw.daily && typeof raw.daily === 'object' && !Array.isArray(raw.daily) ? raw.daily : {};
	const value = {
		total: { cost: num(t.cost), gain: num(t.gain), count: int(t.count) },
		daily: {
			date: str(d.date, 10),
			balance: typeof d.balance === 'number' && isFinite(d.balance) ? num(d.balance) : 1000,
			today: num(d.today),
			drawCount: int(d.drawCount)
		},
		markers: cleanMarkers(raw.markers)
	};
	let size = 0;
	try {
		size = JSON.stringify(value).length;
	} catch (e) {
		return { ok: false, error: field + ' 内容无法保存' };
	}
	if (size > 64 * 1024) return { ok: false, error: field + ' 内容过大' };
	return { ok: true, value };
}

/** 扫码历史：只保留 barcode / boxId / time */
function cleanScan(raw) {
	if (!Array.isArray(raw)) return { ok: false, error: 'scanHistory 必须是数组' };
	const list = [];
	for (let i = 0; i < raw.length && list.length < MAX_SCAN; i++) {
		const it = raw[i];
		if (!it || typeof it !== 'object' || Array.isArray(it)) continue;
		const barcode = str(it.barcode, 40).trim();
		if (!barcode) continue;
		list.push({
			barcode: barcode,
			boxId: it.boxId == null || it.boxId === '' ? null : str(it.boxId, 60),
			time: int(it.time)
		});
	}
	if (JSON.stringify(list).length > MAX_SCAN_BYTES) return { ok: false, error: '扫码历史过大' };
	return { ok: true, value: list };
}

/** 展柜：持有/出物/想要/成就 + at（客户端按 at 判断哪边更新） */
function cleanShowcase(raw) {
	if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
		return { ok: false, error: 'showcase 格式不对' };
	}
	const asObj = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});
	const value = {
		owned: asObj(raw.owned),
		wanted: strList(raw.wanted),
		trade: asObj(raw.trade),
		ach: strList(raw.ach),
		at: int(raw.at)
	};
	let size = 0;
	try {
		size = JSON.stringify(value).length;
	} catch (e) {
		return { ok: false, error: 'showcase 内容无法保存' };
	}
	if (size > MAX_SHOWCASE_BYTES) return { ok: false, error: '展柜数据过大' };
	return { ok: true, value };
}

async function withinRateLimit(env, request) {
	const ip = request.headers.get('cf-connecting-ip') || request.headers.get('x-forwarded-for') || 'unknown';
	const key = RATE_PREFIX + ip + ':' + new Date().toISOString().slice(0, 10);
	try {
		const used = Number(await env.AUTH_STORE.get(key)) || 0;
		if (used >= RATE_LIMIT) return false;
		await env.AUTH_STORE.put(key, String(used + 1), { expirationTtl: 86400 });
		return true;
	} catch (e) {
		return true;
	}
}

async function readData(env, openid) {
	let raw = null;
	try {
		raw = await env.AUTH_STORE.get(DATA_PREFIX + openid);
	} catch (e) {
		return { data: emptyData(), at: 0 };
	}
	if (!raw) return { data: emptyData(), at: 0 };
	try {
		const rec = JSON.parse(raw);
		return { data: normalizeData(rec), at: Number(rec && rec.at) || 0 };
	} catch (e) {
		return { data: emptyData(), at: 0 };
	}
}

export async function onRequestOptions() {
	return new Response(null, { status: 204, headers: CORS });
}

export async function onRequestGet(context) {
	const { request, env } = context;
	if (!env.AUTH_STORE) return json({ ok: false, error: 'not_configured', msg: '服务未配置' }, 503);
	await sweepDeletions(env);

	const sess = await readMpSession(env, request);
	if (!sess) return json({ ok: false, error: 'unauthorized', msg: '登录已过期，请重新登录' }, 401);

	const rec = await readData(env, sess.openid);
	return json({ ok: true, uid: sess.uid, data: rec.data, at: rec.at });
}

export async function onRequestPost(context) {
	const { request, env } = context;
	if (!env.AUTH_STORE) return json({ ok: false, error: 'not_configured', msg: '服务未配置' }, 503);
	await sweepDeletions(env);

	const sess = await readMpSession(env, request);
	if (!sess) return json({ ok: false, error: 'unauthorized', msg: '登录已过期，请重新登录' }, 401);

	if (!(await withinRateLimit(env, request))) {
		return json({ ok: false, error: 'rate_limited', msg: '操作太频繁，稍后再试' }, 429);
	}

	let body = null;
	try {
		const text = await request.text();
		if (text.length > MAX_BODY_BYTES) return json({ ok: false, error: 'too_large', msg: '数据太大' }, 413);
		body = text ? JSON.parse(text) : {};
	} catch (e) {
		return json({ ok: false, error: 'bad_request', msg: '请求格式不对' }, 400);
	}
	if (!body || typeof body !== 'object' || Array.isArray(body)) {
		return json({ ok: false, error: 'bad_request', msg: '请求格式不对' }, 400);
	}

	const rec = await readData(env, sess.openid);
	const data = rec.data;
	let touched = false;

	if (body.gachaAk !== undefined) {
		const c = cleanGacha(body.gachaAk, 'gachaAk', MAX_GACHA, MAX_GACHA_BYTES);
		if (!c.ok) return json({ ok: false, error: 'bad_request', msg: c.error }, 400);
		data.gachaAk = c.value;
		touched = true;
	}
	if (body.gachaAe !== undefined) {
		const c = cleanGacha(body.gachaAe, 'gachaAe', MAX_GACHA, MAX_GACHA_BYTES);
		if (!c.ok) return json({ ok: false, error: 'bad_request', msg: c.error }, 400);
		data.gachaAe = c.value;
		touched = true;
	}
	if (body.gachaNext !== undefined) {
		const c = cleanGacha(body.gachaNext, 'gachaNext', MAX_GACHA_NEXT, MAX_GACHA_NEXT_BYTES);
		if (!c.ok) return json({ ok: false, error: 'bad_request', msg: c.error }, 400);
		data.gachaNext = c.value;
		touched = true;
	}
	if (body.fav !== undefined) {
		if (!body.fav || typeof body.fav !== 'object' || Array.isArray(body.fav)) {
			return json({ ok: false, error: 'bad_request', msg: 'fav 格式不对' }, 400);
		}
		const f = body.fav;
		const next = Object.assign({}, data.fav);
		if (f.akBox !== undefined) next.akBox = strList(f.akBox);
		if (f.akChar !== undefined) next.akChar = strList(f.akChar);
		if (f.aeBox !== undefined) next.aeBox = strList(f.aeBox);
		if (f.aeChar !== undefined) next.aeChar = strList(f.aeChar);
		data.fav = next;
		touched = true;
	}
	if (body.pnlAk !== undefined) {
		const c = cleanPnl(body.pnlAk, 'pnlAk');
		if (!c.ok) return json({ ok: false, error: 'bad_request', msg: c.error }, 400);
		data.pnlAk = c.value;
		touched = true;
	}
	if (body.markersAe !== undefined) {
		if (!body.markersAe || typeof body.markersAe !== 'object' || Array.isArray(body.markersAe)) {
			return json({ ok: false, error: 'bad_request', msg: 'markersAe 格式不对' }, 400);
		}
		data.markersAe = cleanMarkers(body.markersAe);
		touched = true;
	}
	if (body.scanHistory !== undefined) {
		const c = cleanScan(body.scanHistory);
		if (!c.ok) return json({ ok: false, error: 'bad_request', msg: c.error }, 400);
		data.scanHistory = c.value;
		touched = true;
	}
	if (body.showcase !== undefined) {
		const c = cleanShowcase(body.showcase);
		if (!c.ok) return json({ ok: false, error: 'bad_request', msg: c.error }, 400);
		data.showcase = c.value;
		touched = true;
	}
	if (!touched) return json({ ok: false, error: 'bad_request', msg: '没有可保存的内容' }, 400);

	const at = Date.now();
	try {
		await env.AUTH_STORE.put(DATA_PREFIX + sess.openid, JSON.stringify({
			gachaAk: data.gachaAk,
			gachaAe: data.gachaAe,
			gachaNext: data.gachaNext,
			fav: data.fav,
			pnlAk: data.pnlAk,
			markersAe: data.markersAe,
			scanHistory: data.scanHistory,
			showcase: data.showcase,
			at
		}));
	} catch (e) {
		return json({ ok: false, error: 'storage', msg: '保存失败，稍后再试' }, 500);
	}
	return json({ ok: true, at });
}
