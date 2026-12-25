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

export default { detectLatestTime };
