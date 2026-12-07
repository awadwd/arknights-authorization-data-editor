// GET /api/box-data/manifest
//
// 作用：让小程序端用极小代价判断「有没有更新、哪些盒号变了」。
// 只返回每个盒号的短指纹哈希（不返回完整数据），客户端与本地索引比对后，
// 再去 /api/box-data/records 拉变化的记录。
//
// 体积参考：93 个盒号 ≈ 3KB；即使增长到 1000 个盒号也只有约 30KB，
// 相比整包 Box_Id.json（约 158KB 且上游未压缩）是数量级的下降。
//
// 查询参数：
//   ?light=1  只返回版本号与条数，用于「有没有更新」的极速判断
//
// 千岛第三方市价（Price_Meta.json）单独暴露两个字段：
//   priceUpdatedAt  整轮核对时间
//   pricesVersion   价格表指纹（价格没变、只是核对时间变了时，客户端不必重拉整表）
// 客户端以前直接去 jsDelivr 拉这个文件，会被 @main 的 12 小时 CDN 缓存卡住，
// 走这里只受 5 分钟缓存控制。
//
// ── 2026-12-07 性能改造（we分析：请求处理耗时 639ms / 错误率 3.89%）────────────
// 原来这里有两个问题：
//   ① loadBoxData() 与 loadPriceMeta() 是顺序 await：先跨境拉 158KB 的 Box_Id.json，
//      拿到之后才开始拉 Price_Meta.json，等于两次 RTT 串起来；
//   ② 结果只存在模块变量里，isolate 一换就没了，冷实例每个请求都要回源。
// 现在：两个上游 Promise.all 并行；整份响应再写一层节点级边缘缓存（caches.default），
// 命中时 5~20ms 返回，小程序侧看到的「请求处理耗时」直接掉一个数量级。

import { loadBoxData, loadPriceMeta, sendJson, corsHeaders } from '../_lib/boxData.js';
import { edgeGet, edgePut } from '../_lib/edgeCache.js';

// 边缘缓存时长。数据 5 分钟才会变（loadBoxData 的 TTL），这里留 60s 足够新，
// 又足以把绝大多数冷请求挡在缓存里。light 与 full 分开缓存。
const EDGE_TTL_LIGHT = 60;
const EDGE_TTL_FULL = 60;

export async function onRequest(context) {
  const { request } = context;
  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: corsHeaders() });
  }

  const url = new URL(request.url);
  const light = url.searchParams.get('light') === '1';

  // ① 节点级边缘缓存：跨 isolate 生效，命中就不回源
  const cacheKey = light ? 'box-manifest-light' : 'box-manifest-full';
  const cached = await edgeGet(cacheKey);
  if (cached) return cached;

  // ② 并行取两个上游（原来是串行，白白多一个跨境 RTT）
  const pair = await Promise.all([
    loadBoxData(),
    // 千岛价元数据失败不能影响主流程：拿不到就是 null，客户端会自己兜底
    loadPriceMeta().catch(() => null)
  ]);
  const data = pair[0];
  const priceMeta = pair[1];

  if (!data) {
    return sendJson(
      {
        ok: false,
        error: 'upstream_unavailable',
        message: '上游数据源暂时不可用，请改用完整包下载'
      },
      503,
      0
    );
  }

  const priceFields = {
    priceUpdatedAt: priceMeta ? priceMeta.at : null,
    pricesVersion: priceMeta ? priceMeta.version : null,
    priceBoxes: priceMeta ? priceMeta.boxes : 0
  };

  const res = light
    ? sendJson(
        { ok: true, version: data.version, count: data.count, generatedAt: data.generatedAt, ...priceFields },
        200,
        EDGE_TTL_LIGHT
      )
    : sendJson(
        {
          ok: true,
          version: data.version,
          count: data.count,
          generatedAt: data.generatedAt,
          ...priceFields,
          items: data.items
        },
        200,
        EDGE_TTL_FULL
      );

  await edgePut(context, cacheKey, res, light ? EDGE_TTL_LIGHT : EDGE_TTL_FULL);
  return res;
}
