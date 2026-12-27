// 小程序端「微信登录 · 账号与个性化设置云同步」
// ---------------------------------------------------------------------------
// 只给小程序端用：wx.login 拿 code → 服务端调 jscode2session 换 openid →
// 发一个随机 token。登录后只能读写「自己 openid 名下」的一份个性化设置，
// 服务端不生成任何可转赠 / 可分享的码，所以不存在 UGC 分享链路。
//
// 接口（全部在 /api/mp-profile）：
//   POST   { action:'login', code }              → { ok, token, uid, days, deleteAt }
//   POST   { action:'logout' }  (Bearer token)   → { ok }
//   POST   { action:'deleteAccount' } (Bearer)   → { ok, deleteAt }   申请注销（3 天后自动完成）
//   POST   { action:'cancelDelete' }  (Bearer)   → { ok }             撤销注销
//   GET                          (Bearer token)   → { ok, uid, has, p, at, deleteAt }
//   POST   { p }                 (Bearer token)   → { ok, at }        上传个性化设置
//   DELETE                       (Bearer token)   → { ok }            删云端存档，登录态保留
//
// 环境变量 / Secret（Cloudflare Pages → Settings → Environment variables）：
//   MP_APP_ID      小程序 AppID，可不配，默认 wxf44733fe3bc08ad9
//   MP_APP_SECRET  小程序 AppSecret（必须，配成 Secret，切勿写进仓库）
//
// KV（复用 AUTH_STORE，详见 _lib/mpAuth.js）：
//   mpsess:<token>       { openid, at }   TTL 60 天
//   mpsesslist:<openid>  [token...]       会话索引，注销时一次清空
//   mpuser:<openid>      { p, at }        个性化设置
//   mpdata:<openid>      { ... }          抽卡记录 / 收藏（/api/mp-data 写入）
//   mpdel:<openid>       { at, due }      待注销标记（提交后 3 天内可撤销）
//
// 注意：文件名不能是 test-*.js（.gitignore 会把它吃掉）。

import {
	SESSION_DAYS,
	randomToken,
	uidOf,
	readMpSession,
	addMpSession,
	removeMpSession,
	getPendingDelete,
	requestDeleteAccount,
	cancelDeleteAccount,
	sweepDeletions
} from './_lib/mpAuth.js';

const DEFAULT_APP_ID = 'wxf44733fe3bc08ad9';
const USER_PREFIX = 'mpuser:';
const RATE_PREFIX = 'mpprof_rl:';
const MAX_LEN = 4096;
const LOGIN_RATE_LIMIT = 30; // 每 IP 每天登录次数
const SAVE_RATE_LIMIT = 80; // 每 IP 每天保存次数

const CORS = {
	'Access-Control-Allow-Origin': '*',
	'Access-Control-Allow-Methods': 'GET,POST,DELETE,OPTIONS',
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

async function withinRateLimit(env, bucket, request, limit) {
	const ip = request.headers.get('cf-connecting-ip') || request.headers.get('x-forwarded-for') || 'unknown';
	const key = RATE_PREFIX + bucket + ':' + ip + ':' + new Date().toISOString().slice(0, 10);
	try {
		const used = Number(await env.AUTH_STORE.get(key)) || 0;
		if (used >= limit) return false;
		await env.AUTH_STORE.put(key, String(used + 1), { expirationTtl: 86400 });
		return true;
	} catch (e) {
		// KV 统计失败不阻断主流程
		return true;
	}
}

/** 校验客户端交上来的设置串：只认本工具的 AKP1 口令格式，服务端不解析内容 */
function validPrefToken(raw) {
	const p = typeof raw === 'string' ? raw.trim() : '';
	if (!p) return '';
	if (p.length > MAX_LEN) return '';
	if (p.indexOf('AKP1') !== 0) return '';
	return p;
}

async function handleLogin(env, request, body) {
	const secret = String(env.MP_APP_SECRET || '').trim();
	if (!secret) {
		return json({ ok: false, error: 'not_configured', msg: '微信登录服务未配置，请稍后再试' }, 503);
	}
	const code = typeof body.code === 'string' ? body.code.trim() : '';
	if (!code) return json({ ok: false, error: 'bad_request', msg: '缺少登录凭证' }, 400);

	if (!(await withinRateLimit(env, 'login', request, LOGIN_RATE_LIMIT))) {
		return json({ ok: false, error: 'rate_limited', msg: '登录太频繁，稍后再试' }, 429);
	}

	const appId = String(env.MP_APP_ID || DEFAULT_APP_ID).trim();
	let data = null;
	try {
		const url =
			'https://api.weixin.qq.com/sns/jscode2session?appid=' + encodeURIComponent(appId) +
			'&secret=' + encodeURIComponent(secret) +
			'&js_code=' + encodeURIComponent(code) +
			'&grant_type=authorization_code';
		const r = await fetch(url, { method: 'GET' });
		const text = await r.text();
		data = JSON.parse(text);
	} catch (e) {
		return json({ ok: false, error: 'upstream', msg: '微信登录服务暂时不可用' }, 502);
	}
	if (!data || !data.openid) {
		const ec = Number(data && data.errcode) || 0;
		let msg = '微信登录校验失败，请重试';
		if (ec === 40029 || ec === 40163 || ec === 40226) msg = '登录凭证已失效，请重试';
		else if (ec === 40013 || ec === 40125) msg = '小程序登录配置有误，请联系开发者';
		return json({ ok: false, error: 'wechat_auth_failed', errcode: ec, msg }, 401);
	}

	const openid = String(data.openid);
	const token = randomToken();
	await addMpSession(env, openid, token);
	const pending = await getPendingDelete(env, openid);
	return json({
		ok: true,
		token,
		uid: await uidOf(openid),
		days: SESSION_DAYS,
		deleteAt: pending ? pending.due : 0
	});
}

export async function onRequestOptions() {
	return new Response(null, { status: 204, headers: CORS });
}

export async function onRequestPost(context) {
	const { request, env } = context;
	if (!env.AUTH_STORE) return json({ ok: false, error: 'not_configured', msg: '服务未配置' }, 503);
	await sweepDeletions(env);

	let body = {};
	try {
		const text = await request.text();
		body = text ? JSON.parse(text) : {};
	} catch (e) {
		return json({ ok: false, error: 'bad_request', msg: '请求格式不对' }, 400);
	}
	const action = String(body.action || '').trim();

	if (action === 'login') {
		return handleLogin(env, request, body);
	}

	const sess = await readMpSession(env, request);
	if (!sess) {
		return json({ ok: false, error: 'unauthorized', msg: '登录已过期，请重新登录' }, 401);
	}

	if (action === 'logout') {
		await removeMpSession(env, sess.openid, sess.token);
		return json({ ok: true });
	}

	if (action === 'deleteAccount') {
		const pending = await getPendingDelete(env, sess.openid);
		if (pending) return json({ ok: true, deleteAt: pending.due, already: true });
		const rec = await requestDeleteAccount(env, sess.openid);
		return json({ ok: true, deleteAt: rec.due, graceDays: 3 });
	}

	if (action === 'cancelDelete') {
		await cancelDeleteAccount(env, sess.openid);
		return json({ ok: true });
	}

	const p = validPrefToken(body.p);
	if (!p) {
		const raw = typeof body.p === 'string' ? body.p.trim() : '';
		if (raw.length > MAX_LEN) return json({ ok: false, error: 'too_large', msg: '设置太大，暂不支持云端保存' }, 413);
		return json({ ok: false, error: 'bad_request', msg: '没有可保存的设置' }, 400);
	}
	if (!(await withinRateLimit(env, 'save', request, SAVE_RATE_LIMIT))) {
		return json({ ok: false, error: 'rate_limited', msg: '保存太频繁，稍后再试' }, 429);
	}
	const at = Date.now();
	try {
		await env.AUTH_STORE.put(USER_PREFIX + sess.openid, JSON.stringify({ p, at }));
	} catch (e) {
		return json({ ok: false, error: 'storage', msg: '保存失败，稍后再试' }, 500);
	}
	return json({ ok: true, at });
}

export async function onRequestGet(context) {
	const { request, env } = context;
	if (!env.AUTH_STORE) return json({ ok: false, error: 'not_configured', msg: '服务未配置' }, 503);
	await sweepDeletions(env);

	const sess = await readMpSession(env, request);
	if (!sess) {
		return json({ ok: false, error: 'unauthorized', msg: '登录已过期，请重新登录' }, 401);
	}

	let rec = null;
	try {
		const raw = await env.AUTH_STORE.get(USER_PREFIX + sess.openid);
		if (raw) rec = JSON.parse(raw);
	} catch (e) {
		rec = null;
	}
	const pending = await getPendingDelete(env, sess.openid);
	const has = !!(rec && typeof rec.p === 'string' && rec.p);
	return json({
		ok: true,
		uid: sess.uid,
		has,
		p: has ? rec.p : '',
		at: has ? Number(rec.at) || 0 : 0,
		deleteAt: pending ? pending.due : 0
	});
}

export async function onRequestDelete(context) {
	const { request, env } = context;
	if (!env.AUTH_STORE) return json({ ok: false, error: 'not_configured', msg: '服务未配置' }, 503);

	const sess = await readMpSession(env, request);
	if (!sess) {
		return json({ ok: false, error: 'unauthorized', msg: '登录已过期，请重新登录' }, 401);
	}
	try {
		await env.AUTH_STORE.delete(USER_PREFIX + sess.openid);
	} catch (e) {
		return json({ ok: false, error: 'storage', msg: '删除失败，稍后再试' }, 500);
	}
	return json({ ok: true });
}
