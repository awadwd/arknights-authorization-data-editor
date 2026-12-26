// 审核通过 -> 直接把修改打进 Box_Id.json -> 开 PR（不再只改状态）
//
// 流程：
//   1) 从 KV 反馈存储（_lib/feedbackStore.js）找到这条反馈
//   2) 把 feedback.modifyData 作为补丁打到对应盒号记录上（支持 a.b.c 嵌套路径）
//   3) dryRun=true 时只返回 diff，给审核人确认（前端先预览再提交）
//   4) 正式提交：建分支 -> 改 Box_Id.json -> 开 PR，并把 prUrl 写回反馈存储
//
// 注意：这里只开 PR 不合并。仓库的合并权限留在仓库管理员手里（和你现在的审核习惯一致）。

import { getAppConfig } from '../_lib/appConfig.js';
import { verifyRequest } from '../_lib/auth.js';
import { readFeedbackStore, writeFeedbackStore } from '../_lib/feedbackStore.js';
import { resolveTarget, readFile, commitAndOpenPR } from '../_lib/repoWrite.js';

const BOX_FILE = 'Box_Id.json';
const INDEX_FILE = 'Box_Index.json';

function cors() {
  return {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
  };
}

function json(data, status) {
  return new Response(JSON.stringify(data), { status: status || 200, headers: cors() });
}

// 中文字段名 -> 数据里的英文字段名（用户反馈里两种混着出现）
const FIELD_ALIAS = {
  '盒号': 'Box_id',
  '发售日期': 'release_date',
  '尺寸': 'size',
  '材质': 'material',
  '零售价': 'retail_price',
  '类型': 'type',
  '复刻': 'replicate',
  '官方图': 'Box_ImageUrl',
};

// 布尔型字段在数据里是字符串 "true"/"false"，用户填的是中文
const BOOL_WORDS = {
  '已复刻': 'true', '未复刻': 'false', '是': 'true', '否': 'false',
  '真': 'true', '假': 'false', '有': 'true', '无': 'false',
};

function coerce(oldVal, val) {
  if (val === null || val === undefined) return val;
  if (typeof oldVal === 'boolean') {
    if (typeof val === 'boolean') return val;
    const s = String(val).trim().toLowerCase();
    return s === 'true' || s === '是' || s === '1' || s === '有';
  }
  if (typeof oldVal === 'number') {
    const n = Number(String(val).replace(/[^\d.\-]/g, ''));
    return isNaN(n) ? val : n;
  }
  if (typeof oldVal === 'string' && (oldVal === 'true' || oldVal === 'false')) {
    const s = String(val).trim();
    if (BOOL_WORDS[s]) return BOOL_WORDS[s];
    if (s === 'true' || s === 'false') return s;
    return s;
  }
  if (typeof oldVal === 'string') return String(val);
  return val;
}

function setPath(obj, path, value) {
  const parts = String(path).split('.').map(p => p.trim()).filter(Boolean);
  if (!parts.length) return null;
  let cur = obj;
  for (let i = 0; i < parts.length - 1; i++) {
    const k = parts[i];
    if (cur[k] == null || typeof cur[k] !== 'object') cur[k] = {};
    cur = cur[k];
  }
  const last = parts[parts.length - 1];
  const before = cur[last];
  cur[last] = coerce(before, value);
  return { path: parts.join('.'), before: before === undefined ? null : before, after: cur[last] };
}

function normBoxId(v) {
  return String(v == null ? '' : v).trim().replace(/^0+/, '') || '0';
}

// 盒名归一化：去括号补充、去空白、统一大小写（"浮生听风（2022）" -> "浮生听风"）
function normName(v) {
  return String(v == null ? '' : v)
    .replace(/[（(【\[].*?[）)】\]]/g, '')
    .replace(/[\s\u3000]/g, '')
    .toLowerCase();
}

// 编辑距离（按字符算，中文一字一格），用来兜住用户打错一字的情况
function levenshtein(a, b) {
  const A = Array.from(a), B = Array.from(b);
  let prev = new Array(B.length + 1).fill(0).map((_, j) => j);
  for (let i = 1; i <= A.length; i++) {
    const cur = [i];
    for (let j = 1; j <= B.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (A[i - 1] === B[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[B.length];
}

// 由 Box_Id.json 重建 Box_Index.json（等价于 scripts/build_index.py）
// 改了盒子数据却不重建索引，CI 的 validate 会直接判失败，自动 PR 就永远合不进 dev
function buildIndexJson(boxes) {
  const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
  const index = boxes.map((b) => {
    const names = [];
    for (let i = 1; i <= 9; i++) {
      const c = b['character' + i];
      if (c && typeof c === 'object' && c.name) names.push(c.name);
    }
    return {
      Box_id: has(b, 'Box_id') ? b.Box_id : null,
      release_date: has(b, 'release_date') ? b.release_date : '',
      Box_type: has(b, 'Box_type') ? b.Box_type : '',
      replicate: has(b, 'replicate') ? b.replicate : 'false',
      Box_ImageUrl: has(b, 'Box_ImageUrl') ? b.Box_ImageUrl : '',
      characters: names,
    };
  });
  return JSON.stringify(index) + '\n';
}

// 反馈说明是自由文本，"条码问题"这类工单的条码只写在说明里，modifyData 是空的
function parseDescription(text) {
  const s = String(text || '');
  const codes = [];
  const lines = s.match(/(?:条码|条形码|barcode)[^0-9]{0,4}[0-9]{6,20}/gi) || [];
  lines.forEach((t) => {
    const m = t.match(/([0-9]{6,20})/);
    if (m) codes.push(m[1]);
  });
  if (!codes.length) {
    // 说明里没写"条码"两个字时，退一步抓独立的 12-14 位数字
    const loose = s.match(/(?:^|[^0-9])([0-9]{12,14})(?![0-9])/g) || [];
    loose.forEach((t) => {
      const m = t.match(/([0-9]{12,14})/);
      if (m) codes.push(m[1]);
    });
  }
  const box = s.match(/(?:盒子|盒号|盒子名称)\s*[:：]\s*([^\n\r]+)/);
  return { codes: Array.from(new Set(codes)), boxName: box ? box[1].trim() : '' };
}

// 找盒：盒号直接命中 -> 盒名精确 -> 只错一个字的唯一候选 -> 唯一的包含匹配
function findBox(boxes, boxId, altName) {
  const wanted = String(boxId == null ? '' : boxId).trim();
  if (wanted) {
    const exact = boxes.find((b) => normBoxId(b.Box_id) === normBoxId(wanted));
    if (exact) return { box: exact, matchedBy: 'boxId', hint: '' };
  }
  const names = [wanted, altName].map(normName).filter(Boolean);
  for (const n of names) {
    const hit = boxes.filter((b) => normName(b.Box_id) === n);
    if (hit.length === 1) {
      return { box: hit[0], matchedBy: 'name', hint: `按盒名「${hit[0].Box_id}」匹配到记录` };
    }
  }
  for (const n of names) {
    if (n.length < 2) continue;
    const near = boxes.filter((b) => {
      const bn = normName(b.Box_id);
      return Math.abs(bn.length - n.length) <= 2 && levenshtein(bn, n) === 1;
    });
    if (near.length === 1) {
      return {
        box: near[0], matchedBy: 'fuzzy',
        hint: `库里没有「${wanted || altName}」，只有一字之差的有「${near[0].Box_id}」，已按它处理（请核对）`,
      };
    }
  }
  for (const n of names) {
    if (n.length < 2) continue;
    const inc = boxes.filter((b) => {
      const bn = normName(b.Box_id);
      return bn.includes(n) || n.includes(bn);
    });
    if (inc.length === 1) {
      return { box: inc[0], matchedBy: 'contains', hint: `按名称包含关系匹配到「${inc[0].Box_id}」（请核对）` };
    }
  }
  return { box: null, matchedBy: null, hint: '' };
}

// 条码取值归一：数组或逗号/空白分隔字符串 -> 去重后的字符串数组
function parseBarcodeList(v) {
  const arr = Array.isArray(v) ? v : String(v == null ? '' : v).split(/[,，;；\s]+/);
  const out = [];
  for (const x of arr) {
    const code = String(x == null ? '' : x).trim();
    if (code && out.indexOf(code) === -1) out.push(code);
  }
  return out;
}

// 库里该盒已有的全部条码（barcodes 数组 + barcode 单值，去重）
function existingBarcodes(box) {
  const out = [];
  const push = (v) => {
    const code = String(v == null ? '' : v).trim();
    if (code && out.indexOf(code) === -1) out.push(code);
  };
  if (box && Array.isArray(box.barcodes)) box.barcodes.forEach(push);
  if (box && box.barcode) push(box.barcode);
  return out;
}

// EAN-13 规则：13 位纯数字且校验位正确（与数据仓现有条码一致）
function isValidEan13(v) {
  const s = String(v == null ? '' : v).trim();
  if (!/^\d{13}$/.test(s)) return false;
  let sum = 0;
  for (let i = 0; i < 12; i++) sum += (s.charCodeAt(i) - 48) * (i % 2 === 0 ? 1 : 3);
  return ((10 - (sum % 10)) % 10) === (s.charCodeAt(12) - 48);
}

// 这个条码是否已经被别的盒占用（返回盒号，没有则返回 ''）
function barcodeOwner(boxes, selfBoxId, code) {
  if (!Array.isArray(boxes)) return '';
  for (const b of boxes) {
    if (!b || String(b.Box_id) === String(selfBoxId)) continue;
    const list = existingBarcodes(b);
    if (list.indexOf(code) > -1) return String(b.Box_id || '');
  }
  return '';
}

// 条码只增不改 + 只接受规则内且未被其它盒占用的新条码：
// 客户端提交的条码永远不能删掉/替换库里已经存在的条码，非法/重复条码直接丢弃。
function mergeBarcodesAddOnly(box, modify, allBoxes) {
  const hasList = Object.prototype.hasOwnProperty.call(modify, 'barcodes');
  const hasOne = Object.prototype.hasOwnProperty.call(modify, 'barcode');
  if (!hasList && !hasOne) return { touched: false, added: [], invalid: [], duplicates: [] };
  const cur = existingBarcodes(box);
  const incoming = [];
  if (hasList) parseBarcodeList(modify.barcodes).forEach((c) => { if (incoming.indexOf(c) === -1) incoming.push(c); });
  if (hasOne) parseBarcodeList(modify.barcode).forEach((c) => { if (incoming.indexOf(c) === -1) incoming.push(c); });
  const invalid = [];
  const duplicates = [];
  const valid = [];
  for (const c of incoming) {
    if (!isValidEan13(c)) { invalid.push(c); continue; }
    const owner = barcodeOwner(allBoxes, box && box.Box_id, c);
    if (owner) { duplicates.push({ code: c, boxId: owner }); continue; }
    valid.push(c);
  }
  const added = valid.filter((c) => cur.indexOf(c) === -1);
  // 不论有没有新增，都不允许用提交值覆盖 barcodes / barcode
  delete modify.barcodes;
  delete modify.barcode;
  if (added.length) {
    modify.barcodes = cur.concat(added);
    // 单值 barcode 保持库里原值；库里原本没有才用并集里的第一个补上
    if (!box.barcode) modify.barcode = modify.barcodes[0];
  }
  return { touched: true, added, invalid, duplicates };
}

// 反馈没带结构化改动时，从说明里推导（目前只推导条码，别的字段不猜）
function deriveModify(feedback, box, parsed, allBoxes) {
  const modify = Object.assign({}, (feedback && feedback.modifyData) || {});
  const notes = [];
  let alreadyExists = false;

  // 用户/旧客户端可能直接传中文字段「条码」
  if (Object.prototype.hasOwnProperty.call(modify, '条码')) {
    const v = modify['条码'];
    delete modify['条码'];
    const list = (Array.isArray(v) ? v : String(v).split(/[,，;；\s]+/))
      .map((x) => String(x).trim()).filter(Boolean);
    if (list.length) modify.barcodes = list;
  }

  if (!Object.keys(modify).length && parsed.codes.length) {
    const cur = existingBarcodes(box);
    const add = parsed.codes.filter((c) => cur.indexOf(c) === -1);
    if (add.length) {
      modify.barcodes = cur.concat(add);
      if (!box.barcode) modify.barcode = modify.barcodes[0];
    } else {
      notes.push(`说明里的条码 ${parsed.codes.join('、')} 库里已经有了`);
      alreadyExists = true;
    }
  }

  // 无论条码来自结构化修改项还是说明解析，统一走「只增不改」：绝不覆盖/删除原有条码
  const beforeBarcodes = existingBarcodes(box);
  const bres = mergeBarcodesAddOnly(box, modify, allBoxes);
  if (bres.touched) {
    if (bres.invalid && bres.invalid.length) {
      notes.push(`已丢弃不符合条码规则（13 位 EAN-13）的条码：${bres.invalid.join('、')}`);
    }
    if (bres.duplicates && bres.duplicates.length) {
      notes.push(`已丢弃已被其它盒占用的条码：${bres.duplicates.map(d => `${d.code}（${d.boxId}）`).join('、')}`);
    }
    if (bres.added.length) {
      notes.push(`条码只增不改：新增 ${bres.added.join('、')} 已并入，原有 ${beforeBarcodes.length} 个条码保持不变`);
    } else {
      notes.push('提交的条码库里已经存在或不可用；条码只增不改，原有条码不会被覆盖或删除');
      if (!Object.keys(modify).length) alreadyExists = true;
    }
  }
  return { modify, notes, alreadyExists };
}

async function loadFeedback(env) {
  // 工单存 KV（首读自动迁移历史 feedback.json），不再从仓库文件读取
  return await readFeedbackStore(env);
}

async function markApproved(ctx, feedbackId, reviewInfo) {
  const { list } = ctx;
  const idx = list.findIndex(f => f && String(f.id) === String(feedbackId));
  if (idx < 0) return false;
  list[idx].status = 'approved';
  list[idx].reviewInfo = reviewInfo;
  await writeFeedbackStore(ctx, list, `review: 通过反馈 #${feedbackId}`);
  return true;
}

export async function onRequestPost(context) {
  const { request, env } = context;
  const auth = await verifyRequest(request);
  if (!auth) return json({ success: false, error: 'not authenticated' }, 401);
  if (!auth.isOwner) return json({ success: false, error: 'forbidden: only owner' }, 403);

  let body;
  try { body = await request.json(); } catch (e) { return json({ success: false, error: 'invalid JSON' }, 400); }
  const feedbackId = body && body.feedbackId;
  if (!feedbackId) return json({ success: false, error: 'feedbackId required' }, 400);

  const cfg = await getAppConfig(env);

  let fbCtx;
  try { fbCtx = await loadFeedback(env); }
  catch (e) { return json({ success: false, error: e.message }, 500); }

  const feedback = fbCtx.list.find(f => String(f.id) === String(feedbackId));
  if (!feedback) return json({ success: false, error: '反馈不存在' }, 404);
  if (feedback.status === 'approved' && !body.reapply) {
    return json({ success: false, error: '该反馈已通过，如需重跑请带 reapply:true' }, 400);
  }

  const target = resolveTarget(cfg, auth.source, body.target);
  const base = body.base || (cfg && cfg.pr && cfg.pr.defaultBaseBranch) || target.branch || 'main';

  let file;
  try { file = await readFile(target, auth.token, BOX_FILE, base); }
  catch (e) { return json({ success: false, error: e.message }, 500); }
  if (!file) return json({ success: false, error: `目标仓库里找不到 ${BOX_FILE}` }, 404);

  let boxes;
  try { boxes = JSON.parse(file.text); } catch (e) { return json({ success: false, error: 'Box_Id.json 解析失败' }, 500); }
  if (!Array.isArray(boxes)) return json({ success: false, error: 'Box_Id.json 不是数组' }, 500);

  // 盒号经常写成盒子名、或者打错一个字，逐级放宽匹配
  const parsed = parseDescription(feedback.description);
  const found = findBox(boxes, feedback.boxId, parsed.boxName);
  if (!found.box) {
    const extra = parsed.boxName && parsed.boxName !== String(feedback.boxId || '').trim()
      ? `（说明里写的盒子：${parsed.boxName}）` : '';
    return json({ success: false, error: `Box_Id.json 里找不到盒号「${feedback.boxId || '空'}」${extra}，请人工核对盒名` }, 404);
  }
  const box = found.box;

  const derived = deriveModify(feedback, box, parsed, boxes);
  const modify = derived.modify;
  const keys = Object.keys(modify);
  if (!keys.length) {
    const msg = derived.alreadyExists
      ? `说明里的条码 ${parsed.codes.join('、')} 库里已经有了，这条反馈可以直接拒绝`
      : '这条反馈没有可自动应用的字段：提交时没带修改项，说明里也没解析到条码。请人工处理';
    return json({ success: false, error: '没有可提交的改动：' + msg, hints: derived.notes }, 400);
  }

  const diffs = [];
  const skipped = [];
  for (const rawKey of keys) {
    const key = FIELD_ALIAS[rawKey] || rawKey;
    const d = setPath(box, key, modify[rawKey]);
    if (!d) continue;
    if (JSON.stringify(d.before) === JSON.stringify(d.after)) skipped.push(d.path);
    else diffs.push(d);
  }

  const hints = [];
  if (found.hint) hints.push(found.hint);
  if (skipped.length) hints.push(`这些字段原本就是提交的值，不会产生改动：${skipped.join('、')}`);
  hints.push(...derived.notes);

  // 只改 Box_Id.json 而不重建 Box_Index.json，CI 的 validate 会判「索引不同步」，
  // 自动 PR 就永远合不进 dev。这里把索引一起算好、一起提交。
  const files = [{ path: BOX_FILE, content: JSON.stringify(boxes, null, 2), sha: file.sha }];
  let indexChanged = false;
  try {
    const idxFile = await readFile(target, auth.token, INDEX_FILE, base);
    const nextIndex = buildIndexJson(boxes);
    const curIndexText = idxFile && typeof idxFile.text === 'string'
      ? idxFile.text.replace(/\r\n/g, '\n') : '';
    if (curIndexText !== nextIndex) {
      files.push({ path: INDEX_FILE, content: nextIndex, sha: idxFile && idxFile.sha ? idxFile.sha : undefined });
      indexChanged = true;
    }
  } catch (e) {
    hints.push(`读取 ${INDEX_FILE} 失败，索引可能不同步：${e.message}`);
  }
  if (indexChanged) hints.push(`${INDEX_FILE} 已按改动重建，会随同一个 PR 提交`);

  if (body.dryRun) {
    return json({
      success: true, dryRun: true, boxId: box.Box_id, matchedBy: found.matchedBy,
      hints, diffs, skipped, indexChanged,
      target: { kind: target.kind, owner: target.owner, repo: target.repo, base },
    });
  }

  // 没有实际改动就别开空 PR，否则仓库里会出现一条什么都看不到的 diff
  if (!diffs.length) {
    return json({
      success: false,
      error: '库里已经是这个值，没有需要提交的改动' + (skipped.length ? `（无变化：${skipped.join('、')}）` : ''),
      hints,
    }, 400);
  }

  const title = `data(review#${feedback.id}): 盒号 ${feedback.boxId} 更新`;
  const bodyText = [
    '由审核通过自动生成。',
    '',
    '反馈 ID: ' + feedback.id,
    '盒号: ' + feedback.boxId,
    '提交人: ' + (feedback.contact || '匿名'),
    feedback.description ? '说明: ' + feedback.description : '',
    '',
    '改动:',
    ...diffs.map(d => `- ${d.path}: ${JSON.stringify(d.before)} → ${JSON.stringify(d.after)}`),
    hints.length ? '' : null,
    hints.length ? '说明:' : null,
    ...hints.map(h => `- ${h}`),
  ].filter(Boolean).join('\n');

  let pr;
  try {
    pr = await commitAndOpenPR({
      target, token: auth.token, base,
      files,
      title, body: bodyText, branchPrefix: 'review',
    });
  } catch (e) {
    return json({ success: false, error: e.message, diffs }, 500);
  }

  let marked = false;
  try {
    marked = await markApproved(fbCtx, feedback.id, {
      reviewer: auth.username,
      reviewTime: new Date().toISOString(),
      reason: '',
      prUrl: pr.url,
      diffs,
    });
  } catch (e) { /* 标记失败不影响 PR 结果，前端提示手动确认 */ }

  return json({
    success: true,
    prUrl: pr.url,
    prNumber: pr.number,
    branch: pr.branch,
    diffs,
    marked,
    target: { kind: target.kind, owner: target.owner, repo: target.repo, base },
  });
}

export { parseDescription, findBox, deriveModify, setPath, normBoxId, buildIndexJson };

export async function onRequestOptions() {
  return new Response(null, { headers: cors() });
}
