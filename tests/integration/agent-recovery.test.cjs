'use strict';

// Real Control and World. Faults occur after World committed the change,
// which distinguishes reconciliation from a simple retry before dispatch.
const assert = require('node:assert/strict');
const {randomUUID} = require('node:crypto');
const {DatabaseSync} = require('node:sqlite');
const {join} = require('node:path');
const {setTimeout:delay} = require('node:timers/promises');
const {startEvaluationServer} = require('../../scripts/lib/evaluation-server');
const {worldRelay} = require('../fixtures/survey-relay');
const {action,localView,privateMap} = require('../fixtures/maze-explorer.cjs');

async function until(load,ready,attempts=100){
  for(let n=0;n<attempts;n++){
    const value=await load();
    if(ready(value)) return value;
    await delay(120);
  }
  throw Error('expected run transition was not observed');
}

(async()=>{
  const server=await startEvaluationServer({worldRelay});
  const {request,operator,relay}=server;
  const root='/runs/v1/invitations';
  const db=new DatabaseSync(join(server.dir,'control','control.sqlite3'));
  db.exec('PRAGMA busy_timeout=5000');
  try{
    const offer={scene_id:'garden-maze-v1',seed:42,physics_mode:'kinematic',maze_mode:'explore',maze_difficulty:'hard'};
    const invite=await request(root,operator,offer);
    const grant=await request(root+'/claim',invite.code,{request_id:randomUUID()});
    const {run_id,control_epoch}=grant.run;
    const token=grant.access_token,identity={run_id,control_epoch};
    const status=()=>request(root+'/'+invite.id);
    const call=(tool,body,status)=>request(root+'/tools/box_'+tool,token,body,status);
    const get=()=>call('get_run',{run_id});
    const observe=()=>call('observe',{run_id,...localView});
    assert(grant.tools.some(t=>t.name==='box_step'));
    assert.equal(grant.run.budget.max_actions,1800);
    assert.equal(grant.run.budget.remaining_ticks,3600);
    assert.equal((await status()).agent_stage,'claimed');
    assert.equal((await get()).budget.idle_timeout_seconds,600);
    db.prepare("UPDATE task_runs SET body=json_set(body,'$.last_active',unixepoch()-320) WHERE id=?").run(run_id);
    await delay(1200);
    assert.equal((await status()).status,'running');
    const first=await observe();
    assert.equal(first.budget.idle_timeout_seconds,300);
    assert.equal(first.observation.battery,88);
    assert.equal((await status()).agent_stage,'observed');
    assert.equal((await get()).budget.idle_timeout_seconds,300);
    function move(v){
      return {...identity,agent_id:'rover-1',expected_revision:v.world_revision,
        action:action(v.observation.tick,{type:'move',direction:v.observation.moves[0]})};
    }
    const a=move(first);
    assert.equal((await call('step',{...a,expected_revision:99},409)).code,'revision_conflict');
    assert.equal((await call('step',{...a,agent_id:'other'},409)).code,'invalid_arguments');
    const accepted=await call('step',a);
    privateMap(accepted);
    assert.equal(accepted.run.tick,4);
    assert.equal(accepted.run.budget.remaining_actions,1799);
    assert.equal(accepted.run.budget.remaining_ticks,3596);
    assert.deepEqual(accepted.observation,(await observe()).observation);
    assert.equal((await status()).agent_stage,'executing');
    assert.equal((await call('step',{...a,expected_revision:4},409)).code,'request_id_conflict');
    const b=move(accepted);
    relay.loseResponse('/step');
    assert.equal((await call('step',b,502)).code,'outcome_unknown');
    const pending=await get();
    assert.equal(pending.phase,'reconciling');
    assert.deepEqual(pending.recovery.input,b);
    assert.equal(pending.recovery.tool,'box_step');
    assert(!JSON.stringify(await status()).includes(b.action.requestId));
    const rejected=await call('step',move(accepted),409);
    assert.equal(rejected.code,'run_reconciling');
    assert.equal(rejected.retryable,true);
    assert.match(rejected.message,/box_get_run/);
    const confirmed=await until(get,r=>!r.recovery);
    assert.equal(confirmed.phase,'waiting_for_agent');
    assert.equal(confirmed.tick,5);
    assert.equal((await call('step',b)).executed,1);
    assert.deepEqual(await call('step',a),accepted);
    assert.equal((await get()).tick,5,'retry must not move again');

    const advance=revision=>({...identity,request_id:randomUUID(),expected_revision:revision,max_ticks:4,until:['action_finished','failure']});
    // Restart Control in the gap between committing a tick and receiving its receipt.
    const held=relay.holdResponse('/step');
    const advanceInput=advance(confirmed.world_revision);
    const inflight=call('advance',advanceInput).catch(()=>null);
    try{
      await Promise.race([held.received,inflight.then(()=>{throw Error('step never reached World')})]);
      await server.restartControl();
    }finally{held.release()}
    await inflight;
    const afterRestart=await until(get,r=>!r.recovery);
    assert.equal(afterRestart.tick,6);
    assert.equal(afterRestart.phase,'waiting_for_agent');
    assert.equal((await call('advance',advanceInput)).executed,1);
    const finish=await call('advance',advance(afterRestart.world_revision));
    assert.equal(finish.tick,8);
    const c=move(await observe());
    const abort=new AbortController();
    const wait=relay.holdResponse('/step');
    const disconnected=fetch(server.controlBase+root+'/tools/box_step',{
      method:'POST',headers:{authorization:'Bearer '+token,'content-type':'application/json'},
      body:JSON.stringify(c),signal:abort.signal
    }).catch(()=>null);
    try{
      await Promise.race([wait.received,disconnected.then(()=>{throw Error('missing step')})]);
      abort.abort();
      await disconnected;
    }finally{wait.release()}
    const retry=await call('step',c);
    assert.equal(retry.tick,12);
    assert.equal(retry.run.budget.remaining_actions,1797);
    assert.deepEqual(await call('step',c),retry);

    // A lost action receipt uses the same World action ID even on restart.
    const d=move(retry);
    delete d.expected_revision;
    relay.loseResponse('/actions');
    assert.equal((await call('submit_action',d,502)).code,'outcome_unknown');
    await server.restartControl();
    const recovered=await until(get,r=>!r.recovery);
    assert.equal(recovered.tick,12);
    assert.equal(recovered.budget.remaining_actions,1796);
    assert.equal((await observe()).observation.pending_action.requestId,d.action.requestId);
    assert.equal((await call('submit_action',d)).action.requestId,d.action.requestId);
    assert.equal(db.prepare("SELECT COUNT(*) n FROM run_commands WHERE json_extract(body,'$.status')='pending'").get().n,0);
    assert.equal(db.prepare("SELECT count(*) n FROM run_events WHERE json_extract(body,'$.payload.automatic')=1 AND json_extract(body,'$.kind')='tool.completed'").get().n,3);
    // A paused pending write must remain paused when World is unavailable
    // at startup. Returning World must not trigger a write behind the operator.
    const waiting=advance(recovered.world_revision);
    relay.reject('/step',503,'temporarily_unavailable');
    assert.equal((await call('advance',waiting,502)).code,'outcome_unknown');
    const paused=await request('/runs/v1/tools/box_pause_run',operator,{...identity,request_id:randomUUID()});
    const sessionId=db.prepare("SELECT json_extract(body,'$.session.id') id FROM task_runs WHERE id=?").get(run_id).id;
    const down=relay.reject('/sessions/'+sessionId,503,'world_unavailable',1,'GET');
    await server.restartControl();
    assert.equal(down.remaining,0);
    assert.equal((await get()).phase,'paused');
    assert.equal((await get()).recovery,undefined);
    const resumed=await request('/runs/v1/tools/box_resume_run',operator,{run_id,control_epoch:paused.control_epoch,request_id:randomUUID()});
    assert.equal(resumed.phase,'reconciling');
    const prefix=await call('advance',waiting);
    assert.equal(prefix.executed,0);
    assert.equal(prefix.tick,12);
    await request('/runs/v1/tools/box_cancel_run',operator,{run_id,control_epoch:resumed.control_epoch,request_id:randomUUID()});
    const end=await until(status,v=>v.status==='cancelled');
    assert.equal(end.archive_status,'ready');
    const report=await request('/runs/v1/runs/'+run_id+'/report');
    assert.equal(report.frames.at(-1).actions.length,4);
    assert.equal(report.frames.at(-1).tick,12);
    // A definitive limit error stops immediately. An unconfirmed command
    // gets three attempts with the same identity, then a specific end reason.
    for(const [code,reason,count] of [['action_limit','action_limit',1],
      ['world_unavailable','command_confirmation_failed',4]]){
      const offer2=await request(root,operator,offer);
      const other=await request(root+'/claim',offer2.code,{request_id:randomUUID()});
      const {run_id,control_epoch}=other.run;
      const send=(name,body,expected)=>request(root+'/tools/box_'+name,other.access_token,{run_id,...body},expected);
      const obs=await send('observe',localView);
      const failure=relay.reject('/actions',count===1?409:503,code,count);
      const result=await send('step',{...move(obs),run_id,control_epoch},count===1?409:502);
      assert.equal(result.code,count===1?code:'outcome_unknown');
      const stopped=await until(()=>send('get_run',{}),v=>v.status==='failed',290);
      assert.equal(stopped.reason,reason);
      assert.equal(stopped.tick,0);
      assert.equal(stopped.archive_status,'ready');
      assert.equal(failure.remaining,0);
      assert.equal(db.prepare('SELECT COUNT(*) n FROM run_commands WHERE run=?').get(run_id).n,1);
      assert.equal(db.prepare("SELECT COUNT(*) n FROM run_commands WHERE run=? AND json_extract(body,'$.status')='pending'").get(run_id).n,0);
      assert.equal((await request('/runs/v1/runs/'+run_id+'?view=panel')).reason,reason);
    }
    console.log('Agent command replay, restart, lost replies, disconnected caller, retry ceiling and budgets passed');
  }finally{
    db.close();
    await server.close();
  }
})().catch(error=>{console.error(error);process.exitCode=1});
