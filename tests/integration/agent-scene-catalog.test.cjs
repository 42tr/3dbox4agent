'use strict';

// Real World / Control sessions, with the same task templates the Console sends.
const assert = require('node:assert/strict');
const {randomUUID} = require('node:crypto');
const {startEvaluationServer} = require('../../scripts/lib/evaluation-server');
const {driveRun, mcpClient} = require('../../packages/control/src/transport-agent');
const templates = require('../../packages/control/schemas/quick-tests.v1.json');
const engine = require('../../packages/world/src/world-core');

async function testScene(server, mcp, scene_id, mode, physics_mode) {
  const {objective} = templates[scene_id], seed = 42;
  const {scenes} = await mcp('get_capabilities', {scene_id});
  const scene={...engine.getScene(scene_id)};
  const garden=scene_id==='garden-maze-v1';
  if (garden) {
    delete scene.obstacles;
    scene.execution_modes=['primitive'];
    scene.direction_only=true;
  }
  assert.deepEqual(scenes, [scene]);
  let run, call;
  if (mode === 'invite') {
    const root = '/runs/v1/invitations';
    const invite = await server.request(root, server.operator, {scene_id, seed, physics_mode});
    assert.deepEqual(invite.objective, objective);
    const claim = await server.request(root+'/claim', invite.code, {request_id:randomUUID()});
    run = claim.run;
    call = async (name, body) => {
      const reply = await server.request(root+'/tools/box_'+name, claim.access_token, body);
      assert.equal(reply.run_id, run.run_id);
      for (const key of ['control_epoch','world_revision','tick']) {
        assert(Number.isInteger(reply[key]), scene_id+' '+name+' '+key);
        if (name !== 'get_run') assert.equal(reply[key],reply.run[key]);
      }
      return reply;
    };
  } else {
    call = mcp;
    run = await call('create_run', {request_id:randomUUID(), scene_id, objective,
      config:{seed, physics_mode, execution_mode:garden?'primitive':'agent', dispatch_mode:'external'}});
  }
  assert.equal(run.scene_id, scene_id);
  assert.deepEqual(run.objective.task_ids, objective.task_ids ?? scenes[0].tasks.map(t=>t.id));
  assert.equal(run.config.physics_mode, physics_mode);
  assert.equal(run.tick, 0);
  const result = await driveRun(call, run, tasks => scene_id === 'industrial-park-contention-v1'
    ? tasks.filter(task => !task.id.endsWith('-aux')) : tasks);
  console.log(mode, physics_mode, scene_id, result.status, result.tick, result.result?.reason || result.reason, result.archive_status);
  assert.equal(result.result?.success, true, scene_id);
  assert.equal(result.archive_status, 'ready', scene_id);
}

(async()=>{
  assert.deepEqual(Object.keys(templates).sort(), [...engine.sceneIds].sort());
  const server = await startEvaluationServer();
  try {
    const {token} = await server.request('/runs/v1/integrations', server.operator, {label:'All task scenes'});
    const mcp = mcpClient(server.controlBase+'/mcp/control', token);
    const capabilities = await mcp('get_capabilities', {});
    assert.deepEqual(capabilities.scenes.map(s=>s.id).sort(), [...engine.sceneIds].sort());
    assert.deepEqual(capabilities.permissions.roles.slice().sort(),
      [...new Set(capabilities.scenes.flatMap(scene=>scene.agents.map(a=>a.role)))].sort());
    for (const id of Object.keys(templates)) {
      await testScene(server, mcp, id, 'invite', 'kinematic');
      await testScene(server, mcp, id, 'mcp', 'rapier');
    }
  } finally {
    await server.close();
  }
})().catch(error=>{console.error(error);process.exitCode=1});
