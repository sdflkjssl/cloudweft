import test from 'node:test'
import assert from 'node:assert/strict'
import {webcrypto} from 'node:crypto'
import {createOfflineStore} from './offline.mjs'

function memoryStore(){
 const entries=new Map(),cache=new Map()
 return {entries,cache,all:async()=>[...entries.values()],put:async e=>entries.set(e.id,e),remove:async id=>entries.delete(id),
 cacheAll:async()=>[...cache.values()],cacheGet:async id=>cache.get(id),cachePut:async e=>cache.set(e.id,e),cacheRemove:async id=>cache.delete(id)}
}

test('arbitrary consumer commands, opaque scopes, identity verification and conflict replay',async()=>{
 const store=memoryStore(),key='ab'.repeat(32)
 const make=()=>createOfflineStore({store,crypto:webcrypto,namespace:'sample',canQueue:(path,body)=>path==='put'&&typeof body?.nonce==='string',operationId:body=>body.nonce,conflictStatus:e=>e.status===412?'version':null})
 const q=make(),body={nonce:'n1',value:'private'}
 await q.bind('scopeA',key)
 assert.equal(await q.enqueue('scopeA','unknown',body),false)
 assert.equal(await q.enqueue('scopeA','put',body),true)
 assert.equal(await q.enqueue('scopeA','put',body),true)
 assert.equal(store.entries.size,1)
 assert.ok(!JSON.stringify([...store.entries.values()]).includes('private'))
 await assert.rejects(()=>q.enqueue('scopeA','put',{...body,value:'different'}))
 q.clear()
 const reopened=make();await reopened.bind('scopeB',key)
 assert.deepEqual(await reopened.list(),[])
 await reopened.bind('scopeA',key)
 await reopened.replay({verify:async()=>'scopeB',send:async()=>assert.fail('wrong scope')})
 await reopened.replay({verify:async()=>'scopeA',send:async()=>{throw Object.assign(Error('version changed'),{status:412})}})
 const [pending]=await reopened.list()
 assert.equal(pending.conflict,'version')
 await reopened.replay({verify:async()=>'scopeA',send:async()=>assert.fail('conflict needs confirmation')})
 await reopened.replay({verify:async()=>'scopeA',retryId:pending.id,send:async(route,value,scope)=>{assert.equal(route,'put');assert.deepEqual(value,body);assert.equal(scope,'scopeA')}})
 assert.equal(store.entries.size,0)
})
test('persistent pinned binary content, shared pin groups, capacity and scoped clearing',async()=>{
 const store=memoryStore(),key='ad'.repeat(32)
 const q=createOfflineStore({store,crypto:webcrypto,namespace:'pins',cachePolicy:{maxEntries:2,ttl:0,acceptMime:()=>true}})
 const response=()=>new Response(Uint8Array.of(0,255,13,128),{headers:{'Content-Type':'application/octet-stream'}})
 await q.bind('a',key)
 assert.equal(await q.cacheResponse('a','file',response(),{pin:'one'}),true)
 assert.equal(await q.cacheResponse('a','file',response(),{pin:'two'}),true)
 assert.equal(await q.cacheResponse('a','other',response(),{pin:'two'}),true)
 for(const row of store.cache.values())row.createdAt=1
 assert.deepEqual([...new Uint8Array(await (await q.readResponse('a','file')).arrayBuffer())],[0,255,13,128])
 assert.equal(await q.cacheResponse('a','third',response()),false)
 assert.equal((await q.cacheSummary('a')).count,2)
 await q.clearCache('a',{pin:'one'})
 assert.ok(await q.readResponse('a','file'))
 await q.bind('b',key)
 assert.equal((await q.cacheSummary('b')).count,0)
 await q.clearCache('b')
 await q.bind('a',key)
 assert.equal((await q.cacheSummary('a')).count,2)
 await q.clearCache('a',{pin:'two'})
 assert.equal((await q.cacheSummary('a')).count,0)
})
test('cache inventory and quota checks never read the complete encrypted payload collection',async()=>{
 const store=memoryStore(),key='ac'.repeat(32)
 store.cacheMetadata=async()=>[...store.cache.values()].map(({ciphertext,...r})=>({...r,bytes:ciphertext.byteLength}))
 store.cacheAll=async()=>assert.fail('unexpected full ciphertext scan')
 const q=createOfflineStore({store,crypto:webcrypto,namespace:'inventory',cachePolicy:{maxBytes:1024*1024,acceptMime:()=>true}})
 await q.bind('a',key)
 assert.equal(await q.cacheResponse('a','https://example.invalid/song',new Response(Uint8Array.of(1,2,3)),{pin:'folder'}),true)
 const [row]=await q.cacheInventory('a')
 assert.equal(row.url,'https://example.invalid/song')
 assert.deepEqual(row.pins,['folder']);assert.ok(row.bytes>3)
 assert.equal((await q.cacheSummary('a')).bytes,row.bytes)
 assert.deepEqual(await q.cacheInventory('b'),[])
 await q.clearCache('a',{pin:'folder'});assert.deepEqual(await q.cacheInventory('a'),[])
})

test('cache headers and access policy belong to the consumer',async()=>{
 const store=memoryStore(),key='ac'.repeat(32)
 const q=createOfflineStore({store,crypto:webcrypto,namespace:'another-app',cachePolicy:{captureHeaders:r=>({version:r.headers.get('X-Test-Version')}),restoreHeaders:v=>({'X-Test-Version':v.version})}})
 await q.bind('a',key)
 await q.cacheResponse('a','item',new Response('{"data":1}',{headers:{'Content-Type':'application/json','X-Test-Version':'9'}}))
 const response=await q.readResponse('a','item')
 assert.equal(response.headers.get('X-Test-Version'),'9');assert.deepEqual(await response.json(),{data:1})
 assert.equal(await q.readResponse('b','item'),null)
 await q.bind('b',key);assert.equal(await q.readResponse('b','item'),null)
 assert.equal(await q.enqueue('b','put',{request_id:'1'}),false)
})
