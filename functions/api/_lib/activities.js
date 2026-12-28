// 活动时间段状态计算（服务端唯一口径，客户端 / 后台 / 接口都按这个来）
// ---------------------------------------------------------------------------
// 状态：
//   upcoming  未开始  → daysToStart  (距开始还有 N 天)
//   ongoing   进行中  → startedToday ? 今天开始 : 已开始 daysSinceStart 天；daysToEnd 距结束
//   ended     已结束  → daysSinceEnd 已结束 N 天
// 上架规则：结束后超过 7 天自动从「首页信息栏」下架（visible=false），博文本身继续保留。
// 日期一律按北京时间自然日计算（start/end 都是当天 00:00 的北京时间戳，end 含当天）。

import { getAppConfig } from './appConfig.js';
import { readWeibo } from './weiboStore.js';

export const ACTIVITY_TTL_DAYS = 7;
const DAY = 24 * 3600 * 1000;
const BJ = 8 * 3600 * 1000;

export function bjTodayStart(nowMs) {
  const d = new Date((Number.isFinite(nowMs) ? nowMs : Date.now()) + BJ);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) - BJ;
}

/** 'YYYY-MM-DD' 或 'YYYY/M/D' / 'YYYY年M月D日' → 北京时间当日 00:00 时间戳；失败 0 */
export function parseDateToTs(v) {
  if (typeof v === 'number' && Number.isFinite(v)) {
    if (v > 1e12) return bjTodayStart(v);
    return v * 1000;
  }
  const s = String(v || '').trim();
  if (!s) return 0;
  const m = s.match(/^(\d{4})\s*[年\-\/.]\s*(\d{1,2})\s*[月\-\/.]\s*(\d{1,2})/);
  if (!m) return 0;
  const y = +m[1], mo = +m[2], d = +m[3];
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return 0;
  return Date.UTC(y, mo - 1, d) - BJ;
}

export function bjDate(ts) {
  if (!ts) return '';
  return new Date(ts + BJ).toISOString().slice(0, 10);
}

/** 计算某个时间段在 now 时刻的状态与天数 */
export function rangeState(startTs, endTs, nowMs) {
  const now = Number.isFinite(nowMs) ? nowMs : Date.now();
  const today = bjTodayStart(now);
  const s = Number(startTs) || 0;
  const e = Number(endTs) || s;
  if (!s) return null;
  const daysToStart = Math.round((s - today) / DAY);
  const daysSinceStart = Math.round((today - s) / DAY);
  const daysToEnd = Math.round((e - today) / DAY);
  const daysSinceEnd = Math.round((today - e) / DAY);
  let status = 'ongoing';
  if (today < s) status = 'upcoming';
  else if (today > e) status = 'ended';
  return {
    status,
    startedToday: status === 'ongoing' && daysSinceStart === 0,
    endsToday: status === 'ongoing' && daysToEnd === 0,
    daysToStart,
    daysSinceStart,
    daysToEnd,
    daysSinceEnd,
    visible: status !== 'ended' || daysSinceEnd <= ACTIVITY_TTL_DAYS,
  };
}

/** 从博文正文取短标题（优先 〓…〓，其次首行去话题） */
export function shortTitle(text) {
  const raw = String(text || '').replace(/\r/g, '');
  const m = raw.match(/〓\s*([^〓]+?)\s*〓/);
  if (m) {
    let t = m[1].replace(/\s+/g, ' ').trim();
    const parts = t.split(/[｜|]/).map((x) => x.trim()).filter(Boolean);
    if (parts.length > 1 && parts[parts.length - 1].length >= 2) t = parts[parts.length - 1];
    return t.slice(0, 30);
  }
  const lines = raw.split(/\n+/);
  // 第一行若只是【活动时间】2026年12月25日~2027年1月10日 这种纯日期/标签行，跳过它取下一行正文
  const isMetaLine = (c) => /^(?:【|\[)?\s*(?:活动时间|活动期间|活动日期|预售时间|开售时间|贩售时间|发售时间|预约时间|上新时间|上线时间|活动周期)/.test(c)
    && !/[，。！？!?；;]/.test(c) && c.length <= 42;
  let fallback = '';
  for (const line of lines) {
    const c = line.replace(/#[^#\s]+#?/g, ' ').replace(/\s+/g, ' ').trim();
    if (!c) continue;
    if (!fallback) fallback = c;
    if (isMetaLine(c)) continue;
    return c.length > 24 ? c.slice(0, 24) + '…' : c;
  }
  if (fallback) return fallback.length > 24 ? fallback.slice(0, 24) + '…' : fallback;
  return '官博消息';
}

function briefText(text, max) {
  const t = String(text || '')
    .replace(/#[^#\n]{1,40}#/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return t.length > (max || 80) ? t.slice(0, max || 80) + '…' : t;
}

/**
 * 汇总全部活动：微博博文里识别出的时间段 + 后台人工配置的活动。
 * 返回已排序（进行中 → 未开始 → 刚结束；同状态按开始时间升序）的数组，
 * 含 visible 标记；includeHidden=true 时连已下架（结束 >7 天）的也返回。
 */
export async function buildActivities(env, nowMs, opts) {
  const now = Number.isFinite(nowMs) ? nowMs : Date.now();
  const o = opts || {};
  const includeHidden = !!o.includeHidden;
  let store = o.store;
  let cfg = o.cfg;
  try { if (!store) store = await readWeibo(env); } catch (e) { store = { posts: [] }; }
  try { if (!cfg) cfg = await getAppConfig(env); } catch (e) { cfg = null; }

  const out = [];
  const seen = new Set();
  const pushItem = (it) => {
    if (!it || !it.startTs) return;
    const st = rangeState(it.startTs, it.endTs, now);
    if (!st) return;
    if (!includeHidden && !st.visible) return;
    const key = `${it.startDate}|${it.endDate}|${String(it.title || '').slice(0, 20)}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push(Object.assign({}, it, st, {
      startLabel: it.startLabel || `${it.startDate.slice(0, 4)}年${+it.startDate.slice(5, 7)}月${+it.startDate.slice(8, 10)}日`,
      endLabel: it.endLabel || `${it.endDate.slice(0, 4)}年${+it.endDate.slice(5, 7)}月${+it.endDate.slice(8, 10)}日`,
    }));
  };

  // ① 微博博文
  for (const p of ((store && store.posts) || [])) {
    if (!p) continue;
    const s = p.actStart || '';
    const e = p.actEnd || s;
    if (!s) continue;
    const startTs = parseDateToTs(s);
    const endTs = parseDateToTs(e);
    if (!startTs) continue;
    pushItem({
      id: 'weibo:' + String(p.mid || p.mblogid || ''),
      source: 'weibo',
      title: String(p.label || '').trim() || shortTitle(p.text),
      desc: briefText(p.text, 90),
      startDate: bjDate(startTs),
      endDate: bjDate(endTs || startTs),
      startTs,
      endTs: endTs || startTs,
      mid: String(p.mid || ''),
      mblogid: String(p.mblogid || ''),
      link: String(p.link || ''),
      pic: (p.pics && p.pics[0]) || '',
      url: '',
    });
  }

  // ② 后台人工配置
  const items = (cfg && cfg.activities && Array.isArray(cfg.activities.items)) ? cfg.activities.items : [];
  for (const raw of items) {
    if (!raw || raw.enabled === false) continue;
    const startTs = parseDateToTs(raw.start);
    if (!startTs) continue;
    const endTs = parseDateToTs(raw.end) || startTs;
    pushItem({
      id: 'cfg:' + String(raw.id || raw.title || startTs),
      source: 'config',
      title: String(raw.title || '').trim() || '周边上新',
      desc: String(raw.desc || '').trim().slice(0, 120),
      startDate: bjDate(startTs),
      endDate: bjDate(endTs),
      startTs,
      endTs,
      mid: '',
      mblogid: '',
      link: '',
      pic: '',
      url: String(raw.url || '').trim(),
    });
  }

  const rank = (it) => (it.status === 'ongoing' ? 0 : it.status === 'upcoming' ? 1 : 2);
  out.sort((a, b) => {
    const r = rank(a) - rank(b);
    if (r !== 0) return r;
    if (a.status === 'ended') return b.endTs - a.endTs;
    return a.startTs - b.startTs;
  });
  return out;
}

export default { buildActivities, rangeState, parseDateToTs, bjDate, bjTodayStart, shortTitle, ACTIVITY_TTL_DAYS };
