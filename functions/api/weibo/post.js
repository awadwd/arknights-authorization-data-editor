import {readWeiboPageSnapshot, normalizePassLinks} from '../_lib/weiboStore.js';
const headers = {'Content-Type':'application/json; charset=utf-8',
  'Access-Control-Allow-Origin':'*', 'Cache-Control':'no-store'};
export async function onRequestGet({request, env}) {
  const mid = new URL(request.url).searchParams.get('mid') || '';
  if (!mid) return new Response(JSON.stringify({ok:false}), {status:400,headers});
  const store = await readWeiboPageSnapshot(env).catch(() => null);
  if (!store) return new Response(JSON.stringify({ok:false,error:'storage_unavailable'}), {status:503,headers});
  const p = store.posts.find(p => String(p.mid) === mid || String(p.mblogid || '') === mid);
  return new Response(JSON.stringify(p ? {ok:true, post:{...p,passLinks:normalizePassLinks(p)}} :
    {ok:false}), {status:p ? 200 : 404,headers});
}
