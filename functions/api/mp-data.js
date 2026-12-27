// 小程序端账号数据：抽卡记录 / 收藏 等「跟着微信账号走」的个人数据
//
// 与 /api/mp-profile（个性化设置）分开存，KV 仍是 AUTH_STORE：
//   mpdata:<openid> = { gachaAk:[], gachaAe:[], fav:{ akBox, akChar, aeBox, aeChar }, at }
//
// 接口（全部需要 Authorization: Bearer <token>）：
//   GET  /api/mp-data                 → { ok, data, at }
//   POST /api/mp-data { 任意字段 }     → { ok, at }   局部更新（只覆盖传了的字段）
//        gachaAk / gachaAe  抽卡历史数组，最多 100 条
//        fav                收藏 { akBox:[], akChar:[], aeBox:[], aeChar:[] }
//
// 数据只对当前登录的微信可见；账号注销到期后随 mpdata:<openid> 一起清除。
// 注意：文件名不能是 test-*.js（.gitignore 会把它吃掉）。

import { readMpSession, sweepDeletions } from './_lib/mpAuth.js';

const DATA_PREFIX = 'mpdata:';
const RATE_PREFIX = 'mpdata_rl:';
const RATE_LIMIT = 600; // 每 IP 每天读写上限
const MAX_GACHA = 100; // 每个游戏最多保留 100 条抽卡记录
const MAX_GACHA_BYTES = 320 * 1024; // 单个游戏历史序列化后上限
const MAX_FAV_EACH = 500; // 每类收藏上限
const MAX_FAV_ITEM_LEN = 120;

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
		fav: { akBox: [], akChar: [], aeBox: [], aeChar: [] }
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

/** 兜底清洗脏数据，保证返回结构稳定 */
function normalizeData(raw) {
	const base = emptyData();
	if (!raw || typeof raw !== 'object') return base;
	const fav = raw.fav && typeof raw.fav === 'object' ? raw.fav : {};
	return {
		gachaAk: Array.isArray(raw.gachaAk) ? raw.gachaAk.slice(0, MAX_GACHA) : [],
		gachaAe: Array.isArray(raw.gachaAe) ? raw.gachaAe.slice(0, MAX_GACHA) : [],
		fav: {
			akBox: strList(fav.akBox),
			akChar: strList(fav.akChar),
			aeBox: strList(fav.aeBox),
			aeChar: strList(fav.aeChar)
		}
	};
}

/** 校验并清洗抽卡历史：必须是对象数组、条数封顶、序列化不超限 */
function cleanGacha(raw, field) {
	if (!Array.isArray(raw)) return { ok: false, error: field + ' 必须是数组' };
	const list = [];
	for (let i = 0; i < raw.length && list.length < MAX_GACHA; i++) {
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
	if (size > MAX_GACHA_BYTES) return { ok: false, error: field + ' 记录过大' };
	return { ok: true, value: list };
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
		if (text.length > 420 * 1024) return json({ ok: false, error: 'too_large', msg: '数据太大' }, 413);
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
		const c = cleanGacha(body.gachaAk, 'gachaAk');
		if (!c.ok) return json({ ok: false, error: 'bad_request', msg: c.error }, 400);
		data.gachaAk = c.value;
		touched = true;
	}
	if (body.gachaAe !== undefined) {
		const c = cleanGacha(body.gachaAe, 'gachaAe');
		if (!c.ok) return json({ ok: false, error: 'bad_request', msg: c.error }, 400);
		data.gachaAe = c.value;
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
	if (!touched) return json({ ok: false, error: 'bad_request', msg: '没有可保存的内容' }, 400);

	const at = Date.now();
	try {
		await env.AUTH_STORE.put(DATA_PREFIX + sess.openid, JSON.stringify({
			gachaAk: data.gachaAk,
			gachaAe: data.gachaAe,
			fav: data.fav,
			at
		}));
	} catch (e) {
		return json({ ok: false, error: 'storage', msg: '保存失败，稍后再试' }, 500);
	}
	return json({ ok: true, at });
}
