// 提交来源信息 + 简易封禁名单
// ---------------------------------------------------------------------------
// 反馈存在公开仓库的 feedback.json 里，所以明文 IP 一律不入库：
// 只留「掩码」和「加盐哈希」。既能看地区、按来源封禁，又不泄露具体地址。
//
// 封禁名单放 KV（AUTH_STORE）的 blockedIps，结构：
//   [{ hash, masked, region, reason, at, by }]

const BLOCK_KEY = 'blockedIps';
const SALT = 'arknights-auth-feedback-ip';

export function maskIp(ip) {
	if (!ip) return '';
	if (ip.indexOf(':') > -1) {
		// IPv6 只保留前 4 段
		return ip.split(':').slice(0, 4).join(':') + ':*';
	}
	const parts = String(ip).split('.');
	if (parts.length === 4) return parts.slice(0, 3).join('.') + '.*';
	return '';
}

async function hashIp(ip) {
	if (!ip) return '';
	const data = new TextEncoder().encode(SALT + '|' + ip);
	const buf = await crypto.subtle.digest('SHA-256', data);
	return Array.from(new Uint8Array(buf))
		.slice(0, 8)
		.map((b) => b.toString(16).padStart(2, '0'))
		.join('');
}

/**
 * 采集一次提交的来源信息。不含明文 IP。
 * @returns {Promise<{ipHash:string, ipMasked:string, region:string, asn:number|null, ua:string, at:string}>}
 */
export async function clientInfo(request) {
	const h = request.headers;
	const forwarded = String(h.get('X-Forwarded-For') || '').split(',')[0] || '';
	const ip = String(h.get('CF-Connecting-IP') || forwarded || '').trim();
	const cf = request.cf || {};
	const region = [cf.country, cf.region, cf.city].filter(Boolean).join(' ');
	return {
		ipHash: await hashIp(ip),
		ipMasked: maskIp(ip),
		region: region,
		asn: cf.asn ? Number(cf.asn) : null,
		ua: String(h.get('User-Agent') || '').slice(0, 180),
		at: new Date().toISOString()
	};
}

export async function readBlocks(env) {
	if (!env || !env.AUTH_STORE) return [];
	try {
		const raw = await env.AUTH_STORE.get(BLOCK_KEY);
		const list = raw ? JSON.parse(raw) : [];
		return Array.isArray(list) ? list : [];
	} catch (e) {
		return [];
	}
}

async function writeBlocks(env, list) {
	if (!env || !env.AUTH_STORE) throw new Error('AUTH_STORE 未绑定，无法保存封禁名单');
	await env.AUTH_STORE.put(BLOCK_KEY, JSON.stringify(list));
}

/** 命中封禁返回对应记录，否则 null */
export async function isBlocked(env, ipHash) {
	if (!ipHash) return null;
	const list = await readBlocks(env);
	return list.find((x) => x && x.hash === ipHash) || null;
}

export async function addBlock(env, entry) {
	if (!entry || !entry.hash) throw new Error('缺少 hash');
	const list = await readBlocks(env);
	if (list.some((x) => x && x.hash === entry.hash)) return list;
	list.unshift({
		hash: entry.hash,
		masked: entry.masked || '',
		region: entry.region || '',
		reason: String(entry.reason || '').slice(0, 200),
		at: new Date().toISOString(),
		by: entry.by || ''
	});
	await writeBlocks(env, list);
	return list;
}

export async function removeBlock(env, hash) {
	const list = await readBlocks(env);
	const next = list.filter((x) => x && x.hash !== hash);
	await writeBlocks(env, next);
	return next;
}
