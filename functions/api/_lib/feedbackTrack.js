// 反馈工单跟踪凭据与状态派生
// ---------------------------------------------------------------------------
// 用户在「数据反馈 / 问题反馈」提交工单后，服务端生成一个 256-bit 随机凭据
// （trackToken）返回给客户端；feedback.json 里只存它的 SHA-256 哈希。
// feedback.json 位于公开仓库，绝不能保存明文凭据。
//
// 客户端之后查询进度 / 撤回工单必须同时带上「工单 id + 明文凭据」，服务端按
// 哈希做常量时间比较。只知道 id、或者拿到别人的 id，什么都查不到。
// 这是唯一的所有权判定：接口不会按用户名 / 联系方式 / 来源去匹配工单，
// 避免一个人看到另一个人的反馈内容。
//
// 状态派生（纯函数，tests/feedbackTrack.pbt.mjs 覆盖）：
//   pending         审核中
//   approved_pending 已通过，等待数据并入开发版
//   merged_dev      已通过且数据已并入开发版（数据仓库 dev）
//   merged_stable   已通过且数据已并入正式版（数据仓库 main）
//   rejected        已拒绝（带 reviewInfo.reason 拒绝原因）
//   approved_unknown 已通过，但 GitHub 合并进度暂时查询失败

import { isRejected } from './feedbackCleanup.js';

export const FEEDBACK_REPO = { owner: 'awadwd', repo: 'arknights-authorization-data-editor' };
export const DATA_REPO = { owner: 'awadwd', repo: 'arknights-authorization-data' };

const HASH_PREFIX = 'ak-passport-feedback-track-v1|';
const TOKEN_BYTES = 32;
const TOKEN_RE = /^[a-f0-9]{64}$/;
const HASH_RE = /^[a-f0-9]{64}$/;

export const TICKET_STATUS_TEXT = {
	pending: '审核中',
	approved_pending: '已通过，等待数据并入开发版',
	merged_dev: '已通过，数据已并入开发版',
	merged_stable: '已通过，数据已并入正式版',
	rejected: '已拒绝',
	approved_unknown: '已通过，合并进度查询中',
};

export function generateTrackToken() {
	const bytes = new Uint8Array(TOKEN_BYTES);
	globalThis.crypto.getRandomValues(bytes);
	let out = '';
	for (let i = 0; i < bytes.length; i++) out += bytes[i].toString(16).padStart(2, '0');
	return out;
}

export async function hashTrackToken(token) {
	const s = String(token == null ? '' : token);
	const data = new TextEncoder().encode(HASH_PREFIX + s);
	const buf = await globalThis.crypto.subtle.digest('SHA-256', data);
	const arr = new Uint8Array(buf);
	let out = '';
	for (let i = 0; i < arr.length; i++) out += arr[i].toString(16).padStart(2, '0');
	return out;
}

export function isValidTrackToken(token) {
	return TOKEN_RE.test(String(token || ''));
}

function timingSafeEqualHex(a, b) {
	const x = String(a || '');
	const y = String(b || '');
	if (x.length !== y.length) return false;
	let diff = 0;
	for (let i = 0; i < x.length; i++) diff |= x.charCodeAt(i) ^ y.charCodeAt(i);
	return diff === 0;
}

/** 工单是否属于持有该 token 的提交者（没有哈希 / 格式不对一律 false） */
export async function verifyTrackToken(ticket, token) {
	const stored = ticket && typeof ticket.ownerTokenHash === 'string'
		? ticket.ownerTokenHash.trim().toLowerCase()
		: '';
	if (!HASH_RE.test(stored)) return false;
	if (!isValidTrackToken(token)) return false;
	const got = await hashTrackToken(token);
	return timingSafeEqualHex(stored, got);
}

/** 只认数据仓库的 GitHub PR 链接；其它仓库 / 非 GitHub 链接一律不解析 */
export function parseDataPrUrl(url) {
	const s = String(url == null ? '' : url).trim();
	const re = /^https?:\/\/(?:www\.)?github\.com\/awadwd\/arknights-authorization-data\/pull\/([0-9]{1,10})(?:[/?#].*)?$/i;
	const m = re.exec(s);
	if (!m) return null;
	return {
		owner: DATA_REPO.owner,
		repo: DATA_REPO.repo,
		number: Number(m[1]),
	};
}

/**
 * @param {object} ticket feedback.json 里的一条工单
 * @param {{merged?:boolean, baseRef?:string, inMain?:boolean, inDev?:boolean, error?:boolean}|null} prInfo
 * @returns {{status:string, statusText:string}}
 */
export function classifyTicket(ticket, prInfo) {
	if (isRejected(ticket)) return { status: 'rejected', statusText: TICKET_STATUS_TEXT.rejected };
	const raw = String((ticket && ticket.status) || '').trim().toLowerCase();
	if (raw === 'approved') {
		if (!prInfo) return { status: 'approved_pending', statusText: TICKET_STATUS_TEXT.approved_pending };
		if (prInfo.error) return { status: 'approved_unknown', statusText: TICKET_STATUS_TEXT.approved_unknown };
		if (!prInfo.merged) return { status: 'approved_pending', statusText: TICKET_STATUS_TEXT.approved_pending };
		if (prInfo.inMain === true || prInfo.baseRef === 'main') {
			return { status: 'merged_stable', statusText: TICKET_STATUS_TEXT.merged_stable };
		}
		if (prInfo.inDev === true || prInfo.baseRef === 'dev') {
			return { status: 'merged_dev', statusText: TICKET_STATUS_TEXT.merged_dev };
		}
		return { status: 'approved_pending', statusText: TICKET_STATUS_TEXT.approved_pending };
	}
	return { status: 'pending', statusText: TICKET_STATUS_TEXT.pending };
}

function cleanText(v, max) {
	return String(v == null ? '' : v).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').trim().slice(0, max);
}

/**
 * 对外（给提交者本人）的工单视图：白名单字段，绝不透传 client / contact /
 * ownerTokenHash / reviewInfo 整包等内部信息。
 */
export function buildTicketView(ticket, prInfo) {
	const cls = classifyTicket(ticket, prInfo);
	const review = ticket && ticket.reviewInfo && typeof ticket.reviewInfo === 'object' ? ticket.reviewInfo : {};
	const view = {
		id: ticket.id,
		boxId: cleanText(ticket.boxId, 60),
		type: cleanText(ticket.type, 30),
		createTime: cleanText(ticket.createTime, 40),
		description: cleanText(ticket.description, 160),
		status: cls.status,
		statusText: cls.statusText,
		reviewTime: cleanText(review.reviewTime, 40),
		reason: '',
	};
	if (cls.status === 'rejected') view.reason = cleanText(review.reason, 300);
	return view;
}
