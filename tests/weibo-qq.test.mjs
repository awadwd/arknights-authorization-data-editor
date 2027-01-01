// QQ 群博文推送（全量收件箱 / 顺序 / 不重不漏 / 失败重试）自测：node tests/weibo-qq.test.mjs
import assert from 'node:assert/strict';
import { mapMymblogAll, mapMymblogList } from '../functions/api/_lib/weiboCrawl.js';
import { mergeQqFeed, readQqFeed, tickQqPush } from '../functions/api/_lib/qqBot.js';

const H = 3600 * 1000;
const NOW = Date.parse('2027-01-01T12:00:00+08:00');
const mem = new Map();
const env = {
  AUTH_STORE: {
    get: async (k) => (mem.has(k) ? mem.get(k) : null),
    put: async (k, v) => { mem.set(k, v); },
    delete: async (k) => { mem.delete(k); },
  },
};
mem.set('config', JSON.stringify({
  qqBot: { enabled: true, appId: '102141580', appSecret: 's', groupOpenid: 'G1', pushNewPosts: true, pushImages: false, maxImages: 0 },
}));

// --- 抓取映射：全量收件箱收所有博文，主存档仍只保留 置顶/上新/活动 ---
const list = [
  { mid: 'm-old', mblogid: 'MbOld', text_raw: '普通的旧博文', created_at: 'Wed Dec 30 10:00:00 +0800 2026' },
  { mid: 'm-new', mblogid: 'MbNew', text_raw: '新年的第一条日常祝福', created_at: 'Fri Jan 01 00:00:00 +0800 2027' },
  { mid: 'm-hot', mblogid: 'MbHot', text_raw: '【上新】12月31日开售', created_at: 'Thu Dec 31 10:00:00 +0800 2026', isTop: true },
];
const all = mapMymblogAll(list, NOW, {}, {});
assert.equal(all.length, 3, '全部博文进入 QQ 收件箱');
assert.equal(mapMymblogList(list, NOW, {}, {}).length, 1, '主存档仍只留 上新/置顶，日常博文只进 QQ 收件箱');

// --- 收件箱：按发布时间旧→新推；已推不重发；超 36h 的旧文跳过 ---
const sent = [];
let failNext = false;
globalThis.fetch = async (url, init) => {
  const u = String(url);
  if (u.includes('getAppAccessToken')) {
    return { ok: true, status: 200, text: async () => JSON.stringify({ access_token: 'tk', expires_in: 7200 }) };
  }
  if (u.includes('/messages')) {
    if (failNext) return { ok: true, status: 200, text: async () => JSON.stringify({ code: 1, message: 'mock fail' }) };
    const body = JSON.parse(init.body);
    sent.push(body.markdown ? body.markdown.content : body.content);
    return { ok: true, status: 200, text: async () => JSON.stringify({ id: 'msg-' + sent.length }) };
  }
  if (u.includes('/files')) return { ok: true, status: 500, text: async () => '{}' };
  return { ok: false, status: 404, text: async () => '' };
};

const feedPosts = [
  { mid: 'm-old', mblogid: 'MbOld', text: '普通的旧博文', pics: [], createdAt: NOW - 50 * H, link: 'https://weibo.com/6441489862/MbOld' },
  { mid: 'm-new', mblogid: 'MbNew', text: '新年的第一条日常祝福', pics: [], createdAt: NOW - 12 * H, link: 'https://weibo.com/6441489862/MbNew' },
  { mid: 'm-new2', mblogid: 'MbNew2', text: '中午发的另一条日常', pics: [], createdAt: NOW - 1 * H, link: 'https://weibo.com/6441489862/MbNew2' },
];
let mr = await mergeQqFeed(env, feedPosts, NOW, {});
assert.equal(mr.added, 3);
let feed = await readQqFeed(env);
assert.equal(feed.posts.length, 3);

// 第一次 tick：m-old 超 36h 被跳过；m-new、m-new2 按顺序推
let r1 = await tickQqPush(env, NOW, {});
assert.equal(r1.sent, 2, '两条新博文都推');
assert.equal(r1.ok, true);
assert.equal(sent.length, 2);
assert.ok(sent[0].includes('新年的第一条日常祝福'), '先推较早发布的那条');
assert.ok(sent[1].includes('中午发的另一条日常'), '再推较新的那条');

// 再 tick 不重复
let r2 = await tickQqPush(env, NOW + 60 * 1000, {});
assert.equal(r2.sent, 0, '已推过不重复');
assert.equal(sent.length, 2);

// 失败保留待推，下次重试
await mergeQqFeed(env, [{ mid: 'm-fail', mblogid: 'MbFail', text: '会失败一次的新博文', pics: [], createdAt: NOW + 70 * 1000, link: 'https://weibo.com/6441489862/MbFail' }], NOW + 70 * 1000, {});
failNext = true;
let r3 = await tickQqPush(env, NOW + 80 * 1000, {});
assert.equal(r3.ok, false);
assert.equal(r3.sent, 0);
assert.equal(r3.pending, 1, '失败后仍留在待推队列');
failNext = false;
let r4 = await tickQqPush(env, NOW + 100 * 1000, {});
assert.equal(r4.sent, 1, '下次重试成功');
assert.equal(r4.pending, 0);

// 旧版主存档里 notified.qq=true 的博文迁移时不重复推
mem.delete('weibo:qq:feed');
const legacyStore = { posts: [{ mid: 'm-legacy', firstSeenAt: NOW - 2 * H, notified: { qq: true } }] };
await mergeQqFeed(env, [{ mid: 'm-legacy', mblogid: 'MbLegacy', text: '旧机制已推过的博文', pics: [], createdAt: NOW - 2 * H, link: 'x' }], NOW, { store: legacyStore });
const lf = await readQqFeed(env);
assert.ok(Number(lf.posts[0].pushedAt) > 0, '已推过的旧博文不重复推');
const r5 = await tickQqPush(env, NOW, {});
assert.equal(r5.sent, 0);

console.log('ALL QQ FEED TESTS PASSED');
