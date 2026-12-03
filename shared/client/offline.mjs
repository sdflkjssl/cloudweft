/** Encrypted, scoped local persistence and ordered operation replay.
 * The caller owns authorization, operation validation, idempotency and transport.
 * Storage keys and encrypted envelope format are stable across application upgrades.
 */
const encoder=new TextEncoder(),decoder=new TextDecoder()
export function indexedOperationStore({databaseName,indexedDB=globalThis.indexedDB}={}){
  if(typeof databaseName!=='string'||!databaseName)throw Error('A storage namespace is required')
  let opening
  function open(){return opening??=new Promise((resolve,reject)=>{const req=indexedDB.open(databaseName,2);req.onupgradeneeded=()=>{if(!req.result.objectStoreNames.contains('entries'))req.result.createObjectStore('entries',{keyPath:'id'});if(!req.result.objectStoreNames.contains('cache'))req.result.createObjectStore('cache',{keyPath:'id'})};req.onsuccess=()=>resolve(req.result);req.onerror=()=>reject(req.error)})}
  async function transaction(mode,operation,table='entries'){const db=await open();return new Promise((resolve,reject)=>{const tx=db.transaction(table,mode);const r=operation(tx.objectStore(table));tx.oncomplete=()=>resolve(r.result);tx.onabort=()=>reject(tx.error||Error('队列事务中止'));tx.onerror=()=>reject(tx.error)})}
  return {all:()=>transaction('readonly',s=>s.getAll()),put:e=>transaction('readwrite',s=>s.put(e)),remove:id=>transaction('readwrite',s=>s.delete(id)),
    cacheGet:id=>transaction('readonly',s=>s.get(id),'cache'),cacheAll:()=>transaction('readonly',s=>s.getAll(),'cache'),
    cachePut:e=>transaction('readwrite',s=>s.put(e),'cache'),cacheRemove:id=>transaction('readwrite',s=>s.delete(id),'cache')}

}
export function createOfflineStore({store,databaseName,crypto=globalThis.crypto,namespace,canQueue=()=>false,operationId=body=>body.request_id,cachePolicy={},conflictStatus=error=>[403,409,412,422].includes(error?.status)?error.status:null}={}){
  if(typeof namespace!=='string'||!namespace)throw Error('A sync namespace is required')
  store??=indexedOperationStore({databaseName})
  const {ttl=3600000,maxEntries=100,maxBytes=50000000,maxText=5000000,maxRecordBytes=6000000,acceptMime=mime=>/^(application\/(?:json|geo\+json)|text\/plain)/i.test(mime),captureHeaders=response=>({etag:response.headers.get('ETag')||''}),restoreHeaders=value=>({'ETag':value.etag||'','X-CloudWeft-Offline':'1'})}=cachePolicy
  let session=null,epoch=0,working=false
  const listeners=new Set()
  const changed=()=>{for(const listener of listeners)listener()}
  const active=s=>session===s&&s.epoch===epoch
  const aad=(account,id)=>encoder.encode(JSON.stringify([namespace,account,id]))
  function clear(){++epoch;session=null;changed()}
  async function bind(account,hex){
    clear();const started=epoch
    if(!account)return
    if(typeof hex!=='string'||!/^([0-9a-f]{2}){32}$/.test(hex))throw Error('同步队列密钥无效')
    const bytes=Uint8Array.from(hex.match(/../g),v=>parseInt(v,16))
    const key=await crypto.subtle.importKey('raw',bytes,{name:'AES-GCM'},false,['encrypt','decrypt']);bytes.fill(0)
    if(started!==epoch)return
    session={account,key,epoch};changed()
  }
  async function entries(s=session){
    if(!s||!active(s))return []
    const rows=await store.all();if(!active(s))return []
    return rows.filter(e=>e.account===s.account&&e.namespace===namespace).sort((a,b)=>a.createdAt-b.createdAt||a.id.localeCompare(b.id))
  }
  async function enqueue(account,path,body){
    const s=session;if(!s||s.account!==account||!canQueue(path,body))return false
    const data=encoder.encode(JSON.stringify({path,body}));if(data.byteLength>1000000)throw Error('离线操作超过队列大小限制')
    const requestId=operationId(body);if(typeof requestId!=='string'||!requestId||requestId.length>128)return false
    const id=JSON.stringify([namespace,account,requestId]);const iv=crypto.getRandomValues(new Uint8Array(12))
    const ciphertext=await crypto.subtle.encrypt({name:'AES-GCM',iv,additionalData:aad(account,id)},s.key,data)
    if(!active(s))return false
    const rows=await entries(s);if(!active(s))return false
    const previous=rows.find(row=>row.id===id)
    if(previous){
      const value=await decode(s,previous)
      if(JSON.stringify(value)!==JSON.stringify({path,body}))throw Error('请求标识已用于另一项操作')
      return active(s)
    }
    if(rows.length>=500)throw Error('同步队列已满，请先处理待同步操作')
    await store.put({id,account,namespace,iv,ciphertext,createdAt:Date.now(),conflict:null})
    changed();return true
  }
  async function decode(s,row){
    const plaintext=await crypto.subtle.decrypt({name:'AES-GCM',iv:row.iv,additionalData:aad(s.account,row.id)},s.key,row.ciphertext)
    return JSON.parse(decoder.decode(plaintext))
  }
  async function list(includePath=false){
    const s=session;const rows=await entries(s);if(!active(s||{}))return []
    const result=[]
    for(const row of rows){
      const {id,createdAt,conflict}=row;const item={id,createdAt,conflict}
      if(includePath){try{item.path=(await decode(s,row)).path}catch{item.path=''}}
      if(!active(s))return []
      result.push(item)
    }
    return result
  }
  const cacheId=(account,url)=>JSON.stringify([namespace,account,'cache',url])
  async function cacheResponse(account,url,response){
    const s=session
    if(!store.cachePut||!s||s.account!==account||response.status!==200)return
    const text=await response.text()
    const mime=response.headers.get('Content-Type')||''
    if(!acceptMime(mime)||text.length>maxText||!active(s))return
    const id=cacheId(account,url),iv=crypto.getRandomValues(new Uint8Array(12))
    const data=encoder.encode(JSON.stringify({...captureHeaders(response),body:text,mime}))
    if(data.byteLength>maxRecordBytes||data.byteLength+16>maxBytes)return
    const ciphertext=await crypto.subtle.encrypt({name:'AES-GCM',iv,additionalData:aad(account,id)},s.key,data)
    if(!active(s))return
    const rows=(await store.cacheAll()).filter(r=>r.namespace===namespace&&r.account===account&&r.id!==id).sort((a,b)=>a.createdAt-b.createdAt)
    let total=rows.reduce((n,r)=>n+r.ciphertext.byteLength,0)+ciphertext.byteLength
    while(rows.length>=maxEntries||total>maxBytes){const row=rows.shift();if(!row)break;total-=row.ciphertext.byteLength;await store.cacheRemove(row.id)}
    if(active(s))await store.cachePut({id,account,namespace,iv,ciphertext,createdAt:Date.now()})
  }
  async function readResponse(account,url,{maxAge=ttl}={}){
    const s=session;if(!store.cacheGet||!s||s.account!==account)return null
    const row=await store.cacheGet(cacheId(account,url))
    if(!row||!active(s)||Date.now()-row.createdAt>maxAge)return null
    try{
      const value=await decode(s,row);if(!active(s))return null
      return new Response(value.body,{status:200,headers:{'Content-Type':value.mime,...restoreHeaders(value),'Cache-Control':'no-store'}})
    }catch{return null}
  }
  async function discard(id){const s=session;const rows=await entries(s);if(s&&active(s)&&rows.some(row=>row.id===id)){await store.remove(id);changed()}}
  async function replay({verify,send,retryId}={}){
    const s=session;if(!s||working)return
    working=true;changed()
    try{
      // Fresh server identity check, then every mutation has an explicit account binding.
      if(await verify()!==s.account||!active(s))return
      for(const row of await entries(s)){
        if(!active(s)||row.conflict&&row.id!==retryId)break
        let item
        try{item=await decode(s,row)}catch{await store.put({...row,conflict:'unreadable'});break}
        if(!active(s)||!canQueue(item.path,item.body))break
        try{await send(item.path,item.body,s.account)}catch(e){
          if(!active(s))break
          const conflict=conflictStatus(e);if(conflict!==null&&conflict!==undefined)await store.put({...row,conflict})
          break
        }
        // An acknowledged idempotent command may be removed even if logout occurred during transport.
        await store.remove(row.id);changed()
      }
    }finally{working=false;changed()}
  }
  return {bind,clear,enqueue,list,discard,replay,cacheResponse,readResponse,idFor:(account,requestId)=>JSON.stringify([namespace,account,requestId]),subscribe:fn=>{listeners.add(fn);return()=>listeners.delete(fn)},get busy(){return working}}
}
