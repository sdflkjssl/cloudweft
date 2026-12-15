'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {QuarkPaging}=require('./quark-paging');

test('native identities survive restart without retaining provider credentials',async()=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'cloudweft-lookup-'));
 try{
  const cacheFile=path.join(root,'lookup.json');
  const account={cookie:'private-fixture',root_folder_id:'root'};
  let now=1000,calls=0;
  const options={cacheFile,clock:()=>now};
  const first=new QuarkPaging(options);
  first.request=async()=>{calls++;return {data:{list:[
   {file_name:'photos',fid:'dir1',file:false,updated_at:1000},
   {file_name:'work',fid:'dir2',file:false,updated_at:1000}
  ]},metadata:{_total:2}}};
  await first.raw('s1',account,'','root',1,100);
  first.request=async()=>{calls++;return {data:{list:[
   {file_name:'a.jpg',fid:'photo1',file:true,size:123,updated_at:1000}
  ]},metadata:{_total:1}}};
  await first.raw('s1',account,'photos','dir1',1,100);
  first.persistLookup();
  assert.equal(calls,2);
  assert.equal(fs.statSync(cacheFile).mode&0o777,0o600);
  assert.ok(!fs.readFileSync(cacheFile,'utf8').includes(account.cookie));
  const second=new QuarkPaging(options);
  second.request=async()=>{throw Error('Unexpected remote enumeration')};
  assert.equal((await second.resolve('s1',account,'photos/a.jpg')).fid,'photo1');
  second.invalidate('s1',['work/notes.md']);
  assert.equal((await second.resolve('s1',account,'photos/a.jpg')).fid,'photo1');
  second.invalidate('s1',['photos/a.jpg']);
  const third=new QuarkPaging(options);
  assert.equal(third.get(third.cache,third.key('s1',account,'photos/a.jpg'),86400000),null);
  assert.equal(third.get(third.cache,third.key('s1',{...account,cookie:'different'},'photos'),86400000),null);
  now+=86400000;
  const expired=new QuarkPaging(options);
  assert.equal(expired.cache.size,0);
  if(first.cacheTimer)clearTimeout(first.cacheTimer);
 }finally{fs.rmSync(root,{recursive:true,force:true})}
});
