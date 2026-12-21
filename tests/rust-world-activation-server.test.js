'use strict';
require('./native-phase-http-support')(); // Explicit leaf-phase HTTP compatibility fixture.
const assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),E=require('../src/engine'),Replay=require('../src/replay'),Actions=require('../server/rust-world-actions'),Ledger=require('../server/rust-world-ledger'),{createServer}=require('../server/world-server');
(async()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'3dbox-activation-')),oldActions=Actions.create,oldLedger=Ledger.create,capture=new WeakSet(),staged=[],restored=[];let failCase=null;
 Actions.create=w=>{const a=oldActions(w);return {...a,get views(){return a.views},activate(...args){
  if(failCase==='prepared'){const {reference}=require('../server/native-components'),native=reference(a,'actions').native,refs=args.slice(1,7).map((s,i)=>reference(s,['execution','environment','resources','tasks','control','ledger'][i]).native),ticket=native.prepareActivation(args[0],args[7],...refs);try{capture.add(w);staged.push(E.snapshot(w));throw Error('host exception after explicit legacy activation prepare')}finally{ticket.free()}}
  const result=a.activate(...args),action=w.actions[args[0]];
  if(failCase&&failCase!=='prepared'&&(failCase==='rejected'?result.status==='rejected':failCase==='wait'?!!result.startedWait:failCase==='cleared'?!!result.clearedWait:action.type===failCase&&result.status==='accepted')){capture.add(w);staged.push(E.snapshot(w));throw Error('host exception after native activation commit')}
  return result;
 }}};
 Ledger.create=w=>{const l=oldLedger(w);return {...l,get tick(){return l.tick},get done(){return l.done},get failed(){return l.failed},get events(){return l.events},control(world){return l.control.call(this,world)},free(){if(capture.has(w))restored.push(E.snapshot(w));l.free()}}};
 const {server,base}=await require('./world-http').startNativeServer(createServer,dir);
 const req=require('./world-http').request(base);
 const root=s=>'/sessions/'+s.sessionId;
 try{
  for(const kind of ['move','scan','charge','execute_task','work_task','rejected','wait','cleared','prepared']){
   const scene=E.getScene('lunar-outpost-v1');scene.obstacles=[];scene.terrain=[];if(kind==='work_task'){const spawn=E.create(42,'nearest',scene).agents[0];scene.tasks.find(t=>t.id==='inspect').target=[spawn.x,spawn.y]}if(kind==='cleared')scene.agents[0].workEnergyPerTick=5;
   const [code,s]=await req('/sessions','POST',{scene,dispatchMode:'external',executionMode:kind==='work_task'?'primitive':['execute_task','cleared'].includes(kind)?'agent':'auto',physicsMode:'rapier',sensorMode:'rapier'});assert.equal(code,201,JSON.stringify(s));assert.equal(s.recordingContext.runtime.worldActivationVersion,1);const id=s.world.agents[0].id;
   let saved=s;
   if(kind==='charge'){const [status,next]=await req(root(s)+'/low-energy','POST',{agentId:id,level:5},s.adminToken);assert.equal(status,200);saved=next}
   if(kind==='cleared')for(let n=0;n<2;n++){const [status]=await req(root(s)+'/agents/'+id+'/actions','POST',{requestId:'warm-'+n,type:'scan',targetTick:saved.world.tick+1,expiresTick:saved.world.tick+100},s.adminToken);assert.equal(status,200);const [stepped,next]=await req(root(s)+'/step','POST',{count:3},s.adminToken);assert.equal(stepped,200,JSON.stringify(next));saved=next}
   if(['execute_task','work_task','cleared'].includes(kind)){const [status,next]=await req(root(s)+'/assign','POST',{taskId:'inspect',agentId:id},s.adminToken);assert.equal(status,200,JSON.stringify(next));saved=next}
   if(['wait','cleared'].includes(kind)){const [status,next]=await req(root(s)+'/roadblock','POST',{rect:{x:55,y:0,w:4,h:100},duration:7},s.adminToken);assert.equal(status,200,JSON.stringify(next));saved=next}
   const type=kind==='rejected'?'scan':['wait','prepared'].includes(kind)?'move':kind==='cleared'?'charge':kind,agent=kind==='rejected'?s.world.agents.find(a=>a.role==='vehicle').id:id;
   const [submitted,next]=await req(root(s)+'/agents/'+agent+'/actions','POST',{requestId:'target',type,targetTick:saved.world.tick+1,expiresTick:saved.world.tick+100,...(type==='move'?{target:{x:80,y:28}}:['execute_task','work_task'].includes(type)?{taskId:'inspect'}:{})},s.adminToken);assert.equal(submitted,200,JSON.stringify(next));saved=(await req(root(s),'GET',undefined,s.adminToken))[1];
   failCase=kind;const [failed,error]=await req(root(s)+'/step','POST',{count:1},s.adminToken);failCase=null;assert.equal(failed,503,kind+JSON.stringify(error));assert.deepEqual(error,{error:'world_step_failed'});assert.deepEqual(restored.at(-1),saved.world,kind+' raw restored before disposal');
   const [,frozen]=await req(root(s),'GET',undefined,s.adminToken);assert.deepEqual(frozen.world,saved.world);assert.equal(frozen.revision,saved.revision);assert.equal(frozen.simulationError,'world_step_failed');assert.equal((await req(root(s)+'/step','POST',{count:1},s.adminToken))[0],503);
   const [forked,branch]=await req('/event-journals/'+s.sessionId+'/fork','POST',{revision:saved.revision},s.adminToken);assert.equal(forked,201,JSON.stringify(branch));assert.deepEqual(branch.world,saved.world);
   const [,sourceView]=await req(root(s)+'/observations/'+agent,'GET',undefined,s.adminToken),[,branchView]=await req(root(branch)+'/observations/'+agent,'GET',undefined,branch.adminToken);assert.deepEqual(sourceView,{...branchView,sessionError:'world_step_failed',simulationError:'world_step_failed'});
   const actual=staged.at(-1),target=actual.actions.find(a=>a.requestId==='target');assert.equal(target.status,kind==='prepared'?'pending':kind==='rejected'?'rejected':'accepted');if(kind==='wait')assert.equal(actual.agents[0].roadblockWait.owner.kind,'action');if(kind==='cleared'){assert.equal(actual.agents[0].roadblockWait,undefined);assert.equal(target.resumeTaskId,'inspect')}
   const [stepped,continued]=await req(root(branch)+'/step','POST',{count:120},branch.adminToken);assert.equal(stepped,200,JSON.stringify(continued));const final=continued.world.actions.find(a=>a.requestId==='target');assert.equal(final.status,kind==='rejected'?'rejected':'completed',kind);if(['execute_task','work_task'].includes(kind))assert.equal(continued.world.tasks.find(t=>t.id==='inspect').status,'done');if(kind==='cleared'){assert.equal(continued.world.agents[0].status,'assigned');assert.equal(continued.world.agents[0].taskNeedsRoute,true)}
   assert.deepEqual((await req(root(s),'GET',undefined,s.adminToken))[1].world,saved.world);
   for(const item of [s,branch]){const [,history]=await req(root(item)+'/history?after=-1','GET',undefined,item.adminToken);assert(Replay.validateArchive({format:'3dbox-prototype-v1',config:{seed:42,policy:'nearest',sceneId:scene.id,scene},frames:history.frames.map(f=>f.world)}));assert.equal((await req(root(item),'DELETE',undefined,item.adminToken))[0],200)}
  }
  assert.equal(staged.length,9);assert.equal(restored.length,9);console.log('Native activation HTTP exceptions after five accepted types, rejection, wait creation/clear and prepared planning restore live raw/scoped state; independent ticket/route/action journal branches finish and replay');
 }finally{failCase=null;Actions.create=oldActions;Ledger.create=oldLedger;await new Promise(r=>server.close(r));fs.rmSync(dir,{recursive:true,force:true})}
})().catch(e=>{console.error(e);process.exitCode=1});
