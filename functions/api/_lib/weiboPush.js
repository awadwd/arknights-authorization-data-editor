// 微博博文提醒：在时间点的「前 12 小时 / 到点 / 过 12 小时」各推一次 PushPlus
// ---------------------------------------------------------------------------
// 只在对应窗口内推，过期不补发（避免脚本首次采集到旧博文时连发三条历史通知）：
//   pre   : [T-12h, T)
//   on    : [T,    T+12h)
//   after : [T+12h, T+24h)
// 同一博文同一阶段只推一次：KV 里 notified 标记 + pushAdmin 自带 dedupeKey 双保险。
// 最近一次 tick 时间存 KV `weibo:lastTick`，公开接口顺带触发时 5 分钟内不重复跑。

import { readWeibo, writeWeibo, pruneWeibo } from './weiboStore.js';
import { pushAdmin, esc } from './pushplus.js';

const HOUR = 3600 * 1000;
const TICK_KEY = 'weibo:lastTick';
const TICK_MIN_MS = 5 * 60 * 1000;

function stageOf(post, now) {
  const t = Number(post.targetTime) || 0;
  if (!t) return null;
  const flags = post.notified || {};
  if (now >= t - 12 * HOUR && now < t && !flags.pre) return 'pre';
  if (now >= t && now < t + 12 * HOUR && !flags.on) return 'on';
  if (now >= t + 12 * HOUR && now < t + 24 * HOUR && !flags.after) return 'after';
  return null;
}

function stageTitle(stage, label) {
  if (stage === 'pre') return `【12 小时后】${label}`;
  if (stage === 'on') return `【到点啦】${label}`;
  return `【已过 12 小时】${label}`;
}

export async function tickWeiboPush(env, nowMs, opts) {
  const now = Number.isFinite(nowMs) ? nowMs : Date.now();
  const o = opts || {};
  if (!o.force && env && env.AUTH_STORE) {
    try {
      const last = Number(await env.AUTH_STORE.get(TICK_KEY)) || 0;
      if (last && now - last < TICK_MIN_MS) return { ok: true, skipped: 'throttled' };
      await env.AUTH_STORE.put(TICK_KEY, String(now), { expirationTtl: 3600 });
    } catch (e) { /* ignore */ }
  }
  const store = await readWeibo(env);
  const changed0 = pruneWeibo(store, now);
  const results = [];
  let dirty = changed0;
  for (const post of store.posts) {
    const stage = stageOf(post, now);
    if (!stage) continue;
    const label = post.targetLabel || new Date(post.targetTime).toISOString();
    const snippet = String(post.text || '').replace(/\s+/g, ' ').slice(0, 120);
    const pic = (post.pics && post.pics[0]) || '';
    const content = [
      `<p><b>${esc(stageTitle(stage, label))}</b></p>`,
      `<p>${esc(snippet)}${post.text && post.text.length > 120 ? '…' : ''}</p>`,
      pic ? `<p><img src="${esc(pic)}" style="max-width:100%"/></p>` : '',
      `<p><a href="${esc(post.link)}">在微博中查看并定位到这条博文</a></p>`,
    ].join('');
    const r = await pushAdmin(env, {
      title: `明日方舟 · ${stageTitle(stage, label)}`.slice(0, 100),
      content,
      template: 'html',
      dedupeKey: `weibo:${post.mid}:${stage}`,
      kind: 'weibo-remind',
    });
    results.push({ mid: post.mid, stage, ok: !!r.ok, skipped: r.skipped || '', error: r.error || r.msg || '' });
    if (r.ok || r.skipped === 'duplicate') {
      post.notified = Object.assign({ pre: false, on: false, after: false }, post.notified, { [stage]: true });
      dirty = true;
    }
  }
  if (dirty) await writeWeibo(env, store);
  return { ok: true, checked: store.posts.length, sent: results.filter((r) => r.ok).length, results };
}
