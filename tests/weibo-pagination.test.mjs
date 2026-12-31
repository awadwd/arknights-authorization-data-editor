import test from 'node:test';
import assert from 'node:assert/strict';
import {onRequestGet as list} from '../functions/api/weibo/list.js';
import {onRequestGet as post} from '../functions/api/weibo/post.js';
const posts = Array.from({length:31},(_,i)=>({mid:String(i+1),text:'博文 '+(i+1),createdAt:Date.now()-i*1000,pics:[]}));
function storage() {
  let reads=0, writes=0;
  return {env:{AUTH_STORE:{get:async()=>{reads++;return JSON.stringify({posts,carousel:[]});},
    put:async()=>{writes++;}}}, counts:()=>({reads,writes})};
}
test('分页、筛选与单篇各读取一次', async()=>{
  const s=storage();
  const get=async (fn,path)=> (await fn({request:new Request('https://example.test/'+path),env:s.env})).json();
  const a=await get(list,'list?limit=12'), b=await get(list,'list?offset=12&limit=12');
  assert.equal(a.posts.length,12); assert.equal(a.nextOffset,12);
  assert.equal(b.posts.length,12); assert.notEqual(a.posts[0].mid,b.posts[0].mid);
  const filtered=await get(list,'list?q='+encodeURIComponent('博文 31'));
  assert.equal(filtered.total,1);
  assert.equal((await get(post,'post?mid=31')).post.mid,'31');
  assert.deepEqual(s.counts(),{reads:1,writes:0});
});
test('读取失败返回可重试错误',async()=>{
  const r=await list({request:new Request('https://example.test/list'),env:{}});
  assert.equal(r.status,503);
});
