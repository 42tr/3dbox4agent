'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {readFileSync}=require('node:fs');
const Core=require('../packages/scene-core/src/index');
const Routes=require('../packages/scene-core/src/training-routes');
const Bundle=require('../packages/scene-core/src/training-bundle');
const Scene=require('../packages/world/src/drone-training/scene-course');
const {compileDraft,preset}=require('../packages/world/src/drone-training/course');
const {sweep,compileGeometry}=require('../packages/world/src/drone-training/geometry');
const {verifyBaseline}=require('../packages/world/src/drone-training/baseline');
const {engineHash,compatibleEngine}=require('../packages/world/server/drone-engine-version');
const hall=require('../packages/world/src/drone-training/hall.json');
const Hall=require('../packages/console/src/scene-editor/hall-project');
const Route=require('../packages/console/src/scene-editor/training-route');
const model=readFileSync(require.resolve('../packages/console/assets/drone-training/hall.glb'));
const digest=hall.source.assetSha256;
const kit=Hall.prepareKit(model);
async function build(){
 const d=Hall.newScene(),k=await kit;
 for(let i=0;i<6;i++)Hall.advance(d,k);
 return d;
}

test('hall lesson checks the original asset, stages one editable source and resumes after undo and reload',async()=>{
 const other=Buffer.from(model);
 other[other.length-1]^=1;
 await assert.rejects(Hall.prepareKit(other),/与本教程的场馆不匹配/);
 let d=Hall.newScene(),k=await kit;
 assert.equal(Hall.findSource(d),undefined);
 const counts=[14,57,62,70,72,74];
 for(const [step,count] of counts.entries()){
  assert.equal(Hall.progress(d,k).step,step);
  const before=Core.clone(d);
  Hall.advance(d,k);
  assert.equal(d.entities.length,count);
  if(step===0)d.entities.find(e=>e.importSource.key==='floor').name='自定义地坪';
  if(step===2){
   d=before;
   k=await Hall.prepareKit(model,Hall.findSource(d));
   assert.equal(Hall.progress(d,k).step,2);
   Hall.advance(d,k);
  }
  assert.deepEqual(Object.keys(d.assets),[digest]);
  assert.deepEqual(Object.keys(d.importSources),[k.source.id]);
  assert.equal(Object.keys(d.importSources[k.source.id].nodes).length,Math.min(70,count));
  assert.equal(new Set(d.entities.map(e=>e.id)).size,count);
  assert.equal(d.entities.find(e=>e.importSource?.key==='floor').name,'自定义地坪');
  assert.equal(!!d.droneTraining,step>=4);
 }
 const parts=d.entities.filter(e=>e.assetId===digest);
 assert.equal(new Set(parts.map(e=>e.visual.nodeIndex)).size,70);
 assert(parts.every(e=>!e.hidden));
 assert.equal(parts.filter(e=>e.config.trainingRoof).length,43);
 assert.equal(Hall.progress(d,k).step,6);
 const copy=Core.clone(d);
 Hall.advance(d,k);
 assert.deepEqual(d,copy);
});

test('the training bundle retains the original openings and all four flyable preset sequences',async()=>{
 const d=await build();
 const data=await Bundle.exportTrainingBundle(Scene.draftFromScene(d),async hash=>{
  assert.equal(hash,digest);
  return model;
 });
 const {assets,draft}=await Bundle.importTrainingBundle(data);
 assert.deepEqual(Object.keys(assets),[digest]);
 assert(Buffer.from(assets[digest]).equals(model));
 // The project serializes transforms as JSON, including normalizing -0 to 0.
 const originalNodes=JSON.parse(JSON.stringify((await kit).sections.flat()));
 for(const source of originalNodes){
  const node=draft.scene.entities.find(e=>e.id===source.id);
  for(const field of ['position','size','rotation','visual','importSource','assetId']){
   assert.deepEqual(node[field],source[field],source.name+' '+field);
  }
 }
 const project=Routes.fork(draft.scene);
 const [full,squares,rings,intro]=Routes.routes(project);
 assert.equal(Routes.routes(project).length,4);
 assert.equal(full.finishEntityId,squares.finishEntityId);
 assert.equal(full.startEntityId,intro.startEntityId);
 assert.notEqual(full.finishEntityId,intro.finishEntityId);
 assert.notEqual(rings.finishEntityId,intro.finishEntityId);
 const original=new Map(hall.gates.map(g=>[g.id,g]));
 const parts=new Map(project.entities.map(e=>[e.id,e.importSource?.key]));
 for(const [t,id] of [[full,'hall-complete-v1'],[squares,'hall-squares-v1'],[rings,'hall-rings-v1'],[intro,'hall-basic-v1']]){
  const expected=preset(id);
  assert.equal(t.routeName,expected.name);
  Routes.activate(project,t.courseId);
  const course=compileDraft(Scene.activeDraft(project));
  const order=course.gates.map(g=>parts.get(g.sourceEntityId));
  assert.deepEqual(order,expected.sequence);
  for(const g of course.gates){
   const ref=original.get(parts.get(g.sourceEntityId));
   assert.equal(g.shape,ref.shape);
   for(const key of ['center','normal','inner'])assert(g[key].every((n,i)=>Math.abs(n-ref[key][i])<1e-4));
  }
  assert.equal(course.boxes.length,17);
  assert.deepEqual(Route.inspectRoute(project),[]);
  const result=verifyBaseline(course);
  assert(result.available,result.reason);
  assert(result.elapsed>0&&result.elapsed<t.timeLimitSeconds);
  Routes.rename(project,'改名后的'+t.routeName);
  assert.equal(Hall.progress(project,await kit).step,6);
 }
});

test('side-by-side gates check the turn in front of the next frame, without suppressing real warnings',async()=>{
 const d=await build();
 d.entities.push(Core.entity('block','obstacle','转弯处障碍',[40,6.5,27.25],[.5,1,.5]));
 const [issue]=Route.inspectRoute(d);
 assert.match(issue.message,/转弯通道受阻/);
 assert.equal(issue.entityId,'block');
 assert.equal(issue.segment,7);
 assert(issue.contact.every(Number.isFinite));
 d.entities.pop();
 Route.flipGate(d,d.droneTraining.gates[1].entityId);
 assert(Route.inspectRoute(d).some(i=>i.message.includes('入环方向可能相反')));
});

test('suspension collision follows the hoop, stays below the ceiling and can be disabled per route',async()=>{
 const d=await build(),row=d.droneTraining.gates[0],other=d.trainingRoutes.at(-1).gates[0];
 const compile=()=>compileDraft(Scene.activeDraft(d));
 const course=compile();
 const {id,center:[x,,z]}=course.gates[0];
 const probe=(course,at,height)=>sweep([at-1,height,z],[at+1,height,z],.05,compileGeometry(course));
 assert.equal(probe(course,x,11).id,id+'-suspension');
 assert.equal(probe(course,x,6.9),null);
 const entity=d.entities.find(e=>e.id===row.entityId);
 Core.transformEntity(d,entity.id,{position:[x+2,entity.position[1]+.3,z]});
 row.suspensionHeight=12;
 const moved=compile();
 assert.equal(probe(moved,x,11),null);
 assert.equal(probe(moved,x+2,11).id,id+'-suspension');
 assert.equal(probe(moved,x+2,12.04).id,id+'-bracket');
 assert.equal(probe(moved,x+2,12.5),null);
 row.suspensionHeight=15;
 assert.throws(compile,/吊点/);
 row.suspensionHeight=7;
 assert.throws(compile,/吊点/);
 row.suspensionHeight='12';
 assert.throws(compile,/场景训练配置格式无效/);
 delete row.suspensionHeight;
 assert.equal(probe(compile(),x+2,11),null);
 assert.equal(other.suspensionHeight,14.7);
});

test('previous engines support old hall recordings but cannot claim editable suspension geometry',async()=>{
 const course=compileDraft(Scene.activeDraft(await build()));
 assert(compatibleEngine(engineHash,course));
 for(const prior of ['01dc714f749e256ba76cd0363f594be984d50f1541acbc69a4f0dd3a42e3caf0','e2d1255c7d7a2eae17762f61878edd192cb7ef70d656c2ba0b7c8c837b297425']){
  assert(compatibleEngine(prior,hall));
  assert.equal(compatibleEngine(prior,course),false);
 }
});
