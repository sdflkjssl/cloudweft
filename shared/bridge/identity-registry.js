'use strict';
// One path/identity authority per physical storage, with compatibility
// projections for previously installed providers. Old opaque IDs never change.
const fs = require('node:fs');
const path = require('node:path');
const { atomicJSON } = require('./sync-policy');

function readMap(file) {
  let raw;
  try { raw=JSON.parse(fs.readFileSync(file,'utf8')); }
  catch(e) { if(e.code==='ENOENT')return null; throw e; }
  if(!raw || !raw.idToPath || !raw.pathToId || !Number.isSafeInteger(raw.nextId) || raw.nextId<1)
    throw Error('Invalid identity database');
  const ids=new Map(Object.entries(raw.idToPath)), paths=new Map(Object.entries(raw.pathToId));
  if(ids.size!==paths.size || [...ids].some(([id,p])=>typeof p!=='string'||!p||paths.get(p)!==id||!/^f[0-9a-z]+$/.test(id)||parseInt(id.slice(1),36)>=raw.nextId))
    throw Error('Inconsistent identity database');
  return {...raw,ids,paths};
}
const inside=(candidate,root)=>candidate===root||candidate.startsWith(root+'/');

class StorageIdentity {
  constructor(directory,id) {
    this.id=id;
    this.directory=directory;
    this.file=path.join(directory,'fp-idmap-'+id+'.json');
    const raw=readMap(this.file);
    this.ids=raw?.ids||new Map();
    this.paths=raw?.paths||new Map();
    this.nextId=raw?.nextId||1;
    this.aliases=new Map();
    this.dirty=false;
    for(const [name,value] of Object.entries(raw?.aliases||{})) {
      if(!/^[a-z][a-z0-9_-]*$/.test(name)||!Number.isSafeInteger(value.nextId)||value.nextId<1)throw Error('Invalid identity alias');
      if(value.mode==='canonical'){this.aliases.set(name,{mode:'canonical',nextId:1});continue;}
      const ids=new Map(Object.entries(value.ids||{}));
      if([...ids].some(([legacy,canonical])=>!/^f[0-9a-z]+$/.test(legacy)||!/^f[0-9a-z]+$/.test(canonical)||parseInt(canonical.slice(1),36)>=this.nextId))
        throw Error('Invalid identity alias mapping');
      this.aliases.set(name,{ids,reverse:new Map([...ids].map(([a,b])=>[b,a])),nextId:value.nextId});
    }
  }
  idForPath(relative) {
    if(this.paths.has(relative))return this.paths.get(relative);
    const id='f'+(this.nextId++).toString(36);
    this.paths.set(relative,id);this.ids.set(id,relative);this.dirty=true;
    return id;
  }
  addAlias(name) {
    if(this.aliases.has(name))return this.aliases.get(name);
    const oldFile=name==='quark'&&fs.existsSync(path.join(this.directory,'fp-idmap.json'))
      ?path.join(this.directory,'fp-idmap.json'):path.join(this.directory,'fp-idmap-'+name+'.json');
    const old=readMap(oldFile),ids=new Map(),reverse=new Map();
    if(!old){const alias={mode:'canonical',nextId:1};this.aliases.set(name,alias);this.dirty=true;this.save();return alias;}
    if(old)for(const [legacy,relative] of old.ids) {
      const canonical=this.idForPath(relative);
      ids.set(legacy,canonical);reverse.set(canonical,legacy);
    }
    const alias={ids,reverse,nextId:old?.nextId||1};
    this.aliases.set(name,alias);this.dirty=true;this.save();
    return alias;
  }
  save() {
    if(!this.dirty)return;
    const aliases=Object.fromEntries([...this.aliases].map(([name,a])=>[name,a.mode==='canonical'?{mode:'canonical',nextId:1}:{ids:Object.fromEntries(a.ids),nextId:a.nextId}]));
    atomicJSON(this.file,{idToPath:Object.fromEntries(this.ids),pathToId:Object.fromEntries(this.paths),nextId:this.nextId,aliases});
    this.dirty=false;
  }
  removePath(relative) {
    for(const [id,p] of this.ids)if(inside(p,relative)){this.ids.delete(id);this.paths.delete(p);this.dirty=true;}
    // Alias IDs stay reserved as tombstones, preventing stale handle reuse.
  }
  movePath(source,destination) {
    if(source===destination)return;
    if(!source||!destination||inside(destination,source)||inside(source,destination))throw Error('Invalid identity move');
    const moved=[...this.ids].filter(([,p])=>inside(p,source));
    this.removePath(destination);
    for(const [,p] of moved)this.paths.delete(p);
    for(const [id,p] of moved) {
      const next=destination+p.slice(source.length);
      this.ids.set(id,next);this.paths.set(next,id);this.dirty=true;
    }
  }
  view(name=this.id) {
    const state=this,projection=name===this.id?null:this.addAlias(name),alias=projection?.mode==='canonical'?null:projection;
    return {
      storageId:state.id,
      idForPath(relative) {
        const canonical=state.idForPath(relative);
        if(!alias)return canonical;
        if(alias.reverse.has(canonical))return alias.reverse.get(canonical);
        // All earlier legacy IDs, even previously deleted ones, are reserved.
        let legacy;
        do { legacy='f'+(alias.nextId++).toString(36); }while(alias.ids.has(legacy));
        alias.ids.set(legacy,canonical);alias.reverse.set(canonical,legacy);state.dirty=true;
        return legacy;
      },
      resolveID(id){return state.ids.get(alias?alias.ids.get(id):id);},
      removePath:relative=>state.removePath(relative),
      movePath:(source,destination)=>state.movePath(source,destination),
      save:()=>state.save()
    };
  }
}
class IdentityRegistry {
  constructor(directory){this.directory=directory;this.states=new Map();}
  view(storageId,routeId) {
    if(!/^s[1-9][0-9]*$/.test(storageId))throw Error('Invalid storage identity');
    if(!/^[a-z][a-z0-9_-]*$/.test(routeId))throw Error('Invalid provider identity');
    if(!this.states.has(storageId))this.states.set(storageId,new StorageIdentity(this.directory,storageId));
    if(storageId!==routeId) {
      // Bind each legacy namespace to a storage once. Reassignment needs
      // explicit migration, never silently redirect old IDs to another store.
      const file=path.join(this.directory,'identity-alias-'+routeId+'.json');
      let binding;
      try{binding=JSON.parse(fs.readFileSync(file,'utf8'));}catch(e){if(e.code!=='ENOENT')throw e;}
      if(binding&&binding.storageId!==storageId)throw Error('Legacy provider was rebound to a different storage');
      if(!binding)atomicJSON(file,{storageId});
    }
    return this.states.get(storageId).view(routeId);
  }
}
module.exports={IdentityRegistry,StorageIdentity};
