'use strict';
// Narrow read-only pagination adapter for the configured Quark storage.
// AList v3.66.0, drivers/quark_uc/util.go GetFiles and getDownloadLink,
// revision 92e745360766cce32564f94a468cb576f577d27e.
// AList's public fs/list first materializes all upstream pages; this adapter
// requests one provider page and reuses the configured storage credential.
const fs=require('node:fs');
const crypto=require('node:crypto');
const {atomicJSON}=require('./sync-policy');
const LOOKUP_AGE=24*60*60*1000;
const LOOKUP_CAP=60000;
const API='https://drive.quark.cn/1/clouddrive';
const REFERER='https://pan.quark.cn';
const UA='Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) quark-cloud-drive/2.5.20 Chrome/100.0.4896.160 Electron/18.3.5.4-b478491100 Safari/537.36 Channel/pckk_other_ch';
const safeName=s=>typeof s==='string'&&s.length>0&&!/[\/\\\u0000]/.test(s)&&s!=='.'&&s!=='..';
const decode=s=>String(s).replace(/&(?:amp|lt|gt|quot|apos|#\d+|#x[\da-f]+);/gi,t=>{
 const v={amp:'&',lt:'<',gt:'>',quot:'"',apos:"'"}[t.slice(1,-1)];
 if(v)return v;const n=t.startsWith('&#x')?parseInt(t.slice(3,-1),16):parseInt(t.slice(2,-1),10);
 return n>=0&&n<=0x10ffff?String.fromCodePoint(n):t;
});
class QuarkPaging {
 constructor({configuration,fetcher=fetch,clock=Date.now,cacheFile=null}={}){
  this.configuration=configuration;this.fetcher=fetcher;this.clock=clock;this.cache=new Map();this.pages=new Map();this.pending=new Map();this.links=new Map();this.linkPending=new Map();
  this.cacheFile=cacheFile;this.cacheTimer=null;this.epoch=0;
  this.restoreLookup();
 }
 restoreLookup(){
  if(!this.cacheFile)return;
  try{
   const rows=JSON.parse(fs.readFileSync(this.cacheFile,'utf8'));
   if(!Array.isArray(rows)||rows.length>LOOKUP_CAP)return;
   for(const row of rows){
    if(!Array.isArray(row)||row.length!==2)continue;
    const [key,entry]=row,v=entry?.value;
    if(typeof key!=='string'||!Number.isFinite(entry?.at)||entry.at>this.clock()||this.clock()-entry.at>=LOOKUP_AGE||!v)continue;
    if(!safeName(v.name)||typeof v.fid!=='string'||!v.fid||typeof v.path!=='string'||!v.path.split('/').every(safeName)||typeof v.directory!=='boolean')continue;
    if(!key.endsWith('\0'+v.path))continue;
    this.cache.set(key,entry);
   }
  }catch(error){if(error.code!=='ENOENT')console.warn('Quark lookup cache unavailable')}
 }
 persistLookup(){
  if(!this.cacheFile)return;
  const rows=[...this.cache].filter(([,entry])=>this.clock()-entry.at<LOOKUP_AGE);
  try{atomicJSON(this.cacheFile,rows)}catch{console.warn('Quark lookup cache write unavailable')}
 }
 scheduleLookup(){
  if(!this.cacheFile||this.cacheTimer)return;
  this.cacheTimer=setTimeout(()=>{this.cacheTimer=null;this.persistLookup()},1500);
  this.cacheTimer.unref?.();
 }
 async config(storage){
  const row=await this.configuration(storage);
  if(!row||row.disabled||row.driver!=='Quark')throw Error('Configured Quark storage unavailable');
  const a=typeof row.addition==='string'?JSON.parse(row.addition):row.addition;
  if(!a?.cookie||!a.root_folder_id)throw Error('Quark configuration unavailable');
  return a;
 }
 // Scope cached identities to the actual credential and mount; never persist the credential.
 key(storage,a,path){return String(storage)+'\0'+crypto.createHash('sha256').update(a.cookie).digest('hex')+'\0'+a.root_folder_id+'\0'+path}
 get(map,key,age){const hit=map.get(key);return hit&&this.clock()-hit.at<age?hit.value:null}
 put(map,key,value,cap){map.delete(key);map.set(key,{at:this.clock(),value});while(map.size>cap)map.delete(map.keys().next().value)}
 async request(a,route,query={},body){
  const url=new URL(API+route);for(const [k,v] of Object.entries({pr:'ucpro',fr:'pc',...query}))url.searchParams.set(k,String(v));
  const response=await this.fetcher(url,{method:body?'POST':'GET',headers:{Cookie:a.cookie,Accept:'application/json, text/plain, */*',Referer:REFERER,'User-Agent':UA,...(body?{'Content-Type':'application/json'}:{})},...(body?{body:JSON.stringify(body)}:{}),redirect:'error',signal:AbortSignal.timeout(15000)});
  const data=await response.json();
  if(!response.ok||data.code!==0||data.status>=400)throw Error('Quark directory request failed (code '+String(data.code??response.status)+')');
  return data;
 }
 async raw(storage,a,parent,fid,page,size,refresh=false){
  if(!Number.isSafeInteger(page)||page<1||page>100000||!Number.isSafeInteger(size)||size<1||size>100)throw Error('Invalid page');
  const key=this.key(storage,a,parent)+'\0'+page+'\0'+size;
  if(!refresh){const hit=this.get(this.pages,key,30000);if(hit)return hit}
  if(this.pending.has(key))return this.pending.get(key);
  const epoch=this.epoch;
  const task=(async()=>{
   const query={pdir_fid:fid,_size:size,_page:page,_fetch_total:1,fetch_all_file:1,fetch_risk_file_name:1};
   if(['file_type','file_name','updated_at'].includes(a.order_by))query._sort='file_type:asc,'+a.order_by+':'+(a.order_direction==='desc'?'desc':'asc');
   const data=await this.request(a,'/file/sort',query);
   const list=data.data?.list,total=Number(data.metadata?._total);
   if(!Array.isArray(list)||!Number.isSafeInteger(total)||total<0||list.length>size)throw Error('Invalid Quark page');
   const items=list.map(x=>{
    const name=decode(x.file_name);
    if(!safeName(name)||typeof x.fid!=='string'||!x.fid)throw Error('Invalid remote directory entry');
    const item={name,path:parent?parent+'/'+name:name,fid:x.fid,directory:!x.file,size:Number(x.size||0),modified:Math.floor(Number(x.updated_at||0)/1000),category:Number(x.category||0)};
    if(epoch===this.epoch)this.put(this.cache,this.key(storage,a,item.path),item,LOOKUP_CAP);
    return item
   });
   const result={total,items,next:page*size<total?page+1:null};
   if(epoch===this.epoch){this.put(this.pages,key,result,128);this.scheduleLookup()}
   return result
  })();
  this.pending.set(key,task);
  try{return await task}finally{if(this.pending.get(key)===task)this.pending.delete(key)}
 }
 async resolve(storage,a,relative){
  if(!relative)return {fid:a.root_folder_id,path:'',directory:true};
  const parts=relative.split('/');
  if(parts.some(x=>!safeName(x)))throw Error('Invalid remote path');
  let parent={fid:a.root_folder_id,path:'',directory:true};
  for(const name of parts){
   if(!parent.directory)throw Error('Not a directory');
   const path=parent.path?parent.path+'/'+name:name;
   let child=this.get(this.cache,this.key(storage,a,path),LOOKUP_AGE);
   if(!child){
    // Stop as soon as the child is located. Never enumerate an entire folder
    // merely to show its first page. Bound uncached path resolution.
    let page=1;
    while(page&&page<=200){
     const batch=await this.raw(storage,a,parent.path,parent.fid,page,100);
     child=batch.items.find(x=>x.name===name);if(child)break;
     page=batch.next;
    }
   }
   if(!child)throw Error('Remote child not found in bounded lookup');
   parent=child
  }
  return parent
 }
 async list(storage,relative,page,size,refresh=false){
  const a=await this.config(storage),parent=await this.resolve(storage,a,relative);
  if(!parent.directory)throw Error('Not a directory');
  const batch=await this.raw(storage,a,relative,parent.fid,page,size,refresh);
  return {...batch,items:a.only_list_video_file?batch.items.filter(x=>x.directory||x.category===1):batch.items}
 }
 async link(storage,relative){
  const a=await this.config(storage),key=this.key(storage,a,relative);
  // Signed provider links stay in memory inside the authorized Bridge.
  // Multiple ranges of the same file reuse a short-lived link.
  const hit=this.get(this.links,key,30000);if(hit)return hit;
  if(this.linkPending.has(key))return this.linkPending.get(key);
  const epoch=this.epoch;
  const task=(async()=>{
   const file=await this.resolve(storage,a,relative);
   if(file.directory)throw Error('Not a file');
   const result=await this.request(a,'/file/download',{}, {fids:[file.fid]});
   const url=new URL(result.data?.[0]?.download_url||'');
   if(url.protocol!=='https:'||url.username||url.password)throw Error('Invalid Quark download URL');
   const link={url:url.href,size:file.size,headers:{Cookie:a.cookie,Referer:REFERER,'User-Agent':UA}};
   if(epoch===this.epoch)this.put(this.links,key,link,256);
   return link;
  })();
  this.linkPending.set(key,task);
  try{return await task}finally{if(this.linkPending.get(key)===task)this.linkPending.delete(key)}
 }
 forgetLink(storage,relative){
  for(const key of this.links.keys()){
   const [id,,,path]=key.split('\0');
   if(id===String(storage)&&path===relative)this.links.delete(key);
  }
 }
 // Only advertise file-scoped links that work without any account headers.
 // The caller must be authorized separately; provider cookies never leave this adapter.
 async publicLink(storage,relative){
  const link=await this.link(storage,relative);
  if(!Number.isSafeInteger(link.size)||link.size<=0)return null;
  try{
   const response=await this.fetcher(link.url,{headers:{Range:'bytes=0-0'},redirect:'error',signal:AbortSignal.timeout(8000)});
   const valid=response.status===206&&response.headers.get('content-range')==='bytes 0-0/'+link.size;
   if(!valid||!response.body){await response.body?.cancel();return null}
   const reader=response.body.getReader();
   try{
    const first=await reader.read();
    if(first.done||first.value?.byteLength!==1)return null;
    const end=await reader.read();
    return end.done?{url:link.url}:null
   }finally{await reader.cancel().catch(()=>{})}
  }catch{return null}
 }
 invalidate(storage=null,targets=null){
  this.epoch++;this.pending.clear();this.linkPending.clear();this.links.clear();
  if(storage===null||!Array.isArray(targets)){
   this.cache.clear();this.pages.clear();
   if(this.cacheTimer){clearTimeout(this.cacheTimer);this.cacheTimer=null}
   if(this.cacheFile){try{fs.unlinkSync(this.cacheFile)}catch(error){if(error.code!=='ENOENT')console.warn('Quark lookup cache invalidation unavailable')}}
   return
  }
  const contains=(candidate,target)=>!target||candidate===target||candidate.startsWith(target+'/');
  const parents=new Set(targets.map(p=>p.split('/').slice(0,-1).join('/')));
  let changed=false;
  for(const [key,entry] of this.cache){
   if(key.split('\0')[0]===String(storage)&&targets.some(p=>contains(entry.value.path,p))){this.cache.delete(key);changed=true}
  }
  for(const key of this.pages.keys()){
   const [id,,,parent]=key.split('\0');
   if(id===String(storage)&&(parents.has(parent)||targets.some(p=>contains(parent,p))))this.pages.delete(key)
  }
  if(changed)this.persistLookup();
 }
}
module.exports={QuarkPaging};
