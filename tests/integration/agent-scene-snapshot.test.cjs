'use strict';

// Exercise both operators' scene submission routes and the public task API
// against isolated World and Control processes, including a Control restart.
const assert = require('node:assert/strict');
const {randomUUID, createHash} = require('node:crypto');
const {DatabaseSync} = require('node:sqlite');
const path = require('node:path');
const {startEvaluationServer} = require('../../scripts/lib/evaluation-server');
const {driveRun, mcpClient} = require('../../packages/control/src/transport-agent');
const {objective} = require('../../packages/control/schemas/custom-test.v1.json');
const engine = require('../../packages/world/src/world-core');
const {unwrapArchive} = require('../../packages/world/src/replay');

function snapshot() {
  const world = engine.getScene('garden-maze-v1');
  world.id = 'custom-inspection';
  world.name = '私人场景配置';
  world.agents[0].role = 'cart';
  // Coordinator and device credentials must remain independent.
  world.agents[0].spawns[0].id = 'coordinator';
  world.tasks = [{...world.tasks[0], role:'cart', target:[128,246]}];
  const scene_json = JSON.stringify(engine.normalizeScene(world), null, 10);
  assert(Buffer.byteLength(scene_json) > 16384);
  return {scene_id:world.id, seed:47, physics_mode:'kinematic', scene_json};
}

(async()=>{
  const server = await startEvaluationServer();
  const {request, operator} = server;
  const db = new DatabaseSync(path.join(server.dir, 'control', 'control.sqlite3'));
  db.exec('PRAGMA busy_timeout=5000');
  const enroll = (label, flags) => request('/runs/v1/integrations', operator, {label,...flags});
  const mcp = token => mcpClient(server.controlBase+'/mcp/control', token);
  const test = snapshot();
  const {scene_id, seed, physics_mode, scene_json} = test;
  const scene_sha256 = createHash('sha256').update(scene_json).digest('hex');
  const request_id = randomUUID();
  const query = {scene_id, scene_request_id:request_id};
  const input = {scene_id, request_id, scene_sha256, objective,
    config:{seed, physics_mode, dispatch_mode:'external', execution_mode:'agent'}};
  const prompts = '/runs/v1/prompt-runs/'+request_id, invitations = '/runs/v1/invitations';
  const noScene = value => {
    assert(!/私人场景配置|scene_json|scene_prompt|obstacles/.test(JSON.stringify(value)));
  };
  try {
    const {token} = await enroll('Regular integration');
    const call = mcp(token);
    const legacy = await enroll('Previously issued token');
    const previous = {...legacy.integration, scenes:['industrial-park-v2','industrial-park-contention-v1'], roles:['vehicle','drone','robot']};
    delete previous.scene_snapshots;
    db.prepare('UPDATE integrations SET body=? WHERE id=?').run(JSON.stringify(previous), previous.id);
    const restricted = [legacy, await enroll('Evaluation', {evaluation_only:true}), await enroll('Transport', {transport_demo:true})];
    for (const identity of restricted) {
      const client = mcp(identity.token);
      await assert.rejects(client('get_capabilities', {scene_id:'garden-maze-v1'}), {code:'scene_not_supported'});
      await assert.rejects(client('get_capabilities', query), {code:'forbidden'});
      await assert.rejects(client('create_run', input), {code:'forbidden'});
    }
    const prior = await mcp(legacy.token)('get_capabilities', {});
    assert.deepEqual(prior.scenes.map(s=>s.id), previous.scenes);
    assert(!(await call('get_capabilities', {})).scenes.some(s=>s.id===scene_id));
    await assert.rejects(call('get_capabilities', query), {code:'scene_not_supported'});
    await assert.rejects(call('create_run', input), {code:'scene_not_supported'});
    await request(prompts, token, test, 403);
    await request(invitations, token, test, 403);
    const invalid = async (body, code) => assert.equal((await request(invitations,operator,body,409)).code,code);
    await invalid({...test, scene_id:'garden-maze-v1'},'scene_id_reserved');
    await invalid({...test, scene_id:'other-scene'},'invalid_task_scene');
    await invalid({...test, scene_json:scene_json.padEnd(60001)},'scene_too_large');
    const invite = await request(invitations, operator, test);
    assert.equal(invite.scene_sha256, scene_sha256);
    noScene(invite);
    const receipt = await request(prompts, operator, test);
    assert.deepEqual(receipt,{request_id, scene_id, scene_sha256});
    assert.deepEqual(await request(prompts, operator, test), receipt);
    assert.equal((await request(prompts, operator, {...test, seed:48},409)).code, 'request_id_conflict');
    assert.equal(db.prepare('SELECT count(*) AS n FROM task_runs').get().n, 0);
    await server.restartControl();
    const {scenes,experiments} = await call('get_capabilities', query);
    assert.deepEqual(scenes,[{id:scene_id,scene_sha256,objective,task_ids:['rose']}]);
    assert.deepEqual(experiments,[]);
    await assert.rejects(call('get_capabilities', {scene_id}), {code:'scene_not_supported'});
    for (const change of [{config:{...input.config, seed:48}}, {scene_sha256:'0'.repeat(64)}, {objective:{...objective, instruction:'other'}}]) {
      await assert.rejects(call('create_run', {...input, ...change}), {code:'scene_version_changed'});
    }
    const claim = await request(invitations+'/claim', invite.code, {request_id:randomUUID()});
    noScene(claim);
    assert.equal(claim.run.scene_sha256, scene_sha256);
    const temporary = (name, body) => request(invitations+'/tools/box_'+name, claim.access_token, body);
    assert.equal((await driveRun(temporary, claim.run, tasks=>tasks)).result.success, true);
    const run = await call('create_run', input);
    noScene(run);
    assert.equal(run.scene_sha256, scene_sha256);
    const run_id = run.run_id;
    await call('observe', {run_id, view:'coordinator'});
    const device = await call('observe', {run_id, view:'agent', agent_id:'coordinator'});
    assert.equal(device.observation.self.role, 'cart');
    const result = await driveRun(call, run, tasks=>tasks);
    assert.equal(result.result.success, true);
    assert.equal(result.archive_status,'ready');
    const path = '/runs/v1/runs/'+run_id+'/report';
    await request(path, token, undefined, 403);
    const {archive:report} = unwrapArchive(await request(path, operator));
    assert.equal(report.config.scene.name, '私人场景配置');
    assert.equal(report.config.scene.id, scene_id);
    const status = await request(prompts);
    noScene(status);
    assert.equal(status.run.run_id, run_id);
    db.prepare('UPDATE task_scene_prompts SET created_at=0 WHERE request=?').run(request_id);
    assert.equal((await call('create_run',input)).run_id,run_id);
    const other = mcp((await enroll('New integration')).token);
    await assert.rejects(other('create_run',input), {code:'scene_not_supported'});
    await assert.rejects(other('get_run',{run_id}), {code:'forbidden'});
    console.log('Custom scenes passed for pinned invitations, MCP, restricted scopes, expiry, restart, device credentials and replay');
  } finally {
    db.close();
    await server.close();
  }
})().catch(error=>{console.error(error);process.exitCode=1});
