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

/** 首页/推送都关心的「消息类」博文关键词：上新、预售、补款、参展、线下活动等（实物展示、抽奖结果、周记表不算） */
export const NOTICE_TEXT_RE = /上新|新品|预售|开售|贩售|发售|返场|补款|现货|预约|参展|线下活动|快闪/;
export function isNoticePost(p) {
  if (!p) return false;
  if (p.isTop || p.manual || p.isHomeNotice) return true;
  return NOTICE_TEXT_RE.test(String(p.text || ''));
}

/** 没有活动时间段的「上新/置顶」博文在首页信息栏的保留天数 */
export const NEWS_TTL_DAYS = 30;

/**
 * 汇总全部活动：微博博文里识别出的时间段 + 后台人工配置的活动。
 * 另外把「置顶 / 上新 / 预售 / 参展 / 线下活动」等没有活动时间段的博文作为 kind='news' 条目一并返回，
 * 这样首页近期消息不再依赖后台人工设置，所有符合条件的消息都会自动滚动展示。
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

  // ① 微博博文（带活动时间段的）
  const seenMid = new Set();
  for (const p of ((store && store.posts) || [])) {
    if (!p) continue;
    const s = p.actStart || '';
    const e = p.actEnd || s;
    if (!s) continue;
    const startTs = parseDateToTs(s);
    const endTs = parseDateToTs(e);
    if (!startTs) continue;
    const mid = String(p.mid || p.mblogid || '');
    if (mid) seenMid.add(mid);
    pushItem({
      id: 'weibo:' + mid,
      source: 'weibo',
      kind: 'activity',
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
      // 官博截图里「置顶」标记的博文，在首页近期消息里也排最前面
      top: !!p.isTop,
      isNew: !!p.isNew,
      badge: p.isTop ? '置顶' : (p.isNew ? '上新' : ''),
    });
  }

  // ①b 微博博文（没有活动时间段，但属于置顶/上新/预售/参展/线下活动等消息）
  for (const p of ((store && store.posts) || [])) {
    if (!p) continue;
    if (p.actStart) continue;
    if (!isNoticePost(p)) continue;
    const mid = String(p.mid || p.mblogid || '');
    if (mid && seenMid.has(mid)) continue;
    const createdTs = Number(p.createdAt) || Number(p.firstSeenAt) || 0;
    if (!createdTs) continue;
    const daysSince = Math.floor((now - createdTs) / DAY);
    if (!includeHidden && daysSince > NEWS_TTL_DAYS) continue;
    if (mid) seenMid.add(mid);
    const isTop = !!p.isTop;
    out.push({
      id: 'weibo-new:' + mid,
      source: 'weibo',
      kind: 'news',
      top: isTop,
      badge: isTop ? '置顶' : '上新',
      title: String(p.label || '').trim() || shortTitle(p.text),
      desc: briefText(p.text, 90),
      startDate: bjDate(createdTs),
      endDate: '',
      createdAt: createdTs,
      mid: String(p.mid || ''),
      mblogid: String(p.mblogid || ''),
      link: String(p.link || ''),
      pic: (p.pics && p.pics[0]) || '',
      url: '',
      status: 'news',
      visible: true,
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

  // 排序优先级（2026-12-29 定型）：
  //   置顶 > 临近开始 > 刚开始不久 > 开始已久 > 未带时间段的上新 news > 已结束
  // 「刚开始不久」= 距开始 ≤ FRESH_START_DAYS 天。
  // 同档内：临近开始按越近越前；进行中按刚开始的在前（daysSinceStart 小的在前）；已结束按刚结束的在前。
  const FRESH_START_DAYS = 7;
  const phaseOf = (it) => {
    if (it.kind === 'news') return 'news';
    if (it.status === 'upcoming') return 'upcoming';
    if (it.status === 'ongoing') return ((Number(it.daysSinceStart) || 0) <= FRESH_START_DAYS ? 'fresh' : 'ongoing');
    return 'ended';
  };
  const phaseRank = { upcoming: 0, fresh: 1, ongoing: 2, news: 3, ended: 4 };
  const tieOf = (it, ph) => {
    if (ph === 'upcoming') return Number(it.daysToStart) || 0;
    if (ph === 'fresh' || ph === 'ongoing') return Number(it.daysSinceStart) || 0;
    if (ph === 'ended') return Number(it.daysSinceEnd) || 0;
    return 0;
  };
  out.sort((a, b) => {
    const ta = a && a.top ? 0 : 1, tb = b && b.top ? 0 : 1;
    if (ta !== tb) return ta - tb;
    const pa = phaseOf(a), pb = phaseOf(b);
    const pr = phaseRank[pa] - phaseRank[pb];
    if (pr !== 0) return pr;
    if (pa === 'news') return (b.createdAt || 0) - (a.createdAt || 0);
    return tieOf(a, pa) - tieOf(b, pb);
  });
  return out;
}

export default { buildActivities, rangeState, parseDateToTs, bjDate, bjTodayStart, shortTitle, isNoticePost, ACTIVITY_TTL_DAYS, NEWS_TTL_DAYS };
