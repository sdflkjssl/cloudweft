/** Opt-in passphrase-protected local state. No authentication semantics.
 * The consumer supplies identity and expiry policy, and must independently
 * authorize every operation sent to its server.
 */
import {indexedOperationStore} from './offline.mjs'
const encoder=new TextEncoder(),decoder=new TextDecoder()
const ITERATIONS=600000
const hex=bytes=>Array.from(new Uint8Array(bytes),b=>b.toString(16).padStart(2,'0')).join('')
function bytes(value,length){
 if(typeof value!=='string'||value.length!==length*2||!/^([a-f0-9]{2})+$/.test(value))throw Error('Invalid sealed state')
 return Uint8Array.from(value.match(/../g),v=>parseInt(v,16))
}
async function derive(crypto,passphrase,salt){
 const input=encoder.encode(passphrase)
 try{
  const material=await crypto.subtle.importKey('raw',input,'PBKDF2',false,['deriveKey'])
  return await crypto.subtle.deriveKey({name:'PBKDF2',hash:'SHA-256',salt,iterations:ITERATIONS},material,{name:'AES-GCM',length:256},false,['encrypt','decrypt'])
 }finally{input.fill(0)}
}
export function createSealedState({storage=globalThis.localStorage,key,crypto=globalThis.crypto,minLength=8}={}){
 if(typeof key!=='string'||!key||!storage)throw Error('Local storage namespace required')
 const aad=encoder.encode(JSON.stringify(['cloudweft-sealed-state',1,key]))
 function exists(){try{return !!storage.getItem(key)}catch{return false}}
 function remove(){storage.removeItem(key)}
 async function seal(passphrase,value){
  if(typeof passphrase!=='string'||passphrase.length<minLength||passphrase.length>256)throw Error('Use a longer local passphrase')
  const data=encoder.encode(JSON.stringify(value))
  if(data.length>65536)throw Error('Sealed state exceeds size limit')
  const salt=crypto.getRandomValues(new Uint8Array(16)),iv=crypto.getRandomValues(new Uint8Array(12))
  try{
   const secret=await derive(crypto,passphrase,salt)
   const ciphertext=await crypto.subtle.encrypt({name:'AES-GCM',iv,additionalData:aad},secret,data)
   storage.setItem(key,JSON.stringify({v:1,salt:hex(salt),iv:hex(iv),ciphertext:hex(ciphertext)}))
  }finally{data.fill(0)}
 }
 async function unseal(passphrase){
  if(typeof passphrase!=='string'||!passphrase||passphrase.length>256)throw Error('Invalid local passphrase')
  const raw=storage.getItem(key)
  if(!raw||raw.length>140000)throw Error('Local state unavailable')
  const row=JSON.parse(raw)
  if(row.v!==1||typeof row.ciphertext!=='string'||row.ciphertext.length%2||row.ciphertext.length<32||row.ciphertext.length>131104)throw Error('Invalid sealed state')
  const salt=bytes(row.salt,16),iv=bytes(row.iv,12),ciphertext=bytes(row.ciphertext,row.ciphertext.length/2)
  const secret=await derive(crypto,passphrase,salt)
  const plaintext=new Uint8Array(await crypto.subtle.decrypt({name:'AES-GCM',iv,additionalData:aad},secret,ciphertext))
  try{return JSON.parse(decoder.decode(plaintext))}
  finally{plaintext.fill(0)}
 }
 return {exists,seal,unseal,remove}
}

/** Device-local opt-in state: the browser retains a non-exportable key.
 * This protects stored bytes, but does not protect an unlocked browser profile
 * from someone who has access to that profile. No passphrase is required.
 */
export function createDeviceSealedState({namespace,store,crypto=globalThis.crypto}={}){
 if(typeof namespace!=='string'||!namespace)throw Error('Local state namespace required')
 store??=indexedOperationStore({databaseName:'cloudweft-device-state'})
 const id=JSON.stringify(['device-state',namespace]),aad=encoder.encode(id)
 async function seal(value){
  const data=encoder.encode(JSON.stringify(value))
  if(data.length>65536)throw Error('Sealed state exceeds size limit')
  const key=await crypto.subtle.generateKey({name:'AES-GCM',length:256},false,['encrypt','decrypt'])
  const iv=crypto.getRandomValues(new Uint8Array(12))
  try{
   const ciphertext=await crypto.subtle.encrypt({name:'AES-GCM',iv,additionalData:aad},key,data)
   await store.put({id,key,iv,ciphertext})
  }finally{data.fill(0)}
 }
 async function unseal(){
  const row=(await store.all()).find(item=>item.id===id)
  if(!row||row.key?.extractable!==false)throw Error('Local device state unavailable')
  const plaintext=new Uint8Array(await crypto.subtle.decrypt({name:'AES-GCM',iv:row.iv,additionalData:aad},row.key,row.ciphertext))
  try{return JSON.parse(decoder.decode(plaintext))}finally{plaintext.fill(0)}
 }
 return {seal,unseal,remove:()=>store.remove(id)}
}
