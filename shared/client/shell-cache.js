/* Generic public application-shell cache. Never caches authenticated requests. */
(function(root){
'use strict';
const HEADER='X-CloudWeft-Public-Asset';
function validateManifest(manifest,origin){
  if(!manifest||!(/^[a-f0-9]{64}$/.test(manifest.revision))||!Array.isArray(manifest.assets)||!manifest.assets.length||manifest.assets.length>2000)throw Error('Invalid shell manifest');
  const entries=new Map();
  const safeURL=raw=>{
    if(typeof raw!=='string'||!raw.startsWith('/')||raw.startsWith('//'))throw Error('Invalid shell URL');
    const url=new URL(raw,origin);
    if(url.origin!==origin||url.hash||url.username||url.password)throw Error('Invalid shell URL');
    return url.href;
  };
  for(const item of manifest.assets){
    const url=safeURL(item.url);
    if(entries.has(url)||!(/^[a-f0-9]{64}$/.test(item.sha256)))throw Error('Invalid shell asset');
    entries.set(url,item.sha256);
  }
  const shell=safeURL(manifest.shell);
  if(!entries.has(shell))throw Error('Missing shell');
  return {revision:manifest.revision,shell,entries};
}
function install({scope=root,cachePrefix,manifestPath,entryPaths=['/'],navigationShells=[]}){
  if(!cachePrefix||!manifestPath)throw Error('Shell cache configuration required');
  const origin=scope.location.origin, meta=cachePrefix+'-meta',pointer=new URL('/__shell-cache-pointer__',origin).href;
  let warming=null;
  async function active(){
    const cache=await scope.caches.open(meta),row=await cache.match(pointer);
    if(!row)return null;
    try{return validateManifest(await row.json(),origin);}catch{return null;}
  }
  async function verified(response,hash){
    if(!response.ok||response.redirected||response.headers.get(HEADER)!=='1')throw Error('Asset is not public');
    const bytes=await response.clone().arrayBuffer();
    const digest=Array.from(new Uint8Array(await scope.crypto.subtle.digest('SHA-256',bytes)),b=>b.toString(16).padStart(2,'0')).join('');
    if(digest!==hash)throw Error('Asset revision changed');
  }
  async function refresh(){
    const response=await scope.fetch(new URL(manifestPath,origin),{credentials:'omit',cache:'no-store',redirect:'error'});
    if(!response.ok||response.headers.get(HEADER)!=='1')throw Error('Manifest unavailable');
    const raw=await response.json(),manifest=validateManifest(raw,origin),current=await active();
    const name=cachePrefix+'-'+manifest.revision;
    const cache=await scope.caches.open(name);
    if(current?.revision===manifest.revision){
      const exists=await Promise.all([...manifest.entries.keys()].map(url=>cache.match(url)));
      if(exists.every(Boolean))return manifest;
    }
    // A failed release never replaces the previously complete cache.
    try{
      for(const [url,hash] of manifest.entries){
        const previous=await cache.match(url);
        if(previous){try{await verified(previous,hash);continue;}catch{}}
        const asset=await scope.fetch(url,{credentials:'omit',cache:'no-store',redirect:'error'});
        await verified(asset,hash);
        await cache.put(url,asset);
      }
      const control=await scope.caches.open(meta);
      await control.put(pointer,new Response(JSON.stringify(raw),{headers:{'Content-Type':'application/json'}}));
      // Keep the previous release for documents that are still open.
      for(const key of await scope.caches.keys())
        if(key.startsWith(cachePrefix+'-')&&key!==meta&&key!==name&&key!==cachePrefix+'-'+current?.revision)await scope.caches.delete(key);
      return manifest;
    }catch(e){
      if(current?.revision!==manifest.revision)await scope.caches.delete(name);
      throw e;
    }
  }
  function warm(){
    if(!warming)warming=refresh().finally(()=>{warming=null;});
    return warming;
  }
  async function cached(manifest,url){
    if(!manifest?.entries.has(url))return undefined;
    return (await scope.caches.open(cachePrefix+'-'+manifest.revision)).match(url);
  }
  scope.addEventListener('install',event=>event.waitUntil(warm().catch(()=>{})));
  scope.addEventListener('message',event=>{
    if(event.data?.type==='cloudweft-warm-shell'){
      const work=warm().then(()=>true,()=>false);
      event.waitUntil(work.then(ok=>{try{event.ports?.[0]?.postMessage(ok);}catch{}}));
    }
  });
  scope.addEventListener('fetch',event=>{
    const request=event.request,url=new URL(request.url);
    if(request.method!=='GET'||url.origin!==origin)return;
    if(request.mode==='navigate'){
      const alternate=navigationShells.find(item=>item.path===url.pathname&&Object.entries(item.query||{}).every(([key,value])=>url.searchParams.get(key)===value));
      if(!alternate&&!entryPaths.includes(url.pathname))return;
      event.respondWith((async()=>{
        try{return await scope.fetch(request);}
        catch(error){
          const manifest=await active(),shell=manifest&&await cached(manifest,alternate?new URL(alternate.shell,origin).href:manifest.shell);
          if(shell)return shell;
          throw error;
        }
      })());
      return;
    }
    // Only exact manifest entries are eligible; API/credential-bearing
    // responses never enter this cache. Unknown requests pass through.
    event.respondWith((async()=>{
      const manifest=await active(),asset=await cached(manifest,url.href);
      if(asset&&['script','style','font','image','manifest','worker',''].includes(request.destination))return asset;
      return scope.fetch(request);
    })());
  });
  return {warm,active};
}
const api={install,validateManifest};
if(typeof module!=='undefined'&&module.exports)module.exports=api;
else root.CloudWeftShellCache=api;
})(globalThis);
