// 小程序端账号体系 · 共用会话与注销工具
// ---------------------------------------------------------------------------
// 供 /api/mp-profile、/api/mp-data、/api/quota 复用：
//   · token 会话：mpsess:<token> → { openid, at }，TTL 60 天
//   · 会话索引：mpsesslist:<openid> → [token...]，注销时用来一次作废全部登录态
//   · 待注销标记：mpdel:<openid> → { at, due }（due = at + 3 天）
//   · 待注销索引：mpdel:index → [openid...]，任意带账号的请求都会顺带清扫过期注销
//
// 注销规则：提交后 3 天内可用原微信登录撤销；到期后由 purgeUser 一次性清掉
// 个性化设置（mpuser:）、抽卡/收藏等数据（mpdata:）、次数（quota:u:<openid>:*）
// 以及全部会话。配额 key 自己带 4 天 TTL，这里仍显式删除以免残留。

export const SESS_PREFIX = 'mpsess:';
export const SESS_LIST_PREFIX = 'mpsesslist:';
export const USER_PREFIX = 'mpuser:';
export const DATA_PREFIX = 'mpdata:';
export const DEL_PREFIX = 'mpdel:';
export const DEL_INDEX = 'mpdel:index';
export const SWEEP_MARK = 'mpdel:sweep';
export const SESSION_DAYS = 60;
export const DELETE_GRACE_MS = 3 * 86400 * 1000;

export function randomToken() {
	const bytes = new Uint8Array(32);
	crypto.getRandomValues(bytes);
	let out = '';
	for (let i = 0; i < bytes.length; i++) out += bytes[i].toString(16).padStart(2, '0');
	return out;
}

export async function sha256Hex(text) {
	const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(String(text)));
	const bytes = new Uint8Array(buf);
	let out = '';
	for (let i = 0; i < bytes.length; i++) out += bytes[i].toString(16).padStart(2, '0');
	return out;
}

/** 对外展示的短用户号（同一 openid 恒定，不泄露 openid） */
export async function uidOf(openid) {
	const hex = await sha256Hex('ak-mp-user:' + openid);
	return hex.slice(0, 8).toUpperCase();
}

export function bearerToken(request) {
	const h = String(request.headers.get('Authorization') || '');
	const m = /^Bearer\s+([0-9a-f]{64})$/i.exec(h.trim());
	return m ? m[1].toLowerCase() : '';
}

/**
 * 读取登录态。没带 token / token 无效 / KV 出错都返回 null（按未登录处理）。
 * @returns {Promise<{token:string, openid:string, uid:string}|null>}
 */
export async function readMpSession(env, request) {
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
		if (rec && rec.openid) {
			const openid = String(rec.openid);
			return { token, openid, uid: await uidOf(openid) };
		}
	} catch (e) { /* 坏记录按未登录处理 */ }
	return null;
}

async function readTokenList(env, openid) {
	let raw = null;
	try {
		raw = await env.AUTH_STORE.get(SESS_LIST_PREFIX + openid);
	} catch (e) {
		return [];
	}
	if (!raw) return [];
	try {
		const arr = JSON.parse(raw);
		return Array.isArray(arr) ? arr.filter((t) => typeof t === 'string' && /^[0-9a-f]{64}$/.test(t)) : [];
	} catch (e) {
		return [];
	}
}

/** 新登录时把 token 记进该用户会话索引（上限 20 条，超了丢最旧的） */
export async function addMpSession(env, openid, token) {
	try {
		await env.AUTH_STORE.put(SESS_PREFIX + token, JSON.stringify({ openid, at: Date.now() }), {
			expirationTtl: SESSION_DAYS * 86400
		});
	} catch (e) { /* 主流程写入失败会在后续读取时表现为未登录 */ }
	try {
		const list = await readTokenList(env, openid);
		if (list.indexOf(token) < 0) list.push(token);
		while (list.length > 20) list.shift();
		await env.AUTH_STORE.put(SESS_LIST_PREFIX + openid, JSON.stringify(list), {
			expirationTtl: SESSION_DAYS * 86400
		});
	} catch (e) { /* 索引失败不影响当前 token 使用 */ }
}

/** 退出登录：只作废当前 token */
export async function removeMpSession(env, openid, token) {
	try {
		await env.AUTH_STORE.delete(SESS_PREFIX + token);
	} catch (e) { /* token 自身会过期 */ }
	try {
		const list = await readTokenList(env, openid);
		const next = list.filter((t) => t !== token);
		if (next.length) {
			await env.AUTH_STORE.put(SESS_LIST_PREFIX + openid, JSON.stringify(next), {
				expirationTtl: SESSION_DAYS * 86400
			});
		} else {
			await env.AUTH_STORE.delete(SESS_LIST_PREFIX + openid);
		}
	} catch (e) { /* 忽略 */ }
}

/** 作废该用户在本工具的全部会话 */
export async function revokeAllSessions(env, openid) {
	const list = await readTokenList(env, openid);
	for (let i = 0; i < list.length; i++) {
		try {
			await env.AUTH_STORE.delete(SESS_PREFIX + list[i]);
		} catch (e) { /* 继续删其余 */ }
	}
	try {
		await env.AUTH_STORE.delete(SESS_LIST_PREFIX + openid);
	} catch (e) { /* 忽略 */ }
}

function dayKeysAround(nowMs) {
	const out = [];
	// 客户端用本地时区（东八区可能比 UTC 早/晚一天），前后各覆盖几天
	for (let i = -1; i <= 4; i++) {
		const d = new Date(nowMs + i * 86400000);
		const p = (n) => (n < 10 ? '0' + n : '' + n);
		out.push(d.getUTCFullYear() + '-' + p(d.getUTCMonth() + 1) + '-' + p(d.getUTCDate()));
	}
	return out;
}

/** 彻底清除一个账号名下的全部数据（注销到期时调用） */
export async function purgeUser(env, openid) {
	if (!openid || !env || !env.AUTH_STORE) return;
	const ops = [];
	const days = dayKeysAround(Date.now());
	ops.push(env.AUTH_STORE.delete(USER_PREFIX + openid));
	ops.push(env.AUTH_STORE.delete(DATA_PREFIX + openid));
	ops.push(env.AUTH_STORE.delete(DEL_PREFIX + openid));
	for (let i = 0; i < days.length; i++) {
		ops.push(env.AUTH_STORE.delete('quota:u:' + openid + ':' + days[i]));
	}
	await Promise.all(ops.map((p) => Promise.resolve(p).catch(() => null)));
	await revokeAllSessions(env, openid);
}

async function readDelIndex(env) {
	try {
		const raw = await env.AUTH_STORE.get(DEL_INDEX);
		if (!raw) return [];
		const arr = JSON.parse(raw);
		return Array.isArray(arr) ? arr.filter((x) => typeof x === 'string' && x) : [];
	} catch (e) {
		return [];
	}
}

/** 读取待注销状态；到期未清扫的顺手立刻清掉并视为已注销 */
export async function getPendingDelete(env, openid) {
	if (!openid || !env || !env.AUTH_STORE) return null;
	let raw = null;
	try {
		raw = await env.AUTH_STORE.get(DEL_PREFIX + openid);
	} catch (e) {
		return null;
	}
	if (!raw) return null;
	let rec = null;
	try {
		rec = JSON.parse(raw);
	} catch (e) {
		rec = null;
	}
	if (!rec || !Number(rec.due)) return null;
	if (Date.now() >= Number(rec.due)) {
		await purgeUser(env, openid);
		await removeFromDelIndex(env, openid);
		return null;
	}
	return { at: Number(rec.at) || 0, due: Number(rec.due) || 0 };
}

/** 提交注销：写入 3 天冷静期标记，并把该用户从全部设备踢下线 */
export async function requestDeleteAccount(env, openid) {
	const now = Date.now();
	const due = now + DELETE_GRACE_MS;
	await env.AUTH_STORE.put(DEL_PREFIX + openid, JSON.stringify({ at: now, due }), {
		expirationTtl: 4 * 86400
	});
	try {
		const idx = await readDelIndex(env);
		if (idx.indexOf(openid) < 0) idx.push(openid);
		await env.AUTH_STORE.put(DEL_INDEX, JSON.stringify(idx));
	} catch (e) { /* 索引失败时还有各入口的兜底清扫 */ }
	await revokeAllSessions(env, openid);
	return { at: now, due };
}

/** 撤销注销 */
export async function cancelDeleteAccount(env, openid) {
	try {
		await env.AUTH_STORE.delete(DEL_PREFIX + openid);
	} catch (e) { /* 忽略 */ }
	await removeFromDelIndex(env, openid);
}

async function removeFromDelIndex(env, openid) {
	try {
		const idx = await readDelIndex(env);
		const next = idx.filter((x) => x !== openid);
		if (next.length) await env.AUTH_STORE.put(DEL_INDEX, JSON.stringify(next));
		else await env.AUTH_STORE.delete(DEL_INDEX);
	} catch (e) { /* 忽略 */ }
}

/**
 * 清扫到期的注销账号。带 60 秒节流（KV 标记），可在每次账号请求里放心调用。
 * KV 没有定时触发器，所以用「懒清扫」：任何账号请求 / 次数请求都可能触发。
 */
export async function sweepDeletions(env) {
	if (!env || !env.AUTH_STORE) return;
	try {
		const mark = await env.AUTH_STORE.get(SWEEP_MARK);
		if (mark && Date.now() - Number(mark) < 60000) return;
		await env.AUTH_STORE.put(SWEEP_MARK, String(Date.now()), { expirationTtl: 120 });
	} catch (e) {
		return;
	}
	const idx = await readDelIndex(env);
	if (!idx.length) return;
	const now = Date.now();
	const remain = [];
	for (let i = 0; i < idx.length; i++) {
		const openid = idx[i];
		let rec = null;
		try {
			const raw = await env.AUTH_STORE.get(DEL_PREFIX + openid);
			if (raw) rec = JSON.parse(raw);
		} catch (e) {
			rec = null;
		}
		if (!rec || now >= Number(rec.due || 0)) {
			await purgeUser(env, openid);
		} else {
			remain.push(openid);
		}
	}
	try {
		if (remain.length) await env.AUTH_STORE.put(DEL_INDEX, JSON.stringify(remain));
		else await env.AUTH_STORE.delete(DEL_INDEX);
	} catch (e) { /* 忽略 */ }
}
