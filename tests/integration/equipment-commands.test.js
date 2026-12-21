'use strict';
const assert = require('node:assert/strict');
const {mkdtempSync, rmSync} = require('node:fs');
const {tmpdir} = require('node:os');
const {join} = require('node:path');
const {promisify} = require('node:util');
const execFile = promisify(require('node:child_process').execFile);
const {createServer} = require('../service-fixtures');
const {validateArchive} = require('../../packages/world/src/replay');

async function checkSdkRetry(base,sessionId,actor,token,request) {
  const script = [
    'import json, os', 'from box_agent import AgentClient',
    'c = AgentClient(os.environ["BOX_SESSION"], os.environ["BOX_ACTOR"], os.environ["BOX_TOKEN"], os.environ["BOX_URL"])',
    'r = json.loads(os.environ["BOX_COMMAND"])',
    'view = c.equipment_commands()',
    'assert view["commands"][-1]["status"] == "pending" and view["assignments"][0]["readiness"] == "busy"',
    'params = r["params"]',
    'kw = {"work_operation": params["workOperation"]} if "workOperation" in params else {}',
    'assert c.execute_equipment(r["requestId"], r["objectId"], params["stage"], r["assignmentId"], r["targetTick"], r["expiresTick"], **kw)["duplicate"]',
  ].join('\n');
  await execFile('python3',['-c',script],{env:{...process.env,PYTHONPATH:join(__dirname,'../../sdk/python'),
    BOX_URL:base,BOX_SESSION:sessionId,BOX_ACTOR:actor,BOX_TOKEN:token,BOX_COMMAND:JSON.stringify(request)}});
}

async function verify(rules, sceneId, auxiliary, executionMode='agent') {
  const dir = mkdtempSync(join(tmpdir(),'3dbox-commands-'));
  const server = createServer({physicsBackend:rules==='rust'?'rust':'wasm',taskBackend:rules,
    communicationBackend:rules,navigationBackend:rules,journalDir:dir,replayJournal:true});
  try {
    await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
    const base = 'http://127.0.0.1:'+server.address().port;
    async function api(path, token, body, expected=200) {
      const r = await fetch(base+path,{method:body===undefined?'GET':'POST',headers:{'content-type':'application/json',
        ...(token?{authorization:'Bearer '+token}:{})},body:JSON.stringify(body)});
      const result = await r.json();
      assert.equal(r.status,expected,path+' '+(result.error??''));
      return result;
    }
    const source = await api('/sessions',null,{sceneId,executionMode,dispatchMode:'external'},201);
    const root = '/sessions/'+source.sessionId, admin = source.adminToken, frames = [source.world];
    const device = (id,op) => root+'/agents/'+id+'/'+op;
    const token = {};
    for(const id of ['drone-1','robot-1','vehicle-1'])
      token[id]=(await api(device(id,'credentials'),admin,{},201)).agentToken;
    const observer=(await api(root+'/observer/credentials',admin,{},201)).observerToken;
    const commands = id => device(id,'equipment-commands');
    await api(commands('robot-1'),undefined,undefined,401);
    await api(commands('robot-1'),observer,undefined,403);
    await api(commands('robot-1'),token['vehicle-1'],{},403);
    const idleView=await api(commands('robot-1'),token['robot-1']);
    assert.deepEqual(idleView.available,[]);
    assert.deepEqual(idleView.assignments,[]);
    const assign = (taskId,agentId) => api(root+'/assign',admin,{taskId,agentId});
    const step = async count => {
      const state=await api(root+'/step',admin,{count});
      frames.push(state.world);
      return state;
    };
    if (executionMode==='primitive') {
      await verifyPrimitive({rules,sceneId,api,source,root,admin,base,token,step,assign,device,commands,frames});
      return;
    }
    for (const taskId of ['inspect','confirm']) {
      const s=await assign(taskId,'drone-1');
      await api(device('drone-1','actions'),token['drone-1'],{requestId:taskId,type:'execute_task',taskId,
        targetTick:s.world.tick+1,expiresTick:s.world.tick+10});
      assert.equal((await step(50)).world.tasks.find(t=>t.id===taskId).status,'done');
    }
    const suffix=auxiliary?'-aux':'',objectId=auxiliary?'equipment-aux':'equipment-main';
    const orderOf = state => state.maintenanceOrder??state.maintenanceContention.orders.find(o=>o.equipmentId===objectId);
    let final, retry;
    for (const [stage,actor] of [['deliver','vehicle-1'],['repair','robot-1'],['verify','drone-1']]) {
      const taskId=stage+suffix, path=commands(actor);
      await assign(taskId,actor);
      const view=await api(path,token[actor]);
      assert.equal(view.available.length,1);
      const offer=view.available[0];
      assert.equal(offer.objectId,objectId);
      const {operation,...job}=offer;
      assert.deepEqual(view.assignments,[{...job,readiness:'ready'}]);
      const makeCommand = (id,assignmentId) => ({objectId,operation:'execute',params:{stage},
        assignmentId,requestId:id,targetTick:view.tick+1,expiresTick:view.tick+10});
      let request = makeCommand('run-'+stage,offer.assignmentId);
      if (stage==='repair') {
        assert.equal((await api(path,token[actor],{...request,actorId:'drone-1'},400)).error,'invalid_equipment_command');
        assert.equal((await api(path,token[actor],{...request,params:{stage:'verify'}},409)).error,'task_not_assigned');
        const revoked = makeCommand('revoked',offer.assignmentId);
        await api(path,token[actor],revoked);
        const revoke=await api(root+'/coordinator/revocations',admin,{taskId,agentId:actor,assignmentId:offer.assignmentId,
          observedTick:view.tick,requestId:'revoke-repair'});
        assert.equal(revoke.revocation.status,'accepted');
        await assign(taskId,actor);
        assert.equal((await api(path,token[actor],revoked)).command.status,'cancelled');
        assert.equal((await api(path,token[actor],request,409)).error,'assignment_changed');
        const reassigned=await api(path,token[actor]);
        assert.deepEqual(reassigned.assignments[0].handover,{previousAssignmentId:offer.assignmentId,
          interruptedTick:view.tick,reason:'task_revoked'});
        request.assignmentId=reassigned.available[0].assignmentId;
      }
      const [a,b]=await Promise.all([api(path,token[actor],request),api(path,token[actor],request)]);
      assert.notEqual(a.duplicate,b.duplicate);
      assert.deepEqual(a.command,b.command);
      assert.equal(a.command.status,'pending');
      if (rules==='js' && stage==='deliver') await checkSdkRetry(base,source.sessionId,actor,token[actor],request);
      const pending=await api(root,admin);
      frames.push(pending.world);
      assert.equal(orderOf(pending).commands.at(-1).requestId,request.requestId);
      assert.deepEqual((await api(path,token[actor])).available,[]);
      assert.equal((await api(path,token[actor],{...request,expiresTick:request.expiresTick+1},409)).error,'request_id_conflict');
      if(stage==='repair') {
        const fork=await api('/event-journals/'+source.sessionId+'/fork',admin,{revision:pending.revision},201);
        const forkRoot='/sessions/'+fork.sessionId;
        const receipt=await api(forkRoot+'/agents/'+actor+'/equipment-commands',fork.adminToken,request);
        assert(receipt.duplicate);
        const advanced=await api(forkRoot+'/step',fork.adminToken,{count:65});
        assert.equal(orderOf(advanced).commands.at(-1).status,'completed');
        assert.equal((await api(path,token[actor])).commands.at(-1).status,'pending');
      }
      const active=await step(1);
      assert.equal(orderOf(active).commands.at(-1).status,'accepted');
      final=await step(85);
      const done=(await api(path,token[actor])).commands;
      assert(done.every(c=>c.agentId===actor));
      assert.equal(done.at(-1).status,'completed');
      retry=()=>api(path,token[actor],request);
    }
    const order=orderOf(final);
    assert.equal(order.status,'accepted');
    assert.equal(order.consumedQuantity,1);
    assert.deepEqual(order.commands.map(c=>c.status),['completed','cancelled','completed','completed']);
    assert.deepEqual(order.evidence.map(e=>e.requestId),['run-deliver','run-deliver','run-repair','run-repair','run-verify']);
    if(auxiliary)assert.equal(final.maintenanceContention.orders[0].commands,undefined);
    assert((await retry()).duplicate);
    assert.equal((await api(root,admin)).revision,final.revision);
    const archive={format:'3dbox-prototype-v1',config:{sceneId,seed:42,policy:'nearest'},frames};
    validateArchive(archive);
    const bad=structuredClone(final.world);
    bad.events.find(e=>e.kind==='maintenance_command_submitted').assignmentId++;
    assert.throws(()=>validateArchive({...archive,frames:[bad]}),/记录格式/);
    if (auxiliary) {
      assert(final.maintenanceContention.stockExhausted);
      const branch=await api('/event-journals/'+source.sessionId+'/fork',admin,{
        revision:final.revision,intervention:'restock_maintenance_kit'},201);
      const basePath='/sessions/'+branch.sessionId, key=branch.adminToken;
      let state=branch;
      for(const [stage,actor] of [['deliver','vehicle-1'],['repair','robot-1'],['verify','drone-1']]) {
        await api(basePath+'/assign',key,{taskId:stage,agentId:actor});
        const path=basePath+'/agents/'+actor+'/equipment-commands';
        const view=await api(path,key), [offer]=view.available;
        assert.equal(offer.objectId,'equipment-main');
        await api(path,key,{objectId:offer.objectId,operation:offer.operation,params:{stage},
          assignmentId:offer.assignmentId,requestId:'restock-'+stage,targetTick:view.tick+1,expiresTick:view.tick+10});
        state=await api(basePath+'/step',key,{count:100});
      }
      const contention=state.maintenanceContention;
      assert.deepEqual(contention.orders[1],order);
      assert.equal(contention.orders[0].status,'accepted');
      assert.equal(contention.consumedQuantity,2);
      validateArchive({...archive,frames:[branch.world,state.world],maintenance_contention:contention});
    }
    console.log(rules,sceneId,order.status,order.commands.map(c=>c.status).join(', '));
  } finally {
    await new Promise(resolve=>server.close(resolve));
    rmSync(dir,{recursive:true,force:true});
  }
}

async function verifyPrimitive({rules,sceneId,api,source,root,admin,base,token,step,assign,device,commands,frames}) {
  const staged = rules==='js' || !!process.env.BOX_BACKEND_BIN;
  const stages = [
    ['inspect','drone-1',[null]], ['confirm','drone-1',[null]],
    ['deliver','vehicle-1',staged?['dock_pickup','load','dock_delivery','unload','handoff']:['load','handoff']],
    ['repair','robot-1',staged?['diagnose','remove','install','self_test']:['repair']],
    ['verify','drone-1',['verify']],
  ];
  const completed = [];
  let state = source;
  token['robot-2']=(await api(device('robot-2','credentials'),admin,{},201)).agentToken;
  for (const [stage,initialActor,operations] of stages) {
    let actor=initialActor;
    let handover;
    state=await assign(stage,actor);
    for (const workOperation of operations) {
      if (workOperation==='self_test') {
        const task=state.world.tasks.find(t=>t.id===stage);
        await api(root+'/coordinator/revocations',admin,{taskId:stage,agentId:actor,assignmentId:task.assignmentId,
          observedTick:state.world.tick,requestId:'transfer-test'});
        handover={previousAssignmentId:task.assignmentId,interruptedTick:state.world.tick,reason:'task_revoked'};
        actor='robot-2';
        state=await assign(stage,actor);
        const old=await api(commands(initialActor),token[initialActor]);
        assert.deepEqual(old.available,[]);
        assert.deepEqual(old.assignments,[]);
      }
      const path=commands(actor), actions=device(actor,'actions');
      const task=state.world.tasks.find(t=>t.id===stage);
      const request=()=>({objectId:'equipment-main',operation:'execute',params:{stage,workOperation},
        assignmentId:task.assignmentId,requestId:'work-'+(workOperation??stage),
        targetTick:state.world.tick+2,expiresTick:state.world.tick+25});
      const view=await api(path,token[actor]);
      let observed;
      if (workOperation) {
        assert.equal(view.assignments.length,1);
        [observed]=view.assignments;
        assert.equal(observed.workOperation,workOperation);
        assert.equal(observed.assignmentId,task.assignmentId);
        assert.deepEqual(observed.handover,handover);
        assert.equal(observed.readiness,observed.withinReach?'ready':'out_of_reach');
        if (handover) {
          assert.equal(observed.withinReach,false);
          assert.deepEqual(view.commands,[]);
        }
      } else {
        assert.deepEqual(view.assignments,[]);
        observed=(await api(root+'/observations/'+actor,token[actor])).assignedTasks.find(t=>t.id===stage);
      }
      if (!observed.withinReach) {
        assert.deepEqual((await api(path,token[actor])).available,[]);
        if (workOperation) assert.equal((await api(path,token[actor],request(),409)).error,'out_of_reach');
        if (['deliver','repair'].includes(stage)) assert(Array.isArray(observed.approachPoint));
        const [x,y]=observed.approachPoint??observed.waypoint;
        await api(actions,token[actor],{requestId:'move-'+(workOperation??stage),type:'move',target:{x,y},
          targetTick:state.world.tick+1,expiresTick:state.world.tick+20});
        if (workOperation) assert.equal((await api(path,token[actor])).assignments[0].readiness,'busy');
        state=await step(75);
        const arrival=state.world.actions.at(-1);
        assert.equal(arrival.status,'completed',JSON.stringify({arrival,observed}));
      }
      const input=request();
      if (!workOperation) {
        await api(actions,token[actor],{requestId:stage,type:'work_task',taskId:stage,targetTick:input.targetTick,expiresTick:input.expiresTick});
        state=await step(15);
        assert.equal(state.world.tasks.find(t=>t.id===stage).status,'done');
        continue;
      }
      const [offer]=(await api(path,token[actor])).available;
      assert.equal(offer?.workOperation,workOperation,JSON.stringify(state.world.actions.at(-1)));
      assert.equal(offer.assignmentId,input.assignmentId);
      assert.equal((await api(path,token[actor],{...input,params:{stage}},400)).error,'invalid_equipment_command');
      const wrong={stage,workOperation:workOperation==='verify'?'load':'verify'};
      assert.equal((await api(path,token[actor],{...input,params:wrong},409)).error,'operation_out_of_order');
      const queued=await api(path,token[actor],input);
      assert.equal(queued.command.status,'pending');
      const busy=await api(path,token[actor]);
      assert.equal(busy.assignments[0].readiness,'busy');
      assert.deepEqual(busy.available,[]);
      assert.equal((await api(path,token[actor],{...input,params:wrong},409)).error,'request_id_conflict');
      assert.equal((await api(actions,token[actor],{requestId:'overlap-'+workOperation,type:'work_task',taskId:stage,
        targetTick:input.targetTick-1,expiresTick:input.expiresTick},409)).error,'task_execution_busy');
      if (workOperation==='load') {
        const pending=await api(root,admin);
        const branch=await api('/event-journals/'+source.sessionId+'/fork',admin,{revision:pending.revision},201);
        const forkRoot='/sessions/'+branch.sessionId;
        assert((await api(forkRoot+'/agents/'+actor+'/equipment-commands',branch.adminToken,input)).duplicate);
        const advanced=await api(forkRoot+'/step',branch.adminToken,{count:15});
        assert.equal(advanced.maintenanceOrder.commands.at(-1).status,'completed');
        assert.equal(advanced.world.part.carrierId,actor);
        await recoverDroppedKit(api,base,branch,advanced,staged);
        assert.equal((await api(path,token[actor])).commands.at(-1).status,'pending');
        if (staged) await checkSdkRetry(base,source.sessionId,actor,token[actor],input);
      }
      state=await step(16);
      const retry=await api(path,token[actor],input);
      assert(retry.duplicate);
      assert.equal(retry.command.status,'completed',JSON.stringify(retry));
      completed.push(retry.command);
    }
  }
  const order=state.maintenanceOrder;
  assert.deepEqual((await api(commands('drone-1'),token['drone-1'])).assignments,[]);
  assert.equal(order.status,'accepted');
  assert.equal(order.consumedQuantity,1);
  assert.deepEqual(order.commands,completed);
  assert.deepEqual(order.evidence.map(e=>e.requestId),['work-load','work-handoff',
    staged?'work-install':'work-repair',staged?'work-self_test':'work-repair','work-verify']);
  if (staged) assert.equal(order.evidence.find(e=>e.stage==='self_test').agentId,'robot-2');
  const archive={format:'3dbox-prototype-v1',config:{sceneId,seed:42,policy:'nearest'},frames};
  validateArchive(archive);
  const bad=structuredClone(state.world);
  bad.events.find(e=>e.workOperation==='load').workOperation='handoff';
  assert.throws(()=>validateArchive({...archive,frames:[bad]}),/记录格式/);
  console.log(rules,'primitive',order.status,order.commands.map(c=>c.workOperation).join(', '));
}

async function recoverDroppedKit(api,base,branch,loaded,staged) {
  const root='/sessions/'+branch.sessionId, admin=branch.adminToken, taskId='deliver';
  const previous=loaded.world.tasks.find(t=>t.id===taskId);
  await api(root+'/agents/vehicle-1/actions',admin,{type:'move',target:{x:96,y:102},requestId:'haul',
    targetTick:loaded.world.tick+1,expiresTick:loaded.world.tick+30});
  await api(root+'/step',admin,{count:18});
  const fault=await api(root+'/fault',admin,{agentId:'vehicle-1'});
  assert.equal(fault.world.part.location,'ground');
  assert.notDeepEqual(fault.world.part.position,loaded.world.chargingStation);
  const agentId='vehicle-2', actorRoot=root+'/agents/'+agentId;
  const token=(await api(actorRoot+'/credentials',admin,{},201)).agentToken;
  const assigned=await api(root+'/assign',admin,{taskId,agentId});
  const view=await api(actorRoot+'/equipment-commands',token);
  assert.deepEqual(view.available,[]);
  assert.deepEqual(view.commands,[]);
  const [job]=view.assignments;
  assert.equal(job.readiness,'out_of_reach');
  assert.equal(job.workOperation,staged?'dock_pickup':'load');
  assert.deepEqual(job.waypoint,fault.world.part.position);
  assert.deepEqual(job.handover,{previousAssignmentId:previous.assignmentId,interruptedTick:fault.world.tick,reason:'device_fault'});
  const copy=await api('/event-journals/'+branch.sessionId+'/fork',admin,{revision:assigned.revision},201);
  const copyRoot='/sessions/'+copy.sessionId;
  assert.deepEqual(await api(copyRoot+'/agents/'+agentId+'/equipment-commands',copy.adminToken),view);
  await api(copyRoot+'/low-energy',copy.adminToken,{agentId,level:3});
  await api(copyRoot+'/assign',copy.adminToken,{taskId,agentId:'vehicle-3'});
  const third=await api(copyRoot+'/agents/vehicle-3/equipment-commands',copy.adminToken);
  assert.deepEqual(third.assignments[0].handover,{previousAssignmentId:job.assignmentId,interruptedTick:view.tick,reason:'low_energy_replan'});
  const [x,y]=job.approachPoint;
  const clearance=Math.hypot(x-job.waypoint[0],y-job.waypoint[1]);
  assert(clearance>1.6 && clearance<=4);
  const moveScript=[
    'import os', 'from box_agent import AgentClient',
    'c = AgentClient(os.environ["BOX_SESSION"], os.environ["BOX_AGENT"], os.environ["BOX_TOKEN"], os.environ["BOX_URL"])',
    'view = c.equipment_commands()', 'job, = view["assignments"]',
    'assert job["readiness"] == "out_of_reach"',
    'c.move_to("recover-kit", *job["approachPoint"], view["tick"] + 1, view["tick"] + 25)',
  ].join('\n');
  await execFile('python3',['-c',moveScript],{env:{...process.env,PYTHONPATH:join(__dirname,'../../sdk/python'),
    BOX_URL:base,BOX_SESSION:branch.sessionId,BOX_AGENT:agentId,BOX_TOKEN:token}});
  const moved=await api(root+'/step',admin,{count:50});
  assert.equal(moved.world.actions.at(-1).status,'completed');
  for (const expected of staged?['dock_pickup','load']:['load']) {
    const arrived=await api(actorRoot+'/equipment-commands',token);
    const [offer]=arrived.available;
    assert.equal(offer?.workOperation,expected,JSON.stringify(arrived.assignments));
    await api(actorRoot+'/equipment-commands',token,{objectId:offer.objectId,operation:'execute',params:{stage:offer.stage,workOperation:expected},
      requestId:'recovery-'+expected,assignmentId:offer.assignmentId,targetTick:arrived.tick+1,expiresTick:arrived.tick+10});
    await api(root+'/step',admin,{count:8});
  }
  const resumed=await api(actorRoot+'/equipment-commands',token);
  assert.equal(resumed.assignments[0].workOperation,staged?'dock_delivery':'handoff');
  assert.deepEqual(resumed.assignments[0].waypoint,previous.target);
  assert.equal(resumed.commands.at(-1).status,'completed');
  assert.equal((await api(root,admin)).world.part.carrierId,agentId);
}
(async()=>{
  await verify('js','industrial-park-v2',false);
  await verify('rust','industrial-park-contention-v1',true);
  await verify('js','industrial-park-v2',false,'primitive');
  if (!process.env.BOX_BACKEND_BIN) await verify('rust','industrial-park-v2',false,'primitive');
})().catch(e=>{console.error(e);process.exitCode=1});
