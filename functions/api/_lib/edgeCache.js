// 边缘缓存小工具（Cloudflare Pages Functions / Workers 运行时）
//
// 为什么需要它：Functions 里的模块级变量（`let _cache`）只在「同一个 isolate」内有效。
// Cloudflare 每个边缘节点会随时新建 / 回收 isolate，冷实例一多，模块缓存命中率就很低，
// 每次都要回源 raw.githubusercontent（跨境 300~1500ms），客户端侧看到的就是
// 「请求处理耗时 600ms+」这种指标。
//
// caches.default 是节点级的共享缓存，跨 isolate 生效：
//   命中 → 直接返回已序列化的 Response，通常 5~20ms；
//   未命中 → 由第一个请求回源并写入。
//
// 三处细节：
//   1. 缓存 key 用「内部合成的 URL」，不要拿原始 request 当 key —— 否则 querystring
//      里的时间戳 / 随机数会让命中率归零。
//   2. put 前 clone()：同一个 Response body 只能被读一次。
//   3. 本地 `wrangler pages dev` 或非 Workers 环境可能没有 caches，全部 try/catch 兜底，
//      拿不到就当没有缓存，绝不影响主流程。

export function edgeCacheReady() {
  try {
    return typeof caches !== 'undefined' && !!caches.default;
  } catch (e) {
    return false;
  }
}

/**
 * 读边缘缓存
 * @param {string} key 逻辑 key（内部会补成完整 URL）
 * @returns {Promise<Response|null>}
 */
export async function edgeGet(key) {
  if (!edgeCacheReady()) return null;
  try {
    const req = new Request('https://edge-cache.internal/' + encodeURIComponent(key), { method: 'GET' });
    const hit = await caches.default.match(req);
    return hit || null;
  } catch (e) {
    return null;
  }
}

/**
 * 写边缘缓存
 * @param {object} context Functions 的 context（有 waitUntil 就异步写，不阻塞响应）
 * @param {string} key 逻辑 key
 * @param {Response} res 要缓存的响应（必须是 public 可缓存的）
 * @param {number} ttlSec 秒
 */
export async function edgePut(context, key, res, ttlSec) {
  if (!edgeCacheReady()) return;
  try {
    const req = new Request('https://edge-cache.internal/' + encodeURIComponent(key), { method: 'GET' });
    const clone = res.clone();
    // 缓存时长以写入时的 ttl 为准（响应头里也带一份，方便浏览器 / 小程序 HTTP 缓存复用）
    const put = caches.default.put(req, clone);
    if (context && typeof context.waitUntil === 'function') {
      context.waitUntil(put.catch(() => {}));
    } else {
      await put.catch(() => {});
    }
  } catch (e) {
    // ignore
  }
}

/** 给响应补一条 Cache-Control（已存在就不覆盖） */
export function withCacheControl(res, ttlSec) {
  try {
    if (!res || !res.headers) return res;
    if (res.headers.get('Cache-Control')) return res;
    const h = new Headers(res.headers);
    h.set('Cache-Control', 'public, max-age=' + ttlSec + ', stale-while-revalidate=' + ttlSec * 10);
    return new Response(res.body, { status: res.status, headers: h });
  } catch (e) {
    return res;
  }
}
