'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs');
const C=require('../packages/scene-core'),B=require('../packages/scene-core/src/bundle'),{inspectGLB}=require('../packages/scene-core/src/glb');
const {zipSync,unzipSync,strToU8,strFromU8}=require('fflate');
const E=require('../src/engine');
(async()=>{
 const d=C.createDocument(),first=await C.createRelease(d,E);assert.deepEqual(E.create(42,'nearest',first.world).agents.map(a=>[a.id,a.x,a.y]),[['agent-rover',20,30]]);
 assert.equal(first.id,(await C.createRelease(JSON.parse(JSON.stringify(C.canonical(d))),E)).id,'object key order does not change a release');
 const moved=C.clone(d);moved.entities[0].position[0]=24;assert.notEqual(first.id,(await C.createRelease(moved,E)).id);
 const obstacle=C.entity('building','obstacle','旋转建筑',[50,0,50],[10,6,8]);obstacle.rotation=Math.PI/4;const rotated=C.clone(d);rotated.entities.push(obstacle);const result=C.compileDocument(rotated,E);assert.ok(result.issues.some(x=>x.code==='conservative_bounds'));assert.ok(Math.abs(result.world.obstacles[0].w-18/Math.sqrt(2))<1e-9);
 const missing=C.clone(d);missing.entities=missing.entities.filter(e=>e.id!=='site');assert.ok(C.compileDocument(missing,E).issues.some(x=>x.code==='missing_task_target'));await assert.rejects(()=>C.createRelease(missing,E));
 const empty=C.createDocument('empty','空白',true);assert.doesNotThrow(()=>C.validateDocument(empty));await assert.rejects(()=>C.createRelease(empty,E));
 for(const name of ['industrial-park-v1','industrial-park-v2','lunar-outpost-v1','shore-surface-v1']){const source=E.getScene(name),doc=C.fromScene(source,E);const compilation=C.compileDocument(doc,E);assert.ok(!compilation.issues.some(x=>x.severity==='error'),name+': '+JSON.stringify(compilation.issues));assert.equal(compilation.world.agents.reduce((n,a)=>n+a.count,0),source.agents.reduce((n,a)=>n+a.count,0));assert.equal(compilation.world.obstacles.length,source.obstacles.length)}
 const model=new Uint8Array(fs.readFileSync('packages/console/assets/mission-control/codex-outpost/scout-rover.glb'));const info=inspectGLB(model);assert.ok(info.meshes>0);const hash=await C.digest(model);const withAsset=C.clone(d);withAsset.assets[hash]={digest:hash,name:'rover.glb'};withAsset.entities[0].assetId=hash;const release=await C.createRelease(withAsset,E),bundle=await B.exportBundle(release,()=>model),loaded=await B.importBundle(bundle);assert.deepEqual(loaded.document,withAsset);assert.deepEqual(loaded.assets[hash],model);assert.equal((await C.createRelease(loaded.document,E)).id,release.id);
 // Editing, packing and reopening a static scene do not require a World release.
 const flat=C.clone(empty);
 flat.assets=withAsset.assets;
 flat.entities.push({...C.entity('piece','decoration','展品',[33,0,55],[6,3,5]),assetId:hash});
 const draft=await B.exportDraftBundle(flat,()=>model);
 const contents=unzipSync(draft),manifest=JSON.parse(strFromU8(contents['manifest.json']));
 assert.equal(manifest.release,undefined);
 assert.deepEqual(Object.keys(contents).sort(),['assets/'+hash+'.glb','document.json','manifest.json']);
 assert.deepEqual(await B.importBundle(draft),{document:flat,assets:{[hash]:model}});
 assert.ok(unzipSync(bundle)['compiled/world.json'],'runnable projects retain the compiled world');
 await assert.rejects(()=>C.createRelease(flat,E));
 await assert.rejects(()=>B.exportDraftBundle({...flat,name:''},()=>model),/名称/);
 await assert.rejects(()=>B.exportDraftBundle(flat,()=>new Uint8Array([0])),/摘要/);
 contents['assets/'+hash+'.glb'][0]^=1;
 await assert.rejects(()=>B.importBundle(zipSync(contents)),/摘要/);
 const forged=bundle.slice(),zipView=new DataView(forged.buffer);const directory=zipView.getUint32(forged.length-6,true);zipView.setUint32(directory+20,forged.length,true);await assert.rejects(()=>B.importBundle(forged),/文件/);
 await assert.rejects(()=>B.exportBundle(release,()=>new Uint8Array([1,2,3])),/摘要/);
 await assert.rejects(()=>B.importBundle(zipSync({'../outside':strToU8('x')})),/路径/);
 const malformed=model.slice();new DataView(malformed.buffer).setUint32(8,30,true);assert.throws(()=>inspectGLB(malformed),/GLB/);
 const external=Buffer.from(JSON.stringify({asset:{version:'2.0'},buffers:[{uri:'http://127.0.0.1/private',byteLength:3}]}).padEnd(128,' '));const glb=Buffer.alloc(20+external.length);glb.writeUInt32LE(0x46546c67,0);glb.writeUInt32LE(2,4);glb.writeUInt32LE(glb.length,8);glb.writeUInt32LE(external.length,12);glb.writeUInt32LE(0x4e4f534a,16);external.copy(glb,20);assert.throws(()=>inspectGLB(glb),/嵌入/);
 console.log('Scene compiler: deterministic releases, precise positions, rotated proxies, legacy migration, asset verification and portable bundle round trip passed');
})().catch(e=>{console.error(e);process.exitCode=1});
