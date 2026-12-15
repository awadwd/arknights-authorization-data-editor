// 通行证外盒 / 条带配色接口
//
// GET /api/box-colors
//   → 原样返回数据仓的 Box_Colors.json（约 3KB）
//     { v, updated, note, source, boxes: { [Box_id]: { box, band } } }
//     Cache-Control: public, max-age=3600
//
// 数据来源：ctxz(txz) 的 boxColors（外盒色 box / 条带色 band），已按本项目 Box_id
// 重映射后落到数据仓（不直连对方站点/API，对方响应慢且不稳定）：
//   数值盒号 N.0 ↔ TXZ N×10；联动/命名盒按盒内干员名单对照。
//
// 数据源优先级沿用 char-style / boxData 的结论：
//   raw（实时）→ fastly jsDelivr → cdn jsDelivr。

import { edgeGet, edgePut, withCacheControl } from './_lib/edgeCache.js';

export const BOX_COLORS_FILE = 'Box_Colors.json';

const UPSTREAMS = [
  'https://raw.githubusercontent.com/awadwd/arknights-authorization-data/main/' + BOX_COLORS_FILE,
  'https://fastly.jsdelivr.net/gh/awadwd/arknights-authorization-data@main/' + BOX_COLORS_FILE,
  'https://cdn.jsdelivr.net/gh/awadwd/arknights-authorization-data@main/' + BOX_COLORS_FILE,
];

const CACHE_TTL = 3600;
const CACHE_KEY = 'box-colors:v1';

let _goodUrl = null;

function ordered() {
  if (!_goodUrl) return UPSTREAMS;
  const at = UPSTREAMS.indexOf(_goodUrl);
  if (at <= 0) return UPSTREAMS;
  return [UPSTREAMS[0], _goodUrl].concat(UPSTREAMS.slice(1).filter((u) => u !== _goodUrl));
}

const HEX_RE = /^#[0-9a-f]{6}$/i;

// 完整性校验：半截 JSON 会让一半盒号没有颜色 —— 宁可不给，也不要给错。
function valid(v) {
  if (!v || typeof v !== 'object') return false;
  const boxes = v.boxes;
  if (!boxes || typeof boxes !== 'object' || Array.isArray(boxes)) return false;
  const keys = Object.keys(boxes);
  if (keys.length < 50) return false;
  let checked = 0;
  for (const k of keys) {
    const row = boxes[k];
    if (!row || typeof row !== 'object') return false;
    if (typeof row.box !== 'string' || !HEX_RE.test(row.box)) return false;
    if (row.band !== undefined && (typeof row.band !== 'string' || !HEX_RE.test(row.band))) return false;
    if (++checked >= 60) break;
  }
  return true;
}

function json(body, status, ttl) {
  return new Response(JSON.stringify(body), {
    status: status || 200,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': ttl
        ? 'public, max-age=' + ttl + ', stale-while-revalidate=' + ttl * 10
        : 'no-store',
      'Access-Control-Allow-Origin': '*',
    },
  });
}

async function fetchUpstream(url) {
  const res = await fetch(url, {
    headers: { 'Accept': 'application/json' },
    cf: { cacheTtl: 600, cacheEverything: true },
  });
  if (!res.ok) throw new Error('HTTP ' + res.status);
  const doc = JSON.parse(await res.text());
  if (!valid(doc)) throw new Error('数据不完整（boxes 数量或结构不对）');
  return doc;
}

export async function onRequestGet(context) {
  const hit = await edgeGet(CACHE_KEY);
  if (hit) return withCacheControl(hit, CACHE_TTL);

  const errors = [];
  for (const url of ordered()) {
    try {
      const doc = await fetchUpstream(url);
      _goodUrl = url.indexOf('raw.githubusercontent') !== -1 ? url : _goodUrl;
      const res = json(doc, 200, CACHE_TTL);
      await edgePut(context, CACHE_KEY, res, CACHE_TTL);
      return res;
    } catch (e) {
      errors.push({ url: url.replace(/^https?:\/\/[^/]+/, ''), error: String(e && e.message || e) });
    }
  }

  return json({
    ok: false,
    error: '所有数据源都拿不到 Box_Colors.json',
    hint: '客户端应退回默认盒色',
    errors,
  }, 502);
}

export async function onRequestOptions() {
  return new Response(null, {
    headers: {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
    },
  });
}
