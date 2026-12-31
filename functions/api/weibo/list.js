import {readWeiboPageSnapshot, normalizePassLinks} from '../_lib/weiboStore.js';

const headers = {'Content-Type':'application/json; charset=utf-8',
  'Access-Control-Allow-Origin':'*', 'Cache-Control':'no-store'};
export async function onRequestGet({request, env}) {
  const q = new URL(request.url).searchParams;
  const offset = Math.max(0, Math.floor(Number(q.get('offset')) || 0));
  const limit = Math.min(30, Math.max(1, Math.floor(Number(q.get('limit')) || 12)));
  const days = Math.min(120, Math.max(0, Number(q.get('days')) || 0));
  const keyword = String(q.get('q') || '').trim().toLowerCase();
  const store = await readWeiboPageSnapshot(env).catch(() => null), now = Date.now();
  if (!store) return new Response(JSON.stringify({ok:false,error:'storage_unavailable'}), {status:503,headers});
  const posts = store.posts.filter(p =>
    (!days || Number(p.createdAt) >= now-days*86400000) &&
    (!keyword || [p.text,p.label,p.targetLabel,p.actLabel].join(' ').toLowerCase().includes(keyword))
  ).sort((a,b) => {
    const rank = p => (p.isTop ? 2 : 0) + (p.targetTime > now ? 1 : 0);
    return rank(b)-rank(a) || (Number(b.createdAt)||0)-(Number(a.createdAt)||0) ||
      String(a.mid).localeCompare(String(b.mid));
  });
  const page = posts.slice(offset,offset+limit).map(p => ({...p, passLinks:normalizePassLinks(p)}));
  return new Response(JSON.stringify({ok:true, posts:page, total:posts.length,
    nextOffset:offset+page.length < posts.length ? offset+page.length : null,
    updatedAt:store.updatedAt, profile:'https://weibo.com/u/6441489862'}), {headers});
}
