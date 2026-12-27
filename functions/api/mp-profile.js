// 小程序端「微信登录 · 个性化设置云同步」
// ---------------------------------------------------------------------------
// 只给小程序端用：wx.login 拿 code → 服务端调 jscode2session 换 openid →
// 发一个随机 token。登录后只能读写「自己 openid 名下」的一份个性化设置，
// 服务端不生成任何可转赠 / 可分享的码，所以不存在 UGC 分享链路。
//
// 接口（全部在 /api/mp-profile）：
//   POST   { action:'login', code }              → { ok, token, uid, days }
//   POST   { action:'logout' }  (Bearer token)   → { ok }
//   GET                          (Bearer token)   → { ok, uid, has, p, at }
//   POST   { p }                 (Bearer token)   → { ok, at }
//   DELETE                       (Bearer token)   → { ok }   删云端存档，登录态保留
//
// 环境变量 / Secret（Cloudflare Pages → Settings → Environment variables）：
//   MP_APP_ID      小程序 AppID，可不配，默认 wxf44733fe3bc08ad9
//   MP_APP_SECRET  小程序 AppSecret（必须，配成 Secret，切勿写进仓库）
//
// KV（复用 AUTH_STORE）：
//   mpsess:<token>   { openid, at }   TTL 60 天
//   mpuser:<openid>  { p, at }        不过期，用户主动删除才清掉
//
// 注意：文件名不能是 test-*.js（.gitignore 会把它吃掉）。

const DEFAULT_APP_ID = 'wxf44733fe3bc08ad9';
const SESS_PREFIX = 'mpsess:';
const USER_PREFIX = 'mpuser:';
const RATE_PREFIX = 'mpprof_rl:';
const SESSION_DAYS = 60;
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

function randomToken() {
	const bytes = new Uint8Array(32);
	crypto.getRandomValues(bytes);
	let out = '';
	for (let i = 0; i < bytes.length; i++) out += bytes[i].toString(16).padStart(2, '0');
	return out;
}

async function sha256Hex(text) {
	const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(String(text)));
	const bytes = new Uint8Array(buf);
	let out = '';
	for (let i = 0; i < bytes.length; i++) out += bytes[i].toString(16).padStart(2, '0');
	return out;
}

async function uidOf(openid) {
	const hex = await sha256Hex('ak-mp-user:' + openid);
	return hex.slice(0, 8).toUpperCase();
}

function bearerToken(request) {
	const h = String(request.headers.get('Authorization') || '');
	const m = /^Bearer\s+([0-9a-f]{64})$/i.exec(h.trim());
	return m ? m[1].toLowerCase() : '';
}

async function readSession(env, request) {
	const token = bearerToken(request);
	if (!token) return null;
	let raw = null;
	try {
		raw = await env.AUTH_STORE.get(SESS_PREFIX + token);
	} catch (e) {
		return null;
	}
	if (!raw) return null;
	try {
		const rec = JSON.parse(raw);
		if (rec && rec.openid) return { token, openid: String(rec.openid) };
	} catch (e) { /* 坏记录按未登录处理 */ }
	return null;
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
	const now = Date.now();
	await env.AUTH_STORE.put(SESS_PREFIX + token, JSON.stringify({ openid, at: now }), {
		expirationTtl: SESSION_DAYS * 86400
	});
	return json({ ok: true, token, uid: await uidOf(openid), days: SESSION_DAYS });
}

export async function onRequestOptions() {
	return new Response(null, { status: 204, headers: CORS });
}

export async function onRequestPost(context) {
	const { request, env } = context;
	if (!env.AUTH_STORE) return json({ ok: false, error: 'not_configured', msg: '服务未配置' }, 503);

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

	const sess = await readSession(env, request);
	if (!sess) {
		return json({ ok: false, error: 'unauthorized', msg: '登录已过期，请重新登录' }, 401);
	}

	if (action === 'logout') {
		try {
			await env.AUTH_STORE.delete(SESS_PREFIX + sess.token);
		} catch (e) { /* 删不掉也无所谓，token 自身会过期 */ }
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

	const sess = await readSession(env, request);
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
	const has = !!(rec && typeof rec.p === 'string' && rec.p);
	return json({
		ok: true,
		uid: await uidOf(sess.openid),
		has,
		p: has ? rec.p : '',
		at: has ? Number(rec.at) || 0 : 0
	});
}

export async function onRequestDelete(context) {
	const { request, env } = context;
	if (!env.AUTH_STORE) return json({ ok: false, error: 'not_configured', msg: '服务未配置' }, 503);

	const sess = await readSession(env, request);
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
