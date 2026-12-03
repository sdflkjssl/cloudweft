'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {IdentityRegistry}=require('./identity-registry');
test('colliding old IDs remain valid across shared rename, overwrite, deletion and restart',()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'cw-identity-'));
 try{
  fs.writeFileSync(path.join(dir,'fp-idmap-s2.json'),JSON.stringify({idToPath:{f1:'a',f2:'b',f3:'folder/item'},pathToId:{a:'f1',b:'f2','folder/item':'f3'},nextId:4}));
  fs.writeFileSync(path.join(dir,'fp-idmap.json'),JSON.stringify({idToPath:{f1:'b',f2:'a',f3:'legacy-only'},pathToId:{b:'f1',a:'f2','legacy-only':'f3'},nextId:4}));
  let registry=new IdentityRegistry(dir),canonical=registry.view('s2','s2'),alias=registry.view('s2','quark');
  assert.equal(canonical.resolveID('f1'),'a');assert.equal(alias.resolveID('f1'),'b');
  assert.equal(alias.idForPath('a'),'f2');assert.equal(canonical.idForPath('b'),'f2');
  assert.equal(alias.resolveID('f3'),'legacy-only');
  const child=alias.idForPath('folder/item');assert.notEqual(child,'f3');
  alias.movePath('folder','moved');alias.save();assert.equal(canonical.resolveID('f3'),'moved/item');
  canonical.movePath('a','b');canonical.save();assert.equal(alias.resolveID('f2'),'b');assert.equal(alias.resolveID('f1'),undefined);
  canonical.removePath('b');canonical.save();assert.equal(alias.resolveID('f2'),undefined);
  registry=new IdentityRegistry(dir);canonical=registry.view('s2','s2');alias=registry.view('s2','quark');
  assert.equal(alias.resolveID(child),'moved/item');assert.equal(alias.resolveID('f1'),undefined);
  const replacement=alias.idForPath('b');assert.notEqual(replacement,'f1');assert.notEqual(replacement,'f2');
  assert.equal(canonical.resolveID(canonical.idForPath('b')),'b');
  assert.throws(()=>registry.view('s3','quark'),/rebound/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir,'fp-idmap.json'))).idToPath.f1,'b');
 }finally{fs.rmSync(dir,{recursive:true,force:true});}
});
test('invalid identity file is never silently replaced',()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'cw-identity-'));
 try{const file=path.join(dir,'fp-idmap-s1.json');fs.writeFileSync(file,'{invalid');assert.throws(()=>new IdentityRegistry(dir).view('s1','s1'));assert.equal(fs.readFileSync(file,'utf8'),'{invalid');}
 finally{fs.rmSync(dir,{recursive:true,force:true});}
});
