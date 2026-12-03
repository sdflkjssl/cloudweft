import test from 'node:test'
import assert from 'node:assert/strict'
import {webcrypto,createHash} from 'node:crypto'
import {createRequire} from 'node:module'
const require=createRequire(import.meta.url)
const {install,validateManifest}=require('./shell-cache.js')
const origin='https://example.test',hash=text=>createHash('sha256').update(text).digest('hex')
const manifest=(body,script)=>({revision:hash(body+script),shell:'/neutral.html',assets:[{url:'/neutral.html',sha256:hash(body)},{url:'/asset.js?v='+hash(script),sha256:hash(script)}]})
function environment(){
 const banks=new Map(),listeners=new Map()
 const caches={keys:async()=>[...banks.keys()],delete:async name=>banks.delete(name),open:async name=>{
  if(!banks.has(name))banks.set(name,new Map())
  const data=banks.get(name)
  return {match:async key=>data.get(String(key))?.clone(),put:async(key,r)=>data.set(String(key),r.clone())}
 }}
 const scope={location:{origin},crypto:webcrypto,caches,addEventListener:(name,fn)=>listeners.set(name,fn)}
 return {scope,listeners,banks}
}
test('only same-origin exact manifest entries accepted',()=>{
 const m=manifest('a','b');assert.equal(validateManifest(m,origin).entries.size,2)
 for(const url of ['//elsewhere.test/a','https://elsewhere.test/a','/asset#fragment']){
  assert.throws(()=>validateManifest({...m,assets:[...m.assets,{url,sha256:hash('x')}]},origin))
 }
})
test('atomic shell releases, network failure fallback and no private response caching',async()=>{
 const {scope,listeners}=environment()
 let m=manifest('shell one','script one'),files=new Map([[m.shell,'shell one'],[m.assets[1].url,'script one']]),offline=false,bad=false
 scope.fetch=async(input,opts)=>{
  if(offline)throw Error('offline')
  const url=new URL(typeof input==='string'||input instanceof URL?input:input.url)
  if(url.pathname==='/manifest'){assert.equal(opts.credentials,'omit');return new Response(JSON.stringify(m),{headers:{'X-CloudWeft-Public-Asset':'1'}})}
  if(files.has(url.pathname+url.search)){assert.equal(opts.credentials,'omit');return new Response(files.get(url.pathname+url.search),{headers:{'X-CloudWeft-Public-Asset':bad?'0':'1'}})}
  return new Response('private',{status:403})
 }
 const engine=install({scope,cachePrefix:'test-shell',manifestPath:'/manifest',navigationShells:[{path:'/editor/',query:{mode:'text'},shell:'/editor-neutral.html'}]})
 m.assets.push({url:'/editor-neutral.html',sha256:hash('editor shell')})
 files.set('/editor-neutral.html','editor shell')
 await engine.warm();assert.equal((await engine.active()).revision,m.revision)
 const old=m,oldFiles=files
 m=manifest('shell two','script two');files=new Map([[m.shell,'shell two'],[m.assets[1].url,'script two']]);bad=true
 await assert.rejects(engine.warm());assert.equal((await engine.active()).revision,old.revision)
 m=old;files=oldFiles;bad=false
 function fetch(path,mode='cors',destination='script'){
  return new Promise((resolve,reject)=>listeners.get('fetch')({request:{url:origin+path,method:'GET',mode,destination},respondWith:promise=>promise.then(resolve,reject)}))
 }
 offline=true;assert.equal(await (await fetch('/','navigate','document')).text(),'shell one')
 assert.equal(await (await fetch('/editor/?mode=text&doc=private-id','navigate','document')).text(),'editor shell')
 assert.equal(await (await fetch(old.assets[1].url)).text(),'script one')
 await assert.rejects(fetch('/api/private','cors',''))
 offline=false;assert.equal((await fetch('/api/private','cors','')).status,403)
})
