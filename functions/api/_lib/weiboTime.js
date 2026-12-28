// 微博博文「最晚时间点」识别
// ---------------------------------------------------------------------------
// 运营/官博的预告文案里常见写法：
//   2026年12月20日 12:00 / 2026/12/20 12:00 / 2026-12-20 12:00
//   12月20日 12:00 / 12月20日12点 / 12月20日 12:00-12:30
//   今天 20:00 / 明天 12:00 / 今晚 8 点 / 明晚 19:00 / 20:00
// 一篇文章里出现多个时间点时取「最晚」的那个。
// 返回 { ts, label, raw } 或 null；已过去太久（>1 天）的旧公告不算有效时间点。

const DAY = 24 * 3600 * 1000;

function parseClock(h, m) {
  const hh = Number(h);
  const mm = m === undefined || m === null || m === '' ? 0 : Number(m);
  if (!Number.isFinite(hh) || !Number.isFinite(mm)) return null;
  if (hh < 0 || hh > 23 || mm < 0 || mm > 59) return null;
  return { hh, mm };
}

function pad(n) { return String(n).padStart(2, '0'); }

export function detectLatestTime(text, nowMs) {
  const now = Number.isFinite(nowMs) ? nowMs : Date.now();
  const src = String(text || '');
  if (!src) return null;
  const hits = [];
  const pushHit = (ts, label, raw) => {
    if (!Number.isFinite(ts)) return;
    hits.push({ ts, label: label || new Date(ts).toISOString(), raw: String(raw || '').slice(0, 40) });
  };

  // ① 完整年月日 + 时间
  let re = /(20\d{2})\s*[年\/\-.]\s*(\d{1,2})\s*[月\/\-.]\s*(\d{1,2})\s*日?\s*(?:[（(]?\s*(?:周|星期)[一二三四五六日天]\s*[)）]?\s*)?(?:(\d{1,2})\s*[:：]\s*(\d{2})|(\d{1,2})\s*点\s*(?:(\d{1,2})\s*分?)?)/g;
  let m;
  while ((m = re.exec(src))) {
    const h = m[4] || m[6];
    const mi = m[5] || m[7] || '0';
    const c = parseClock(h, mi);
    if (!c) continue;
    const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), c.hh, c.mm, 0, 0);
    if (Number.isNaN(d.getTime())) continue;
    pushHit(d.getTime(), `${m[1]}-${pad(m[2])}-${pad(m[3])} ${pad(c.hh)}:${pad(c.mm)}`, m[0]);
  }

  // ② 月日 + 时间（年份缺省：今年；若已过去超过 60 天视为明年）
  re = /(?<!\d)(\d{1,2})\s*月\s*(\d{1,2})\s*[日号]?\s*(?:[（(]?\s*(?:周|星期)[一二三四五六日天]\s*[)）]?\s*)?(?:(\d{1,2})\s*[:：]\s*(\d{2})|(\d{1,2})\s*点\s*(?:(\d{1,2})\s*分?)?)/g;
  while ((m = re.exec(src))) {
    // 前文紧挨年份的已被 ① 处理，跳过
    const pre = src.slice(Math.max(0, m.index - 6), m.index);
    if (/20\d{2}\s*[年\/\-.]\s*$/.test(pre)) continue;
    const h = m[3] || m[5];
    const mi = m[4] || m[6] || '0';
    const c = parseClock(h, mi);
    if (!c) continue;
    const y0 = new Date(now).getFullYear();
    let d = new Date(y0, Number(m[1]) - 1, Number(m[2]), c.hh, c.mm, 0, 0);
    if (Number.isNaN(d.getTime())) continue;
    if (d.getTime() < now - 60 * DAY) d = new Date(y0 + 1, Number(m[1]) - 1, Number(m[2]), c.hh, c.mm, 0, 0);
    pushHit(d.getTime(), `${d.getFullYear()}-${pad(m[1])}-${pad(m[2])} ${pad(c.hh)}:${pad(c.mm)}`, m[0]);
  }

  // ③ 相对日：今天/今晚/明天/明晚/后天 + 时间
  re = /(今天|今晚|今日|明天|明日|明晚|后天)\s*(?:上午|下午|中午|晚上|早上)?\s*(\d{1,2})\s*[:：]\s*(\d{2})/g;
  while ((m = re.exec(src))) {
    const base = new Date(now);
    base.setHours(0, 0, 0, 0);
    let off = 0;
    if (/明/.test(m[1])) off = 1;
    else if (/后/.test(m[1])) off = 2;
    let hh = Number(m[2]);
    if (/(下午|晚上|今晚|明晚|中午)/.test(m[1]) && hh < 12) hh += 12;
    const d = new Date(base.getTime() + off * DAY + hh * 3600 * 1000 + Number(m[3]) * 60 * 1000);
    pushHit(d.getTime(), `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(hh)}:${pad(m[3])}`, m[0]);
  }

  // ④ 相对日 + N点
  re = /(今天|今晚|今日|明天|明日|明晚|后天)\s*(?:上午|下午|中午|晚上|早上)?\s*(\d{1,2})\s*点/g;
  while ((m = re.exec(src))) {
    const base = new Date(now);
    base.setHours(0, 0, 0, 0);
    let off = 0;
    if (/明/.test(m[1])) off = 1;
    else if (/后/.test(m[1])) off = 2;
    let hh = Number(m[2]);
    if (/(下午|晚上|今晚|明晚|中午)/.test(m[1]) && hh < 12) hh += 12;
    const d = new Date(base.getTime() + off * DAY + hh * 3600 * 1000);
    pushHit(d.getTime(), `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(hh)}:00`, m[0]);
  }

  // 过滤明显无效的时间点：过去超过 1 天的（旧博文里的历史时间）丢掉
  const valid = hits.filter((h) => h.ts >= now - DAY);
  if (!valid.length) return null;
  valid.sort((a, b) => b.ts - a.ts);
  return valid[0];
}


// ---------------------------------------------------------------------------
// 「活动时间段」识别（上新/预售是时间段，不是时间点）
//   2026年12月25日~2027年1月10日 / 2026.12.25-2027.1.10 / 12月25日-1月10日
//   2026年12月25日 至 1月10日 / 12/25~1/10（不识别带冒号的时刻区间，避免把 12:00-12:30 当时段）
// 返回 { startDate:'YYYY-MM-DD', endDate:'YYYY-MM-DD', startTs, endTs, startLabel, endLabel, raw }
// startTs/endTs 为北京时间当日 00:00 的时间戳；endDate 含当天。
// ---------------------------------------------------------------------------
const BJ_OFFSET = 8 * 3600 * 1000;

function bjMidnight(y, m, d) {
  return Date.UTC(y, m - 1, d) - BJ_OFFSET;
}

function ymd(ts) {
  return new Date(ts + BJ_OFFSET).toISOString().slice(0, 10);
}

function rangeHit(y1, m1, d1, y2, m2, d2, raw) {
  if (m1 < 1 || m1 > 12 || d1 < 1 || d1 > 31 || m2 < 1 || m2 > 12 || d2 < 1 || d2 > 31) return null;
  const s = bjMidnight(y1, m1, d1);
  let e = bjMidnight(y2, m2, d2);
  if (Number.isNaN(s) || Number.isNaN(e)) return null;
  if (e < s) {
    // 结束日期早于开始日期：大概率跨年（如 12月25日~1月10日 但年份推错）
    e = bjMidnight(y2 + 1, m2, d2);
  }
  if (e - s > 366 * DAY) return null;
  const sd = ymd(s), ed = ymd(e);
  return {
    startDate: sd,
    endDate: ed,
    startTs: s,
    endTs: e,
    startLabel: `${y1}年${m1}月${d1}日`,
    endLabel: `${y2}年${m2}月${d2}日`,
    raw: String(raw || '').slice(0, 60),
  };
}

export function detectActivityRange(text, nowMs) {
  const now = Number.isFinite(nowMs) ? nowMs : Date.now();
  const src = String(text || '');
  if (!src) return null;
  const curY = new Date(now + BJ_OFFSET).getUTCFullYear();
  const hits = [];
  const SEP = '(?:\\s*(?:~|～|—|–|－|-|至|到)\\s*)';
  const YMD = '(20\\d{2})\\s*[年\\/\\.\\-]\\s*(\\d{1,2})\\s*[月\\/\\.\\-]\\s*(\\d{1,2})\\s*[日号]?';
  // ① 两端都带年份
  let re = new RegExp(YMD + '\\s*(?:[（(][^）)]{0,14}[）)])?' + SEP + YMD, 'g');
  let m;
  while ((m = re.exec(src))) {
    const h = rangeHit(+m[1], +m[2], +m[3], +m[4], +m[5], +m[6], m[0]);
    if (h) hits.push(Object.assign(h, { index: m.index }));
  }
  // ② 起带年份、止为 月日
  re = new RegExp(YMD + '\\s*(?:[（(][^）)]{0,14}[）)])?' + SEP + '(\\d{1,2})\\s*月\\s*(\\d{1,2})\\s*[日号]?', 'g');
  while ((m = re.exec(src))) {
    const y1 = +m[1], y2 = (+m[4] < +m[2] || (+m[4] === +m[2] && +m[5] < +m[3])) ? y1 + 1 : y1;
    const h = rangeHit(y1, +m[2], +m[3], y2, +m[4], +m[5], m[0]);
    if (h) hits.push(Object.assign(h, { index: m.index }));
  }
  // ③ 两端都是 月日（年份推断：默认今年；结束已过去 14 天以上则视为明年）
  re = new RegExp('(?<!\\d)(\\d{1,2})\\s*月\\s*(\\d{1,2})\\s*[日号]?\\s*(?:[（(][^）)]{0,14}[）)])?' + SEP + '(\\d{1,2})\\s*月\\s*(\\d{1,2})\\s*[日号]?', 'g');
  while ((m = re.exec(src))) {
    const pre = src.slice(Math.max(0, m.index - 6), m.index);
    if (/20\d{2}\s*[年\/\.\-]\s*$/.test(pre)) continue;
    const m1 = +m[1], d1 = +m[2], m2 = +m[3], d2 = +m[4];
    let y = curY;
    let h = rangeHit(y, m1, d1, y, m2, d2, m[0]);
    if (!h) continue;
    if (h.endTs < now - 14 * DAY) {
      h = rangeHit(y + 1, m1, d1, h.endTs < bjMidnight(y, m1, d1) ? y + 1 : y, m2, d2, m[0]);
      if (h) h = rangeHit(y + 1, m1, d1, y + 1, m2, d2, m[0]);
    }
    if (h) hits.push(Object.assign(h, { index: m.index }));
  }
  // ④ 纯数字斜杠：2026/12/25-2027/01/10 已被 ① 覆盖；12/25~1/10
  if (!hits.length) {
    re = /(?<!\d)(\d{1,2})\/(\d{1,2})\s*(?:~|～|—|–|至|到)\s*(\d{1,2})\/(\d{1,2})(?!\d)/g;
    while ((m = re.exec(src))) {
      const m1 = +m[1], d1 = +m[2], m2 = +m[3], d2 = +m[4];
      let y = curY;
      let h = rangeHit(y, m1, d1, y + (m2 < m1 ? 1 : 0), m2, d2, m[0]);
      if (!h) continue;
      if (h.endTs < now - 14 * DAY) h = rangeHit(y + 1, m1, d1, y + 1 + (m2 < m1 ? 1 : 0), m2, d2, m[0]);
      if (h) hits.push(Object.assign(h, { index: m.index }));
    }
  }
  if (!hits.length) return null;
  // 文案里若出现「活动时间/预售时间/开售时间」等关键词，优先取关键词之后最近的那段
  const kw = /(活动时间|活动期间|活动日期|预售时间|开售时间|贩售时间|发售时间|预约时间|上新时间|上线时间|活动周期)/g;
  let kwIdx = -1;
  let km;
  while ((km = kw.exec(src))) { kwIdx = km.index; }
  let best = null;
  if (kwIdx >= 0) {
    const after = hits.filter((h) => h.index >= kwIdx).sort((a, b) => a.index - b.index);
    if (after.length) best = after[0];
    if (!best) { const before = hits.filter((h) => h.index < kwIdx).sort((a, b) => b.index - a.index); if (before.length) best = before[0]; }
  }
  if (!best) best = hits.sort((a, b) => a.index - b.index)[0];
  const out = Object.assign({}, best);
  delete out.index;
  return out;
}

export function hasActivityRange(text, nowMs) {
  return !!detectActivityRange(text, nowMs);
}

export default { detectLatestTime, detectActivityRange, hasActivityRange };
