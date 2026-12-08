'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),crypto=require('node:crypto');
const Core=require('../packages/scene-core/src/index'),C=require('../packages/world/src/drone-training/course'),R=require('../packages/world/src/drone-training/runtime'),G=require('../packages/world/src/drone-training/geometry');
const S=require('../packages/world/src/drone-training/scene-course'),B=require('../packages/scene-core/src/training-bundle'),SceneGLB=require('../packages/scene-core/src/glb-scene'),Import=require('../packages/scene-core/src/scene-import');
const {trainingScene}=require('./fixtures/drone-scene'),{sceneFixture}=require('./fixtures/scene-builder-glb');
const draft=()=>S.draftFromScene(trainingScene());
test('scene training snapshots preserve arbitrary assets, suspended proxies, stable IDs and source yaw',()=>{
 const d=draft(),c=C.compileDraft(d);assert(C.validatePresentation(c));assert.equal(c.boxes[0].center[1],8.2);assert.equal(c.gates[0].center[1],2.5);assert.deepEqual(G.sweep([52,3,55],[52,7,55],.25,G.compileGeometry(c)),null);
 assert.equal(G.sweep([50,7,55],[50,9,55],.25,G.compileGeometry(c)).id,'scene-box-0');
 d.scene.entities.find(e=>e.id==='gate').rotation=Math.PI/2;const rotated=C.compileDraft(d);assert(Math.abs(rotated.gates[0].normal[0]+1)<1e-10);assert.equal(rotated.gates[0].id,c.gates[0].id);
 d.scene.droneTraining.gates[0].centerOffset=[1,-.5,2];const offset=C.compileDraft(d);assert.deepEqual(offset.gates[0].center,[52,2,54]);
 assert.notEqual(rotated.source.assetSha256,c.source.assetSha256);assert.equal(c.sceneDocument.entities.find(e=>e.id==='gate').rotation,0);
 const hash=crypto.createHash('sha256').update(JSON.stringify(Core.canonical(c.sceneDocument))).digest('hex');assert.equal(c.source.assetSha256,hash);
 const forged=structuredClone(c);forged.boxes[0].center[1]=4;assert.throws(()=>C.validatePresentation(forged),/layout/);
});
test('a separate finish requires all gates and authoritative body clearance, including high speed arrival',()=>{
 const course=C.compileDraft(draft()),run=R.create(course);R.command(run,{type:'baseline',enabled:true});R.command(run,{type:'start'});let through=false;
 while(['countdown','running'].includes(run.state.status)){R.step(run);if(run.state.next===1&&run.state.status==='running'){through=true;assert.equal(R.snapshot(run).nextGate.id,'finish')}}
 assert(through,'last gate does not finish this course');assert.equal(run.state.status,'completed');assert.equal(run.state.collisions,0);assert(run.events.some(e=>e.type==='finish_reached'));assert(G.length(G.sub(run.state.position,course.finish.center))<=course.finish.radius-course.drone.radius+.1);assert(R.validateReport(R.report(run,'a'.repeat(64))));
 const early=R.create(course);early.state.status='running';early.state.position=[...course.finish.center];R.step(early);assert.equal(early.state.status,'running','visiting finish before gates does not complete');
 const fast=R.create(course);fast.state.status='running';fast.state.next=1;fast.state.position=G.add(course.finish.center,[0,0,1.1]);fast.state.velocity=[0,0,-10];R.step(fast);assert.equal(fast.state.status,'completed','continuous finish crossing at high speed');
 const saved=R.checkpoint(early),recovered=R.recover(saved);assert.equal(recovered.state.status,'paused');assert.deepEqual(recovered.config.sceneDocument,course.sceneDocument);
});
test('invalid references, moving/hidden anchors, occupied finish, blocked gates and bodies cannot be applied',()=>{
 for(const mutate of [d=>d.scene.droneTraining.finishEntityId='missing',d=>d.scene.droneTraining.finishEntityId='start',d=>d.scene.entities[1].hidden=true,d=>d.scene.entities[1].kind='agent',d=>d.scene.entities[2].position=[50,0,47],d=>d.scene.droneTraining.gates[0].clearance=[.8,.8],d=>d.scene.entities.push(Core.entity('block','obstacle','blocked finish',[50,0,47],[3,5,3])),d=>d.scene.entities.push(Core.entity('block','obstacle','blocked gate',[50,0,55],[3,5,3]))]){const value=draft();if(mutate.toString().includes('clearance'))value.scene.droneTraining.drone.radius=.4;mutate(value);assert.throws(()=>C.compileDraft(value))}
 const value=trainingScene();assert.throws(()=>Core.deleteEntities(value,['gate']),/训练课程引用/);value.droneTraining.gates=[];Core.deleteEntities(value,['gate']);assert(!value.entities.some(e=>e.id==='gate'));
});
test('Blender source refresh preserves course references and refuses deleting a referenced source node',async()=>{
 let d=trainingScene();const analysis=await SceneGLB.analyzeGLBScene(sceneFixture().bytes,'base.glb'),plan=await Import.prepareSceneImport(d,analysis,{sourceId:'source-test'});let preview=Import.previewSceneImport(d,plan,{},plan.layout);assert.equal(preview.issues.length,0);d=preview.document;
 const source=d.importSources['source-test'],target=source.nodes.workpoint.entityId;d.droneTraining.finishEntityId=target;
 const changed=await SceneGLB.analyzeGLBScene(sceneFixture({removeTarget:true}).bytes,'base.glb'),update=await Import.prepareSceneImport(d,changed,{sourceId:'source-test'});preview=Import.previewSceneImport(d,update,{workpoint:{remove:true}},update.layout);assert(preview.issues.some(e=>/训练课程引用/.test(e.message)));
 const moved=await SceneGLB.analyzeGLBScene(sceneFixture({move:2,reorder:true}).bytes,'base.glb'),moving=await Import.prepareSceneImport(d,moved,{sourceId:'source-test'}),result=Import.previewSceneImport(d,moving,{},moving.layout);assert.equal(result.document.droneTraining.finishEntityId,target);assert.equal(result.document.importSources['source-test'].nodes.workpoint.entityId,target);
});
test('portable training bundles verify every asset before import and include no dependency on original files',async()=>{
 const d=draft(),bytes=sceneFixture().bytes,hash=await Core.digest(bytes);d.scene.assets[hash]={digest:hash,name:'自建场馆.glb'};d.scene.entities.push({...Core.entity('art','decoration','场馆',[10,0,10],[4,3,6]),assetId:hash});
 const bundle=await B.exportTrainingBundle(d,()=>bytes),loaded=await B.importTrainingBundle(bundle);assert.deepEqual(loaded.draft,d);assert.deepEqual(loaded.assets[hash],bytes);assert(C.compileDraft(loaded.draft));
 const {unzipSync,zipSync}=require('fflate'),files=unzipSync(bundle);files['assets/'+hash+'.glb'][20]^=1;await assert.rejects(()=>B.importTrainingBundle(zipSync(files)),/摘要/);
 await assert.rejects(()=>B.exportTrainingBundle(d,()=>new Uint8Array([1])),/摘要/);
 const files2=unzipSync(bundle);delete files2['assets/'+hash+'.glb'];await assert.rejects(()=>B.importTrainingBundle(zipSync(files2)),/缺失/);
});
