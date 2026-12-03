import test from 'node:test'
import assert from 'node:assert/strict'
import {webcrypto} from 'node:crypto'
import {createSealedState} from './sealed-state.mjs'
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
