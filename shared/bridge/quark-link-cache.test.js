'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {QuarkPaging}=require('./quark-paging');

test('concurrent range reads share a short lived authorized file link',async()=>{
 let now=1000,cookie='fixture-a',calls=0;
 const q=new QuarkPaging({clock:()=>now,configuration:async()=>({driver:'Quark',addition:{cookie,root_folder_id:'root'}})});
 q.resolve=async()=>({fid:'file-id',size:12,directory:false});
 q.request=async()=>{calls++;return {data:[{download_url:'https://cdn.example.test/file?signature='+calls}]}};
 const [a,b]=await Promise.all([q.link('s','video.mp4'),q.link('s','video.mp4')]);
 assert.equal(calls,1);assert.equal(a.url,b.url);
 assert.equal((await q.link('s','video.mp4')).url,a.url);assert.equal(calls,1);
 cookie='fixture-b';assert.notEqual((await q.link('s','video.mp4')).url,a.url);assert.equal(calls,2);
 now+=31000;await q.link('s','video.mp4');assert.equal(calls,3);
 q.forgetLink('s','video.mp4');await q.link('s','video.mp4');assert.equal(calls,4);
 q.invalidate('s',['video.mp4']);await q.link('s','video.mp4');assert.equal(calls,5);
});
