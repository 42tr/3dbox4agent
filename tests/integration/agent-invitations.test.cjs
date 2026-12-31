'use strict';
// Exercise the public Console proxy, isolated Control DB and real World together.
const assert = require('node:assert/strict');
const {randomUUID} = require('node:crypto');
const {DatabaseSync} = require('node:sqlite');
const {setTimeout:delay} = require('node:timers/promises');
const path = require('node:path');
const {startEvaluationServer} = require('../../scripts/lib/evaluation-server');
const {driveRun} = require('../../packages/control/src/transport-agent');
const templates = require('../../packages/control/schemas/quick-tests.v1.json');

(async()=>{
  const password = randomUUID();
  const server = await startEvaluationServer({password});
  const base = server.consoleBase, root = '/runs/v1/invitations';
  const manage = base+'/console-api'+root, agent = base+'/control'+root;
  const park = {scene_id:'industrial-park-v2',seed:42,physics_mode:'kinematic'};
  const db = new DatabaseSync(path.join(server.dir,'control','control.sqlite3'));
  db.exec('PRAGMA busy_timeout=5000');
  const count = table=>db.prepare('SELECT count(*) AS n FROM '+table).get().n;
  async function request(url,{body,token,cookie,method=body?'POST':'GET',origin,expected=200}={}) {
    const res=await fetch(url,{method,redirect:'error',signal:AbortSignal.timeout(35000),
      headers:{'content-type':'application/json',...(token?{authorization:'Bearer '+token}:{}),
        ...(cookie?{cookie}:{}),...(origin?{origin}:{})},body:body&&JSON.stringify(body)});
    const data=await res.json();
    assert.equal(res.status,expected,[method,url,res.status,data.code].join(' '));
    if(expected===200)assert.match(res.headers.get('cache-control'),/no-store/);
    return data;
  }
  try{
    const login = await fetch(base+'/auth/login',{method:'POST',headers:{'content-type':'application/json',origin:base},
      body:JSON.stringify({username:'admin',password})});
    assert.equal(login.status,200);
    const cookie=login.headers.get('set-cookie').split(';')[0];
    const admin=(suffix,options={})=>request(manage+suffix,{origin:base,cookie,...options});
    const issue=(body=park,expected=200)=>admin('',{body,expected});
    const claim=(token,body,expected=200)=>request(agent+'/claim',{body,token,expected});
    const ageInvitation=(id,seconds)=>db.prepare(
      'UPDATE task_invitations SET created_at=created_at-?, expires_at=expires_at-? WHERE id=?'
    ).run(seconds,seconds,id);
    const req={request_id:randomUUID()};
    await request(manage,{body:park,origin:base,expected:401});
    await request(manage,{body:park,cookie,expected:403});
    await admin('/claim',{body:req,expected:404});
    await admin('/tools/box_get_run',{body:{},expected:404});
    await request(agent+'/claim',{cookie,body:req,expected:401});
    await claim(server.operator,req,401);
    const integration=await server.request('/runs/v1/integrations',server.operator,{label:'existing'});
    await server.request(root,integration.token,park,403);
    await issue({...park,objective:{type:'scene_completed'}},400);
    assert.equal((await issue({...park,scene_id:'unknown-scene-v1'},409)).code,'scene_not_supported');
    const unused=await issue();
    assert.equal(unused.expires_at-unused.server_time,600);
    assert.equal((await admin('/'+unused.id,{method:'DELETE'})).status,'revoked');
    await claim(unused.code,req,410);
    const waiting=await issue();
    // A six-minute-old invitation must still be claimable after a restart.
    ageInvitation(waiting.id,6*60);
    const before=await admin('/'+waiting.id);
    assert.equal(before.status,'waiting');
    assert(!('code' in before));
    assert.equal(count('task_runs'),0);
    for(const body of [{request_id:'not-random'},{request_id:'00000000-0000-0000-0000-000000000000'},{...req,seed:9}]){
      await claim(waiting.code,body,400);
    }
    await server.request(root+'/'+waiting.id,integration.token,undefined,403);
    await server.request('/runs/v1/capabilities',waiting.code,undefined,401);
    await server.restartControl();
    const [first,retry]=await Promise.all([claim(waiting.code,req),claim(waiting.code,req)]);
    assert.equal(first.run.run_id,retry.run.run_id);
    assert(first.access_token===retry.access_token);
    assert.equal(first.tools_url,agent+'/tools/');
    const {run_id}=first.run;
    const link=new URL(first.run.console_url);
    const watch=new URLSearchParams(link.hash.slice(1)).get('watch');
    assert.match(watch,/^[a-f0-9]{64}$/);
    assert.equal(first.run.console_url,base+'/#run='+run_id+'&watch='+watch);
    assert.equal(first.run.console_url,retry.run.console_url);
    const shared=base+'/control/runs/v1/watch/'+run_id;
    const read=(suffix='',options={})=>request(shared+suffix,{token:watch,...options});
    for(const secret of [first.access_token,waiting.code,req.request_id,server.operator,integration.token]){
      assert(!link.href.includes(secret));
    }
    // No operator cookie or Agent bearer is needed. Neither one substitutes
    // for the run-specific link, and the link cannot be used for management.
    await request(shared,{cookie,expected:401});
    await read('',{token:first.access_token,expected:401});
    await read('',{token:integration.token,expected:404});
    await read('',{origin:'https://example.org',expected:403});
    await read('/report',{expected:409});
    const panel=await read();
    assert.equal(panel.run_id,run_id);
    assert.equal(panel.can_observe,true);
    assert.doesNotMatch(JSON.stringify(panel),/owner_id|owner_label|control_epoch|session|token|creation_key|credentials|console_url/);
    const access=await read('/observer');
    assert.deepEqual(Object.keys(access).sort(),['format','observerToken','sessionId']);
    assert.notEqual(access.observerToken,watch);
    const forbiddenStep=await fetch(base+'/control/sessions/'+access.sessionId+'/step',{
      method:'POST',headers:{authorization:'Bearer '+access.observerToken,'content-type':'application/json'},
      body:JSON.stringify({count:1}),
    });
    assert.equal(forbiddenStep.status,403);
    await request(base+'/console-api/runs/v1/runs/'+run_id,{token:watch,expected:401});
    await server.request('/runs/v1/runs',watch,undefined,401);
    await server.request('/runs/v1/runs/'+run_id+'/commands/cancel_run',watch,{},401);
    await request(agent+'/tools/box_get_run',{body:{run_id},token:watch,expected:401});
    assert.equal((await fetch(shared+'/observer',{method:'POST',headers:{authorization:'Bearer '+watch}})).status,405);
    assert.equal(first.run.config.max_ticks,1000);
    assert.equal(first.run.config.max_wall_seconds,900);
    assert.equal(first.run.config.idle_timeout_seconds,300);
    assert.equal(first.run.config.seed,42);
    assert.equal(first.run.tick,0);
    assert.equal(first.run.objective.type,'scene_completed');
    assert.equal(count('task_runs'),1);
    assert.equal(count('integrations'),1);
    assert.equal((await claim(waiting.code,{request_id:randomUUID()},409)).code,'already_claimed');
    await admin('/'+waiting.id,{method:'DELETE',expected:409});
    const active=await admin('/'+waiting.id);
    assert.equal(active.status,'running');
    assert.equal(active.run_id,run_id);
    assert.equal(active.control_epoch,first.run.control_epoch);
    assert.equal(active.console_path,'/'+link.hash);
    assert.equal(active.tick,0);
    assert.deepEqual(first.tools.map(t=>t.name).sort(),['box_advance','box_assign_task','box_get_run','box_observe','box_submit_action']);
    const variants=first.tools.find(t=>t.name==='box_submit_action').inputSchema.properties.action.oneOf;
    assert.deepEqual(variants.map(x=>x.properties.type.enum),[['execute_task']]);
    const checkProjection=run=>{
      assert(!JSON.stringify(run).match(/admin_token|observer_token|creation_key|credentials|recording_context|owner_id|owner_label|sourceSha256/));
      assert.equal(run.run_id,run_id);
      assert.equal(run.scene_id,park.scene_id);
      assert(Number.isInteger(run.world_revision)&&Number.isInteger(run.control_epoch));
    };
    checkProjection(first.run);
    for(const secret of [waiting.code,req.request_id,first.access_token]){
      assert(!JSON.stringify(active).includes(secret));
      const stored=['task_invitations','task_runs','run_events'].map(table=>db.prepare('SELECT * FROM '+table).all());
      assert(!JSON.stringify(stored).includes(secret));
    }
    const call=(name,body,expected=200)=>request(first.tools_url+'box_'+name,{body,token:first.access_token,expected});
    for(const tool of ['create_run','cancel_run','start_evaluation_trial','get_events','resume_run']){
      await call(tool,{run_id},403);
    }
    await call('get_run',{run_id:randomUUID()},403);
    await call('submit_action',{run_id,control_epoch:1,agent_id:'robot',
      action:{type:'scan',requestId:randomUUID(),targetTick:1,expiresTick:40}},409);
    await server.request('/runs/v1/runs/'+run_id,first.access_token,undefined,401);
    await server.request('/runs/v1/integrations',first.access_token,undefined,401);
    await server.request('/runs/v1/tools/box_get_run',first.access_token,{run_id},401);
    await server.restartControl();
    const replay=await claim(waiting.code,req);
    assert(replay.access_token===first.access_token);
    assert.equal(replay.run.run_id,run_id);
    assert.equal(replay.run.console_url,first.run.console_url);
    assert.equal((await read('/observer')).sessionId,access.sessionId);
    // Claim expiration must not invalidate the already bound run.
    db.prepare('UPDATE task_invitations SET expires_at=0 WHERE id=?').run(waiting.id);
    await claim(waiting.code,req,410);
    const resumed=await call('get_run',{run_id});
    checkProjection(resumed);
    const done=await driveRun(call,resumed,tasks=>tasks,[],{onProgress:checkProjection});
    checkProjection(done);
    assert.equal(done.result.success,true);
    assert.equal(done.tick,110);
    assert.equal(done.archive_status,'ready');
    assert.equal((await call('get_run',{run_id})).console_url,first.run.console_url);
    assert.deepEqual((await admin('/'+waiting.id)).result,done.result);
    const archived=await read();
    assert.equal(archived.can_observe,false);
    assert.equal(archived.archive_status,'ready');
    await read('/observer',{expected:409});
    const report=await read('/report');
    assert.equal(report.frames.at(-1).tick,done.tick);
    const stream=await fetch(shared+'/events/stream?after=1',{
      headers:{authorization:'Bearer '+watch},signal:AbortSignal.timeout(15000),
    });
    assert.equal(stream.status,200);
    assert.match(stream.headers.get('cache-control'),/no-store/);
    const raw=await stream.text();
    const events=raw.split(/\r?\n/).filter(l=>l.startsWith('data:')).map(l=>JSON.parse(l.slice(5)));
    assert.equal(events[0].seq,2);
    assert.equal(events.at(-1).seq,archived.event_cursor);
    assert.equal(events.at(-1).kind,'run.finished');
    const caughtUp=await fetch(shared+'/events/stream?after='+archived.event_cursor,{
      headers:{authorization:'Bearer '+watch},signal:AbortSignal.timeout(5000),
    });
    assert.equal(caughtUp.status,204);
    assert.equal((await read('/events/stream?after='+(archived.event_cursor+1),{expected:400})).code,'invalid_run_cursor');
    assert(events.some(e=>e.kind==='tool.started'&&e.payload.agent_id));
    assert.doesNotMatch(raw,/actor_id|world_session_id|request_id|command_id|credentials|observerToken/);
    for(const key of [watch,access.observerToken,first.access_token,waiting.id]){
      assert(!raw.includes(key)&&!JSON.stringify(report).includes(key));
    }
    await call('observe',{run_id,view:'coordinator'},403);
    await call('advance',{run_id},403);
    db.prepare("UPDATE task_runs SET body=json_set(body,'$.finished_at',0) WHERE id=?").run(run_id);
    await call('get_run',{run_id},401);
    assert.equal((await read()).archive_status,'ready');
    const expired=await issue();
    ageInvitation(expired.id,10*60);
    assert.equal((await admin('/'+expired.id)).status,'expired');
    await claim(expired.code,req,410);
    const next=await issue({...park,seed:0,physics_mode:'rapier',scene_id:'industrial-park-contention-v1'});
    const race=await Promise.all([randomUUID(),randomUUID()].map(request_id=>fetch(agent+'/claim',{
      method:'POST',headers:{authorization:'Bearer '+next.code,'content-type':'application/json'},body:JSON.stringify({request_id})
    })));
    assert.deepEqual(race.map(r=>r.status).sort(),[200,409]);
    const winner=await race.find(r=>r.ok).json();
    assert.equal(winner.run.config.physics_mode,'rapier');
    assert.equal(winner.run.config.seed,0);
    assert.deepEqual(winner.run.objective.task_ids,['verify']);
    assert.equal(count('task_runs'),2);
    assert.equal(count('integrations'),1);
    // The status panel is an observer. Polling it cannot renew the idle budget.
    db.prepare("UPDATE task_runs SET body=json_set(body,'$.last_active',0) WHERE id=?").run(winner.run.run_id);
    let idle;
    for(let i=0;i<60;i++){
      idle=await admin('/'+next.id);
      if(idle.status==='timeout')break;
      await delay(150);
    }
    assert.equal(idle.status,'timeout');
    assert.equal(idle.reason,'idle_timeout');
    assert.equal(idle.archive_status,'ready');
    const settings={...park,physics_mode:'rapier',seed:4294967295};
    const last=await issue(settings);
    const receipt=await claim(last.code,{request_id:randomUUID()});
    assert.equal(receipt.run.config.seed,settings.seed);
    assert.equal(receipt.run.config.physics_mode,'rapier');
    const stop={run_id:receipt.run.run_id,request_id:randomUUID(),control_epoch:receipt.run.control_epoch};
    await server.request('/runs/v1/tools/box_cancel_run',server.operator,stop);
    await request(receipt.tools_url+'box_advance',{body:{run_id:stop.run_id},token:receipt.access_token,expected:403});
    assert(['stopping','cancelled'].includes((await admin('/'+last.id)).status));
    // Authorization and template binding also hold on the MCP lookup route.
    const lookup='/runs/v1/prompt-runs/'+last.id;
    await server.request(lookup,integration.token,undefined,403);
    await server.request(lookup,server.operator,undefined,400);
    assert.equal((await server.request('/runs/v1/prompt-runs/'+randomUUID())).run,null);
    // One request may be copied to more than one preconfigured Agent. Never
    // mix their results or expose another identity's data in the projection.
    const input={request_id:randomUUID(),scene_id:park.scene_id,objective:templates[park.scene_id].objective,
      config:{seed:park.seed,physics_mode:park.physics_mode,execution_mode:'agent',dispatch_mode:'external'}};
    const byRequest='/runs/v1/prompt-runs/'+input.request_id;
    const create=token=>server.request('/runs/v1/tools/box_create_run',token,input);
    const one=await create(integration.token);
    const single=await server.request(byRequest);
    assert.equal(single.run.run_id,one.run_id);
    assert.equal(single.run.control_epoch,one.control_epoch);
    assert.equal(single.run.console_path,'/'+new URL(one.console_url).hash);
    const mcpWatch=new URLSearchParams(new URL(one.console_url).hash.slice(1)).get('watch');
    assert.match(mcpWatch,/^[a-f0-9]{64}$/);
    assert.notEqual(mcpWatch,watch);
    const mcpLink=base+'/control/runs/v1/watch/'+one.run_id;
    assert.equal((await request(mcpLink,{token:mcpWatch})).run_id,one.run_id);
    for(const part of ['','/observer','/report','/events/stream']){
      await request(mcpLink+part,{token:watch,expected:404});
      await read(part,{token:mcpWatch,expected:404});
    }
    assert(!('owner_id' in single.run || 'credentials' in single.run));
    const other=await server.request('/runs/v1/integrations',server.operator,{label:'other'});
    const two=await create(other.token);
    assert.notEqual(one.run_id,two.run_id);
    assert.deepEqual(await server.request(byRequest),{ambiguous:true});
    // Recover after the controller accepted an assignment but exited before
    // submitting the action. Neither the original proof nor the bearer is
    // available to the replacement controller.
    const garden=await issue({...park,scene_id:'garden-maze-v1'});
    const originalProof={request_id:randomUUID()};
    const original=await claim(garden.code,originalProof);
    const mazeId=original.run.run_id;
    const target={run_id:mazeId};
    const resumePath='/'+garden.id+'/resume';
    const replace=(expected=200)=>admin(resumePath,{body:target,expected});
    const invoke=(grant,name,body,expected=200)=>request(grant.tools_url+'box_'+name,
      {body,token:grant.access_token,expected});
    const assignment={...target,control_epoch:original.run.control_epoch,expected_revision:original.run.world_revision,
      task_id:'rose',agent_id:'rover-1',request_id:randomUUID()};
    const decision=await invoke(original,'assign_task',assignment);
    assert.equal(decision.decision.status,'accepted');
    assert.equal(decision.tick,0);
    assert.equal(decision.world_revision,1);
    assert.deepEqual(decision.run,{...target,tick:0,control_epoch:1,world_revision:1});
    const runCount=count('task_runs');
    const lastActivity=()=>db.prepare("SELECT json_extract(body,'$.last_active') AS t FROM task_runs WHERE id=?").get(mazeId).t;
    await request(manage+resumePath,{body:target,origin:base,expected:401});
    await request(manage+resumePath,{body:target,cookie,expected:403});
    await server.request(root+resumePath,integration.token,target,403);
    await server.request(root+resumePath,original.access_token,target,401);
    await admin(resumePath,{body:{run_id:one.run_id},expected:404});
    const expiredResume=await replace();
    db.prepare('UPDATE task_invitation_resumes SET expires_at=0 WHERE run=?').run(mazeId);
    await claim(expiredResume.code,{request_id:randomUUID()},410);
    db.prepare("UPDATE task_runs SET body=json_set(body,'$.last_active',json_extract(body,'$.last_active')-90) WHERE id=?").run(mazeId);
    const activeAt=lastActivity();
    // A spectator must not extend an idle Agent's deadline.
    const mazeWatch=new URLSearchParams(new URL(original.run.console_url).hash.slice(1)).get('watch');
    for(const part of ['','/observer'])await request(base+'/control/runs/v1/watch/'+mazeId+part,{token:mazeWatch});
    assert.equal(lastActivity(),activeAt);
    const replacement=await replace();
    assert.equal(replacement.run_id,mazeId);
    assert.equal(replacement.expires_at,activeAt+300);
    assert(!('access_token' in replacement));
    assert.equal(lastActivity(),activeAt);
    assert.equal((await invoke(original,'get_run',target)).world_revision,1);
    await server.restartControl();
    const beforeClaim=lastActivity();
    const proof={request_id:randomUUID()};
    const [handoff,retried]=await Promise.all([claim(replacement.code,proof),claim(replacement.code,proof)]);
    assert.equal(lastActivity(),beforeClaim);
    assert(handoff.access_token===retried.access_token&&handoff.access_token!==original.access_token);
    assert.equal(handoff.run.console_url,original.run.console_url);
    assert.equal(handoff.run.deadline,original.run.deadline);
    assert.equal(handoff.run.tick,0);
    assert.equal(handoff.run.world_revision,1);
    assert.deepEqual(handoff.tools,original.tools);
    await claim(replacement.code,{request_id:randomUUID()},409);
    await claim(garden.code,originalProof,409);
    await invoke(original,'get_run',target,401);
    await invoke(handoff,'get_run',{run_id:one.run_id},403);
    const identity={...target,control_epoch:handoff.run.control_epoch};
    assert.equal(handoff.run.config.execution_mode,'primitive');
    assert(!JSON.stringify(handoff.tools).includes('execute_task'));
    const drive=fields=>({...identity,agent_id:'rover-1',action:{requestId:randomUUID(),targetTick:1,expiresTick:80,...fields}});
    for(const invalid of [{type:'execute_task',taskId:'rose'},{type:'move',target:{x:68,y:176}},{type:'charge'}]){
      assert.equal((await invoke(handoff,'submit_action',drive(invalid),409)).code,'invalid_arguments');
    }
    const observation=await invoke(handoff,'observe',{...target,view:'agent',agent_id:'rover-1'});
    assert.equal(observation.observation.assignedTasks[0].withinReach,false);
    const action=drive({type:'move',direction:observation.observation.moves[0]});
    const submitted=await invoke(handoff,'submit_action',action);
    assert.equal(submitted.action.status,'pending');
    assert.equal(submitted.tick,0);
    const step=await invoke(handoff,'advance',{...identity,request_id:randomUUID(),
      expected_revision:submitted.world_revision,max_ticks:1});
    assert.equal(step.tick,1);
    // A cached command must carry its own tick, even after a later advance.
    assert.deepEqual(await invoke(handoff,'assign_task',assignment),decision);
    assert.deepEqual(await invoke(handoff,'submit_action',action),submitted);
    db.prepare('UPDATE task_invitations SET expires_at=0 WHERE id=?').run(garden.id);
    const nextCode=await replace();
    const nextProof={request_id:randomUUID()};
    const continued=await claim(nextCode.code,nextProof);
    assert.equal(continued.run.tick,1);
    assert.equal(continued.run.run_id,mazeId);
    await invoke(handoff,'get_run',target,401);
    assert.equal(count('task_runs'),runCount);
    const adminView=await admin('/'+garden.id);
    const saved=JSON.stringify([adminView,...['task_invitations','task_invitation_resumes','task_runs','run_commands','run_events']
      .map(table=>db.prepare('SELECT * FROM '+table).all())]);
    for(const secret of [replacement.code,proof.request_id,handoff.access_token,nextCode.code,nextProof.request_id,continued.access_token]){
      assert(!saved.includes(secret),'no cleartext recovery credentials in storage or status');
    }
    await server.request('/runs/v1/tools/box_cancel_run',server.operator,{...identity,request_id:randomUUID()});
    await replace(409);
    await claim(nextCode.code,nextProof,409);
    console.log('Invitation recovery kept the same World and budgets, rotated access and preserved command receipts');
    console.log('Single-use invitations, proxy isolation, retries, restart, expiry, scoped tools and real run passed');
  }finally{
    db.close();
    await server.close();
  }
})().catch(error=>{console.error(error);process.exitCode=1});
