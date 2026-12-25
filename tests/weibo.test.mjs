// 微博存档 / 时间识别 / 推送窗口 自测（node tests/weibo.test.mjs）
import assert from 'node:assert/strict';
import { detectLatestTime } from '../functions/api/_lib/weiboTime.js';
import { mergeWeibo, readWeibo, writeWeibo, pruneWeibo, CAROUSEL_TTL_MS } from '../functions/api/_lib/weiboStore.js';
import { tickWeiboPush } from '../functions/api/_lib/weiboPush.js';

const H = 3600 * 1000;
const mem = new Map();
const env = { AUTH_STORE: { get: async (k) => (mem.has(k) ? mem.get(k) : null), put: async (k, v) => { mem.set(k, v); } } };

// --- 时间识别 ---
const now = Date.parse('2026-12-25T10:00:00+08:00');
let r = detectLatestTime('【上新】12月26日 10:00 和 12月27日 20:00 两场直播，另有 12月26日 12:00 开售', now);
assert.equal(r.label, '2026-12-27 20:00');
r = detectLatestTime('2026年12月28日 19:30 开启', now);
assert.equal(r.label, '2026-12-28 19:30');
r = detectLatestTime('今天 20:00 见', now);
assert.equal(r.label, '2026-12-25 20:00');
r = detectLatestTime('2025年1月1日 10:00 的旧公告', now);
assert.equal(r, null);
console.log('detectLatestTime ok');

// --- 合并 / 去重 / 过期清理 ---
const t0 = now;
let { store, stats } = await mergeWeibo(env, {
  carousel: [{ id: 'wb-1', imageUrl: 'https://wx1.sinaimg.cn/large/a.jpg', title: '图1' }, { id: 'wb-2', imageUrl: 'https://wx1.sinaimg.cn/large/b.jpg' }],
  posts: [
    { mid: 'm1', mblogid: 'Mb1', text: '【上新】12月27日 20:00 开售', pics: ['https://wx1.sinaimg.cn/large/p1.jpg'], createdAt: t0 - 2 * H },
    { mid: 'm2', mblogid: 'Mb2', text: '普通日常博文', createdAt: t0 - 3 * H, isTop: true },
  ],
}, t0);
assert.equal(stats.carouselAdded, 2);
assert.equal(stats.postsAdded, 2);
assert.equal(store.posts.find((p) => p.mid === 'm1').targetTime, Date.parse('2026-12-27T20:00:00+08:00'));
assert.equal(store.posts.find((p) => p.mid === 'm2').isTop, true);
// 再合并同样快照：不重复
({ stats } = await mergeWeibo(env, { carousel: [{ id: 'wb-1', imageUrl: 'https://wx1.sinaimg.cn/large/a.jpg' }], posts: [{ mid: 'm1', text: '【上新】12月27日 20:00 开售' }] }, t0 + 1000));
assert.equal(stats.carouselAdded, 0);
assert.equal(stats.postsAdded, 0);
// 只保留 wb-1：wb-2 仍存在（未过期，只是本次没出现）
store = await readWeibo(env);
assert.equal(store.carousel.length, 2);
// 60 天后：wb-2 的 lastSeenAt 还是 t0 → 被清掉
const later = t0 + CAROUSEL_TTL_MS + 60 * 1000;
assert.equal(pruneWeibo(store, later), true);
assert.equal(store.carousel.length, 0); // wb-1 在 t0+1s 更新过，但也超过 60 天（差值刚好 60 天+58s）
console.log('merge/prune ok');

// --- 只保留置顶 / 【上新】 / 手动添加 ---
{
  const mem2 = new Map();
  const env2 = { AUTH_STORE: { get: async (k) => (mem2.has(k) ? mem2.get(k) : null), put: async (k, v) => { mem2.set(k, v); } } };
  let r2 = await mergeWeibo(env2, {
    carousel: [],
    posts: [
      { mid: 'p1', text: '【上新】新活动', createdAt: t0 - 1000 },
      { mid: 'p2', text: '日常营业博文（不该入库）', createdAt: t0 - 2000 },
      { mid: 'p3', text: '置顶的公告', createdAt: t0 - 3000, isTop: true },
      { mid: 'p4', text: '手动点选添加的', createdAt: t0 - 4000, manual: true },
    ],
  }, t0);
  assert.equal(r2.stats.postsAdded, 3, '只入库 置顶/上新/手动 三条');
  assert.deepEqual(r2.store.posts.map((p) => p.mid).sort(), ['p1', 'p3', 'p4']);
  // 存量里混进来的日常博文会被清掉
  const raw = JSON.parse(mem2.get('weibo:home'));
  raw.posts.push({ mid: 'old', text: '旧日常博文', createdAt: t0, isTop: false, isNew: false });
  mem2.set('weibo:home', JSON.stringify(raw));
  const st2 = await readWeibo(env2);
  pruneWeibo(st2, t0 + 10);
  assert.equal(st2.posts.some((p) => p.mid === 'old'), false, '存量日常博文被清理');
  console.log('keep-filter ok');
}

// --- 推送窗口 ---
const calls = [];
globalThis.fetch = async (url, init) => {
  const body = JSON.parse(init.body);
  calls.push(body);
  return { ok: true, status: 200, text: async () => JSON.stringify({ code: 200, msg: 'ok' }) };
};
mem.clear();
process.env.PUSHPLUS_TOKEN = 'test-token';
env.PUSHPLUS_TOKEN = 'test-token';
const target = Date.parse('2026-12-27T20:00:00+08:00');
await mergeWeibo(env, { carousel: [], posts: [{ mid: 'm9', mblogid: 'Mb9', text: '【上新】12月27日 20:00 开售', createdAt: target - 30 * H }] }, target - 30 * H);
let pr = await tickWeiboPush(env, target - 13 * H, { force: true });
assert.equal(pr.sent, 0, '窗口外不推');
pr = await tickWeiboPush(env, target - 11 * H, { force: true });
assert.equal(pr.sent, 1, '前12h推一次');
assert.match(calls[0].title, /12 小时后/);
pr = await tickWeiboPush(env, target - 10 * H, { force: true });
assert.equal(pr.sent, 0, '同阶段不重复');
pr = await tickWeiboPush(env, target + 1 * H, { force: true });
assert.equal(pr.sent, 1, '到点推一次');
pr = await tickWeiboPush(env, target + 13 * H, { force: true });
assert.equal(pr.sent, 1, '过12h推一次');
assert.match(calls[2].title, /已过 12 小时/);
const st = await readWeibo(env);
assert.equal(st.posts.find((p) => p.mid === 'm9').notified.after, true);
console.log('push windows ok, total calls =', calls.length);
console.log('ALL WEIBO TESTS PASSED');
