'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {Readable}=require('node:stream');
const {versionFor,checkPrecondition,MutationLocks,atomicJSON,snapshot}=require('./sync-policy');

test('conditional create and base-version checks',()=>{
  assert.equal(checkPrecondition({'if-none-match':'*'},null),0);
  assert.equal(checkPrecondition({'if-none-match':'*'},'v1'),412);
  assert.equal(checkPrecondition({'x-cloudweft-base-version':'v1'},'v1'),0);
  assert.equal(checkPrecondition({'x-cloudweft-base-version':'v1'},'v2'),412);
  assert.equal(checkPrecondition({'x-cloudweft-base-version':'v1'},null),412);
  assert.equal(checkPrecondition({'x-cloudweft-base-version':''},'v1'),412);
  assert.equal(checkPrecondition({'x-cloudweft-base-version':'tag'},'"tag"'),0);
  assert.equal(checkPrecondition({'x-cloudweft-base-version':'"tag"'},'"tag"'),0);
  assert.equal(checkPrecondition({'x-cloudweft-base-version':'tag'},'W/"tag"'),412);
  assert.equal(checkPrecondition({'x-cloudweft-base-version':'"other"'},'"tag"'),412);
  assert.notEqual(versionFor('','date','1'),versionFor('','date','2'));
});
test('serialized mutations',async()=>{
  const lock=new MutationLocks();
  const release=await lock.acquire('/storage');
  let entered=false;
  const second=lock.acquire('/storage').then(done=>{entered=true;done();});
  await Promise.resolve();assert.equal(entered,false);
  release();await second;assert.equal(entered,true);
});
test('durable snapshot and metadata publication',async()=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'cw-policy-'));
  try {
    const metadata=path.join(root,'state.json');
    atomicJSON(metadata,{v:1});atomicJSON(metadata,{v:2});
    assert.equal(JSON.parse(fs.readFileSync(metadata)).v,2);
    const file=await snapshot(root,'identity','v1',async()=>Readable.from(['old content']));
    assert.equal(fs.readFileSync(file,'utf8'),'old content');
    assert.equal(JSON.parse(fs.readFileSync(file.replace(/\.data$/,'.json'))).version,'v1');
  } finally {fs.rmSync(root,{recursive:true,force:true});}
});
