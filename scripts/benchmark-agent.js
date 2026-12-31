'use strict';

// Real Control, World, SQLite and replay journal, isolated from deployed data.
// Compare the same seeded local-sensor pilot with and without combined steps.
const {randomUUID} = require('node:crypto');
const {statSync} = require('node:fs');
const {join} = require('node:path');
const {setTimeout:delay} = require('node:timers/promises');
const {startEvaluationServer} = require('./lib/evaluation-server');
const {exploreGarden} = require('../tests/fixtures/maze-explorer.cjs');
const {driveRun} = require('../packages/control/src/transport-agent');

const rounded = ms => Math.round(ms*100)/100;
function stats(values) {
  const sorted = [...values].sort((a,b)=>a-b);
  const p = fraction => rounded(sorted[Math.ceil(fraction*sorted.length)-1]);
  return {count:values.length,p50:p(.5),p95:p(.95),p99:p(.99),total:rounded(values.reduce((s,n)=>s+n,0))};
}

async function main() {
  const [mode='legacy',preset,seed='42'] = process.argv.slice(2);
  const extraRttMs = Number(process.env.BOX_BENCH_RTT_MS || 0);
  if (!Number.isSafeInteger(extraRttMs) || extraRttMs < 0 || extraRttMs > 1000)
    throw Error('BOX_BENCH_RTT_MS must be an integer from 0 to 1000');
  const explore=mode!=='invite';
  const maze_difficulty=explore?(preset||'hard'):undefined;
  const scene_id=explore?'garden-maze-v1':preset||'industrial-park-v2';
  if (!['legacy','step','invite'].includes(mode) || explore&&!['easy','normal','hard'].includes(maze_difficulty)
    || !/^\d+$/.test(seed) || Number(seed)>4294967295)
    throw Error('Usage: node scripts/benchmark-agent.js [legacy|step] [easy|normal|hard] [seed] or invite [scene_id] [seed]');
  const server = await startEvaluationServer({releaseOnly:true});
  try {
    const root = '/runs/v1/invitations';
    const invitation = await server.request(root,server.operator,{
      scene_id,seed:Number(seed),physics_mode:'kinematic',...(explore?{maze_mode:'explore',maze_difficulty}:{})
    });
    const grant = await server.request(root+'/claim',invitation.code,{request_id:randomUUID()});
    if (mode==='step'&&!grant.tools.some(t=>t.name==='box_step')) throw Error('box_step is unavailable');
    const samples = new Map();
    let stopAt;
    async function call(name,body) {
      const start = performance.now();
      const response = await server.request(root+'/tools/box_'+name,grant.access_token,body);
      // The pilot is sequential. Add one delay per response, never per
      // internal World tick. This also counts toward the real wall budget.
      if (extraRttMs) await delay(extraRttMs);
      const end = performance.now();
      if (!samples.has(name)) samples.set(name,[]);
      samples.get(name).push(end-start);
      if (response.run?.status==='stopping') stopAt??=end;
      return response;
    }
    const start = performance.now();
    const {run,visited} = explore?await exploreGarden(call,grant.run,mode==='step')
      :{run:await driveRun(call,grant.run,tasks=>scene_id==='industrial-park-contention-v1'
        ?tasks.filter(task=>!task.id.endsWith('-aux')):tasks)};
    if (!run.result?.success||run.archive_status!=='ready') throw Error('run did not complete with a replay');
    const end = performance.now();
    const archiveBytes = statSync(join(server.dir,'control','task-'+run.run_id+'.json')).size;
    const decisionCalls=[...samples].reduce((n,[name,times])=>n+(name==='get_run'?0:times.length),0);
    console.log(JSON.stringify({mode,scene_id,maze_difficulty,seed:Number(seed),extraRttMs,tick:run.tick,moves:visited?.length,decisionCalls,
      score:run.maze_score,archiveBytes,executionMs:rounded((stopAt??end)-start),totalMs:rounded(end-start),
      toolsMs:Object.fromEntries([...samples].map(([name,times])=>[name,stats(times)]))}));
  } finally {
    await server.close();
  }
}
main().catch(error=>{ console.error(error);process.exitCode=1; });
