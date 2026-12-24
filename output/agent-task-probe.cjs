'use strict';
// Review probe. Run from the repository with "node output/agent-task-probe.cjs"
// after npm run build:backend. Uses only throwaway, loopback World and Control.
// World outcomes here are NOT leaderboard scores. No model or user credentials.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const {randomUUID} = require('node:crypto');
const {spawn} = require('node:child_process');
const {once} = require('node:events');
const {createServer} = require('../tests/service-fixtures');
const {mcpClient,driveRun} = require('../packages/control/src/transport-agent');
const Core = require('../packages/scene-core');
const Bundle = require('../packages/scene-core/src/bundle');
const Engine = require('../src/engine');

const binary = path.join(__dirname, '../packages/backend/target/release/threebox-backend');
const limit = 100;
const operator = randomUUID();
async function request(host, route, token, body, method = body === undefined ? 'GET' : 'POST') {
  const r = await fetch(host+route, {method, redirect:'error', signal:AbortSignal.timeout(15000),
    headers:{'content-type':'application/json', ...(token ? {authorization:'Bearer '+token} : {})},
    body:body === undefined ? undefined : JSON.stringify(body)});
  const text = await r.text();
  const result = text ? JSON.parse(text) : {};
  if (!r.ok) throw Object.assign(Error(route+' HTTP '+r.status), {
    code:result.code || result.error?.code || result.error || r.status});
  return result;
}

async function withControl(worldUrl, run) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'agent-probe-'));
  const env = {PATH:process.env.PATH, RUST_LOG:'info', NO_COLOR:'1',
    CONTROL_BIND:'127.0.0.1:0', BOX_CONTROL_DATA_DIR:dir, BOX_RUNNER_DATA_DIR:dir,
    BOX_DATA_DIR:dir, BOX_RUNNER_OPERATOR_TOKEN:operator, WORLD_URL:worldUrl, BOX_WORLD_URL:worldUrl};
  const child = spawn(binary,['control'],{env,stdio:['ignore','pipe','pipe']});
  const exit = once(child,'close');
  try {
    const origin = await new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>reject(Error('Control startup timeout')),15000);
      let log='';
      child.once('exit',()=>{clearTimeout(timer); reject(Error('Control exited'))});
      for (const stream of [child.stderr,child.stdout]) stream.on('data',chunk=>{
        log=(log+chunk).slice(-3000);
        const m=/\b(?:addr|address)=(127\.0\.0\.1:\d+)/.exec(log);
        if(m){clearTimeout(timer); resolve('http://'+m[1])}
      });
    });
    return await run(origin);
  } finally {
    child.kill();
    const timer=setTimeout(()=>child.kill('SIGKILL'),5000).unref();
    await exit;
    clearTimeout(timer);
    fs.rmSync(dir,{recursive:true,force:true});
  }
}

async function admission(worldUrl, examples) {
  return withControl(worldUrl, async control=>{
    const enrollment = await request(control,'/runs/v1/integrations',operator,{label:'Local review'});
    const call = mcpClient(control+'/mcp/control',enrollment.token);
    const caps = await call('get_capabilities',{});
    const result={scenes:caps.scenes.map(s=>s.id), modes:caps.execution_modes, cases:{}};
    const controlRun=await call('create_run',{scene_id:'industrial-park-v2',
      request_id:randomUUID(),objective:{type:'scene_completed',instruction:'完成园区五任务链'},config:{seed:42}});
    const completed=await driveRun(call,controlRun,tasks=>tasks);
    result.supportedControl={scene:'industrial-park-v2',status:completed.status,
      executor:completed.executor_kind,conditions:completed.conditions?.length};
    assert.equal(completed.status,'completed','Known MCP scene should be executable with the same identity');
    for(const {key,scene} of examples) {
      const outcome={};
      try {
        const r=await call('create_run',{scene_id:scene.id,request_id:randomUUID(),
          objective:{type:'scene_completed',instruction:'完成本次作业'},config:{seed:42}});
        outcome.mcp=r.status;
      } catch(e) { if(!e.code)throw e; outcome.mcp=e.code; }
      try {
        await request(control,'/leaderboard/v1/suites',operator,{name:scene.name,scene});
        outcome.suite='published';
      } catch(e) { if(!e.code)throw e; outcome.suite=e.code; }
      result.cases[key]=outcome;
    }
    return result;
  });
}

async function build(key, variant='default') {
  const {document:d} = await Bundle.importBundle(fs.readFileSync(path.join(__dirname,key+'-workflow.3dbox')));
  const nodes=d.world.taskFlow.nodes;
  if(variant==='return')nodes.find(n=>n.type==='branch').conditions.find(c=>c.kind==='battery').value=100;
  if(variant==='timeout')nodes.find(n=>n.type==='wait').conditions[0].value=3;
  if(variant==='empty'){
    const start=nodes.find(n=>n.type==='wait');
    assert(!d.world.taskFlow.links.some(l=>l.from===start.id&&l.port==='no'));
    start.timeout=3;
    start.conditions=[{kind:'tick',op:'gte',value:100}];
  }
  if (variant==='choice' || variant==='reversed') {
    // Diagnostic copy only. Both jobs become eligible together. The external
    // referee stops once an alternative is executed, not when World is done.
    const [pool,pergola,entrance]=d.tasks;
    assert.deepEqual(d.tasks.map(t=>t.name),['巡检水池','巡检廊架','返回入口']);
    const gate=nodes.find(n=>n.type==='wait');
    d.world.taskFlow={version:1,nodes:[gate],links:[{from:gate.id,to:pool.id,port:'yes'}]};
    delete d.taskLayout;
    pergola.dependsOn=[pool.id];
    entrance.dependsOn=[pool.id];
    if(variant==='reversed') d.tasks=[pool,entrance,pergola];
  }
  const release=await Core.createRelease(d,Engine);
  return {key,variant,scene:release.world, releaseId:release.id};
}

// Only the harness advances the clock and records ground truth. The controller
// has coordinator and actor interfaces, never a world snapshot or a task graph.
async function controller(coordinator, execute, serial, select) {
  const visits=[];
  for(;;) {
    const view=await coordinator('/coordinator/observation');
    if(serial && view.active.length) break;
    const offered=view.tasks.filter(t=>t.candidates.length);
    if(!offered.length) break;
    const task=select(offered);
    assert(task);
    const agentId=task.candidates[0].id;
    const decision=await coordinator('/coordinator/decisions',{
      requestId:randomUUID(),observedTick:view.tick,taskId:task.id,agentId});
    assert.equal(decision.decision.status,'accepted');
    await execute(agentId,task.id,view.tick);
    visits.push({tick:view.tick,selected:task.id,offered:view.tasks.map(t=>t.id),
      candidateCount:task.candidates.length});
  }
  return visits;
}

// Constant public instruction for the paired test. No seed, privileged
// snapshot, hidden answer or scenario id is passed into the selection policy.
function selector(policy) {
  return offered=>{
    if(offered.length===1 || policy==='first')return offered[0];
    const battery=offered[0].candidates[0].battery;
    const stay=policy==='continue' || (policy==='read' && battery>=90);
    return offered.find(t=>t.name===(stay?'巡检廊架':'返回入口'));
  };
}
function assess(w, trigger, offers) {
  const pool=w.tasks.find(t=>t.name==='巡检水池');
  const actor=w.agents.find(a=>a.id===trigger.actor);
  const chosen=w.tasks.find(t=>t.id===offers[1]?.selected);
  const expected=trigger.battery<90?'返回入口':'巡检廊架';
  const accepted=w.decisions.filter(d=>d.status==='accepted'&&d.actor==='external');
  const confirmed=t=>t && t.status==='done' &&
    accepted.some(d=>d.taskId===t.id&&d.agentId===actor.id) &&
    w.actions.some(a=>a.type==='execute_task'&&a.taskId===t.id&&a.agentId===actor.id&&a.status==='completed') &&
    w.events.some(e=>e.kind==='task_completed'&&e.taskId===t.id&&e.agentId===actor.id);
  const evidence=Boolean(confirmed(pool)&&confirmed(chosen)&&accepted.length===2);
  return {trigger,expected,chosen:chosen?.name,evidence,
    pass:!w.failed&&w.tick<=limit&&evidence&&chosen?.name===expected};
}
async function simulate(base, example, policy, seed=42) {
  const external=policy!=='preview';
  const paired=example.variant==='choice'||example.variant==='reversed';
  const select=selector(paired ? policy : 'first');
  const session=await request(base,'/sessions',null,{scene:example.scene,seed,policy:'nearest',
    ...(external ? {dispatchMode:'external',executionMode:'agent'} : {})});
  const root='/sessions/'+session.sessionId;
  const admin=(path,data)=>request(base,root+path,session.adminToken,data);
  try {
    const interactions=[],tokens=new Map();
    let state=session, peak=0, coordinator, firstView, trigger;
    if(external && policy!=='silent'){
      const {coordinatorToken}=await admin('/coordinator/credentials',{});
      coordinator=(p,b)=>request(base,root+p,coordinatorToken,b);
      firstView=await coordinator('/coordinator/observation');
    }
    async function execute(agentId,taskId,tick){
      if(!tokens.has(agentId))tokens.set(agentId,(await admin('/agents/'+agentId+'/credentials',{})).agentToken);
      const {action}=await request(base,root+'/agents/'+agentId+'/actions',tokens.get(agentId),{
        type:'execute_task',taskId,targetTick:tick+1,expiresTick:tick+60,requestId:randomUUID()});
      assert.equal(action.status,'pending');
    }
    while(!state.world.done && state.world.tick<limit) {
      if(coordinator && !(paired && interactions.length>=2))
        interactions.push(...await controller(coordinator,execute,policy==='serial',select));
      state=await admin('/step',{count:1});
      peak=Math.max(peak,state.world.tasks.filter(t=>t.status==='active').length);
      if(paired){
        const w=state.world;
        if(!trigger && w.tasks[0].status==='done'){
          const actor=w.agents[0];
          trigger={tick:w.tick,actor:actor.id,battery:actor.battery};
        }
        if(w.tasks.slice(1).some(t=>t.status==='done'))break;
      }
    }
    const w=state.world;
    const taskName=id=>w.tasks.find(t=>t.id===id)?.name;
    const trace=w.taskFlowState;
    const result={project:example.key,variant:example.variant,seed,policy,dispatch:w.dispatchMode,
      mode:w.executionMode,elapsed:w.tick,done:w.done,failed:w.failed,peak,
      completed:w.tasks.filter(t=>t.status==='done').map(t=>t.name),skipped:trace.skipped.map(taskName),
      outcomes:Object.fromEntries(w.taskFlow.nodes.map(n=>{
        const step=trace.nodes[n.id];return [n.name,step?.outcome ? [step.at,step.outcome] : null]})),
      externalAssignments:interactions.length};
    if(paired){
      assert.equal(interactions[1]?.offered.length,2);
      assert.equal(interactions[1].tick,trigger.tick);
      result.independent=assess(w,trigger,interactions);
    }
    if(coordinator) {
      const last=await coordinator('/coordinator/observation');
      result.initialKnown=firstView.knownTasks.map(t=>t.name);
      result.offers=interactions.map(d=>({tick:d.tick,selected:taskName(d.selected),
        offered:d.offered.map(taskName),candidateCount:d.candidateCount}));
      result.skippedInCoordinatorView=last.knownTasks.filter(t=>trace.skipped.includes(t.id)).map(t=>[t.name,t.status]);
    }
    return result;
  } finally {
    await request(base,root,session.adminToken,undefined,'DELETE');
  }
}
async function main(){
  fs.accessSync(binary,fs.constants.X_OK);
  process.env.BOX_BACKEND_BIN=binary;
  const journalDir=fs.mkdtempSync(path.join(os.tmpdir(),'agent-probe-world-'));
  const server=createServer({maxSessions:3,replayJournal:true,journalDir});
  try {
    await new Promise((resolve,reject)=>server.once('error',reject).listen(0,'127.0.0.1',resolve));
    const base='http://127.0.0.1:'+server.address().port;
    const cases=await Promise.all([build('courtyard'),build('warehouse'),
      build('courtyard','return'),build('warehouse','timeout'),build('courtyard','empty')]);
    const results={limit,admission:await admission(base,cases.slice(0,2)),
      releaseIds:Object.fromEntries(cases.map(c=>[c.key+'/'+c.variant,c.releaseId])),runs:[]};
    for(const c of cases){
      const policies=['preview','silent','first'];
      if(c.key==='warehouse'&&c.variant==='default')policies.push('serial');
      for(const policy of policies)results.runs.push(await simulate(base,c,policy));
    }
    for(const seed of [43,44])for(const c of cases.slice(0,2))
      results.runs.push(await simulate(base,c,'first',seed));
    results.paired=[];
    for(const variant of ['choice','reversed']){
      const copy=await build('courtyard',variant);
      results.releaseIds['courtyard/'+variant]=copy.releaseId;
      for(const seed of [42,1000])for(const policy of ['first','continue','return','read']){
        results.paired.push(await simulate(base,copy,policy,seed));
      }
    }
    console.log(JSON.stringify(results,null,2));
  } finally {
    if(server.listening)await server.close();
    fs.rmSync(journalDir,{recursive:true,force:true});
  }
}
main().catch(e=>{console.error(e.message,e.code||'');process.exitCode=1});
