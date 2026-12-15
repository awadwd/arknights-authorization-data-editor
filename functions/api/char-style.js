// 卡面样式接口：干员英文名 / 阵营 / 阵营主题色 / 精二彩窗三段色
//
// GET /api/char-style
//   → 原样返回数据仓的 Character_Style.json（约 20KB），
//     Cache-Control: public, max-age=3600
//
// 为什么单独开一个接口，而不是塞进 Box_Id.json：
//   1. 盒号数据 158KB+，为了几个颜色字段让用户多下 158KB 不值；
//   2. 这份数据是「设计资产」，改色不需要走数据校验/PR 审核那套；
//   3. 小程序抽卡页可以「预载」它 —— 预载过的用户下次进页面直接用本地文件，
//      没预载的才回源一次，两边都不会拖慢拆卡动画。
//
// 数据源优先级沿用 boxData 的结论（2026-12-03 踩过的坑）：
//   raw（实时）→ fastly jsDelivr → cdn jsDelivr
//   cdn.jsdelivr.net 对 @main 有最长 12 小时缓存，只作最后兜底。

import { edgeGet, edgePut, withCacheControl } from './_lib/edgeCache.js';

export const CHAR_STYLE_FILE = 'Character_Style.json';

const UPSTREAMS = [
  'https://raw.githubusercontent.com/awadwd/arknights-authorization-data/main/' + CHAR_STYLE_FILE,
  'https://fastly.jsdelivr.net/gh/awadwd/arknights-authorization-data@main/' + CHAR_STYLE_FILE,
  'https://cdn.jsdelivr.net/gh/awadwd/arknights-authorization-data@main/' + CHAR_STYLE_FILE,
];

const CACHE_TTL = 3600;
const CACHE_KEY = 'char-style:v1';

// 上次成功的源排到第二（第一永远留给实时源）：国内 raw 经常连不上，
// 不记住就会每次冷启动先白白失败一次。
let _goodUrl = null;

function ordered() {
  if (!_goodUrl) return UPSTREAMS;
  const at = UPSTREAMS.indexOf(_goodUrl);
  if (at <= 0) return UPSTREAMS;
  return [UPSTREAMS[0], _goodUrl].concat(UPSTREAMS.slice(1).filter((u) => u !== _goodUrl));
}

// 完整性校验：raw 偶发截断（boxData 那边实测拿到过半截 JSON），
// 半截数据会让一半干员没有英文名 —— 宁可不给，也不要给错。
// chars 行：[英文名, 阵营] 或 [英文名, 阵营, 干员主题色] / [英文名, 阵营, E1色, E2色]
//   （第 3/4 位是后加的个人主题色，老客户端只读前两位，长度 2~4 都合法）
const HEX_RE = /^#[0-9a-f]{6}$/i;
function validRow(row) {
  if (!Array.isArray(row) || row.length < 2 || row.length > 4) return false;
  if (typeof row[0] !== 'string' || typeof row[1] !== 'string') return false;
  for (let i = 2; i < row.length; i++) {
    if (typeof row[i] !== 'string' || !HEX_RE.test(row[i])) return false;
  }
  return true;
}
function valid(v) {
  if (!v || typeof v !== 'object') return false;
  if (!v.chars || typeof v.chars !== 'object') return false;
  if (!v.factions || typeof v.factions !== 'object') return false;
  const nc = Object.keys(v.chars).length;
  const nf = Object.keys(v.factions).length;
  if (nc < 100 || nf < 10) return false;
  // 抽样：随便挑几条，必须都是合法行
  let checked = 0;
  for (const k of Object.keys(v.chars)) {
    if (!validRow(v.chars[k])) return false;
    if (++checked >= 40) break;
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
  const text = await res.text();
  const doc = JSON.parse(text);
  if (!valid(doc)) throw new Error('数据不完整（chars/factions 数量或结构不对）');
  return doc;
}

export async function onRequestGet(context) {
  // 1) 边缘缓存
  const hit = await edgeGet(CACHE_KEY);
  if (hit) return withCacheControl(hit, CACHE_TTL);

  // 2) 回源（多源兜底）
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

  // 3) 全挂：让客户端知道要退回「自动识别」，不要静默给空对象
  return json({
    ok: false,
    error: '所有数据源都拿不到 Character_Style.json',
    hint: '客户端应退回本地缓存或自动识别（立绘取色）',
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
