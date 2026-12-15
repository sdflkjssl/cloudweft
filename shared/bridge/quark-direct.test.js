'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {QuarkPaging}=require('./quark-paging');
test('direct read only advertises a header-free, file-scoped byte response',async()=>{
 const url='https://cdn.example.test/file?signature=fixture';
 const q=new QuarkPaging({fetcher:async(u,options)=>{
  assert.equal(u,url);
  assert.deepEqual(options.headers,{Range:'bytes=0-0'});
  assert.equal(options.redirect,'error');
  return new Response(new Uint8Array([1]),{status:206,headers:{'Content-Range':'bytes 0-0/12'}});
 }});
 q.link=async()=>({url,size:12,headers:{Cookie:'private-fixture',Referer:'private-fixture'}});
 assert.deepEqual(await q.publicLink('s1','photo.jpg'),{url});
});
test('credential-only or wrong-length replies never become client URLs',async()=>{
 const q=new QuarkPaging({fetcher:async()=>new Response('denied',{status:403})});
 q.link=async()=>({url:'https://cdn.example.test/file',size:12,headers:{Cookie:'private-fixture'}});
 assert.equal(await q.publicLink('s1','photo.jpg'),null);
 q.fetcher=async()=>new Response('x',{status:206,headers:{'Content-Range':'bytes 0-0/99'}});
 assert.equal(await q.publicLink('s1','photo.jpg'),null);
 q.fetcher=async()=>new Response('xy',{status:206,headers:{'Content-Range':'bytes 0-0/12'}});
 assert.equal(await q.publicLink('s1','photo.jpg'),null);
 q.fetcher=async()=>{throw Error('network')};
 assert.equal(await q.publicLink('s1','photo.jpg'),null);
});
