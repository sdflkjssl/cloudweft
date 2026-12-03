import test from 'node:test'
import assert from 'node:assert/strict'
import {webcrypto} from 'node:crypto'
import {createSealedState,createDeviceSealedState} from './sealed-state.mjs'
test('explicit passphrase, encrypted storage, restart, namespace isolation and removal',async()=>{
 const map=new Map(),storage={getItem:k=>map.get(k),setItem:(k,v)=>map.set(k,v),removeItem:k=>map.delete(k)}
 const open=key=>createSealedState({storage,key,crypto:webcrypto})
 const original=open('sample'),value={scope:'example',secret:'private bytes',expires:123}
 await assert.rejects(original.seal('short',value))
 await original.seal('sample-passphrase',value)
 assert.ok(!map.get('sample').includes('private bytes'))
 assert.ok(open('sample').exists());assert.deepEqual(await open('sample').unseal('sample-passphrase'),value)
 await assert.rejects(open('sample').unseal('incorrect'))
 map.set('another',map.get('sample'));await assert.rejects(open('another').unseal('sample-passphrase'))
 original.remove();assert.equal(original.exists(),false)
})
test('device opt-in needs no passphrase, retains nonexportable key and supports removal',async()=>{
 const rows=new Map(),store={put:async r=>rows.set(r.id,r),all:async()=>[...rows.values()],remove:async id=>rows.delete(id)}
 const open=namespace=>createDeviceSealedState({namespace,store,crypto:webcrypto})
 await open('alpha').seal({secret:'device-local data'})
 const row=[...rows.values()][0]
 assert.equal(row.key.extractable,false)
 await assert.rejects(webcrypto.subtle.exportKey('raw',row.key))
 assert.ok(!JSON.stringify(row).includes('device-local data'))
 assert.deepEqual(await open('alpha').unseal(),{secret:'device-local data'})
 await assert.rejects(open('beta').unseal())
 await open('alpha').remove();await assert.rejects(open('alpha').unseal())
})
