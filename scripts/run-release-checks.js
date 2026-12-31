'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {parseArgs} = require('node:util');
const {readSuite,runTests} = require('./run-tests');

const native = ['npm run build','npm run build:rust-physics'];
const backend = [...native,'npm run build:backend:debug'];
const control = [...backend,'cargo build --locked --manifest-path packages/control-server/Cargo.toml'];

// Build the executable once for these regressions. The SDK fixtures also
// launch its gRPC gateway when the World under test is the JS reference.
const backendTests = new Set([
  'integration/standalone','runner-token-reload','server-bind','event-journal',
  'scene-geometry-sdk','surface-server','operating-power-server',
  'rescue-search-process','fleet-fault-server','rescue-server',
].map(name=>'node tests/'+name+'.test.js'));

function releaseGroups({reuseImage=false}={}) {
  const groups = new Map();
  function add(name,setup,chromium=false) {
    const group = {name,setup,chromium,commands:[]};
    groups.set(name,group);
    return group.commands;
  }
  const shards = Array.from({length:4},(_,i)=>add('default-'+(i+1),native));
  const world = add('sim-world',native);
  const action = add('sim-action',native);
  const rust = add('rust-backend',backend);
  const server = add('control',control);
  const browser = add('task-browser',control,true);
  const agent = add('agent-evaluation',backend,true);

  // Partition the existing suite, so a new default test also runs before release.
  let index = 0;
  for (const command of readSuite('tests/default.suite')) {
    if (/tests\/(rust-world-advance|surface-world)\.test\.js$/.test(command)) world.push(command);
    else if (/tests\/(rust-action-advance|echelon-world)\.test\.js$/.test(command)) action.push(command);
    else if (backendTests.has(command)) rust.push(command);
    else if (command.includes('tests/world-service-only-ui.test.js')) browser.push(command);
    else if (/tests\/(evaluation|survey)-report\.test\.js/.test(command)) agent.push(command);
    else if (command.includes('tests/release-checks.test.js')) server.push(command);
    else shards[index++%shards.length].push(command);
  }
  rust.push('cargo test --locked --manifest-path packages/backend/Cargo.toml','node tests/backend-contracts.js',
    'node tests/integration/camera-reuse.test.cjs',
    'node tests/integration/journal-download.test.cjs');
  server.push('npm run typecheck:ui','node tests/integration/runner.test.js','node tests/integration/task-runs.test.js');
  server.push('python3 tests/local_auto_update_test.py',
    'node tests/integration/agent-clients.test.cjs','node tests/integration/agent-recovery.test.cjs');
  browser.push(
    'node tests/archive-integrity.test.js',
    'node tests/integration/console-assets.test.cjs',
    'node tests/integration/live-history.test.cjs',
    'node tests/integration/run-pages.test.cjs',
    'node tests/integration/agent-connect-browser.test.cjs',
    'node tests/integration/agent-quick-test-browser.test.cjs',
    'node tests/photo-modeling-ui.test.js',
    'node tests/task-scenes-ui.test.js',
    'node tests/console-workspace-ui.test.js',
    'node tests/integration/task-runs-browser.test.cjs',
  );
  agent.push(
    'node tests/integration/agent-invitations.test.cjs',
    'node tests/integration/garden-exploration.test.cjs',
    'node --test tests/survey-review.test.js',
    'cargo test --locked --manifest-path packages/control-server/Cargo.toml',
    'node tests/integration/transport-evaluation.test.js',
    'node tests/integration/leaderboard.test.js',
    'node tests/integration/survey.test.js',
    'node tests/integration/survey-browser.test.cjs',
    'node tests/integration/first-survey-browser.test.cjs',
    'node tests/integration/comparison-cli.test.js',
    'node tests/integration/transport-browser.test.cjs',
    'node tests/integration/leaderboard-browser.test.cjs',
    'npm run eval:compare -- --local --manifest "$BOX_TEST_MANIFEST" --gate --out "$BOX_COMPARISON_OUTPUT/route"',
  );
  add('container',[]).push('npm run test:container-standalone'+(reuseImage?' -- --no-build':''));
  return [...groups.values()];
}

async function main(args) {
  const {values,positionals} = parseArgs({args,allowPositionals:true,options:{
    list:{type:'boolean'},matrix:{type:'boolean'},'reuse-image':{type:'boolean'},
  }});
  const groups = releaseGroups({reuseImage:values['reuse-image']});
  if (values.matrix) {
    const include = groups.filter(g=>g.name!=='container').map(({name,chromium})=>({name,chromium}));
    console.log(JSON.stringify({include}));
    return;
  }
  const selected = new Set(positionals.length?positionals:groups.map(g=>g.name));
  for (const name of selected) {
    if (!groups.some(g=>g.name===name)) throw Error('Unknown release group '+name);
  }
  if (values['reuse-image'] && (!selected.has('container') || !process.env.BOX_STANDALONE_TEST_IMAGE))
    throw Error('--reuse-image requires the container group and BOX_STANDALONE_TEST_IMAGE');
  if (values.list) {
    for (const g of groups.filter(g=>selected.has(g.name)))
      console.log(g.name+' ('+g.commands.length+')\n  '+g.commands.join('\n  '));
    return;
  }
  const status = groups.map(g=>({group:g.name,commands:g.commands.length,status:'not run',seconds:null}));
  const prepared = new Set();
  for (const [i,group] of groups.entries()) {
    if (!selected.has(group.name)) continue;
    console.log('\n== '+group.name+' ==');
    const started=Date.now();
    const env = {...process.env};
    if (group.name==='agent-evaluation') {
      const output = env.BOX_COMPARISON_OUTPUT || path.resolve('.3dbox/validation/release-'+started);
      fs.mkdirSync(output,{recursive:true,mode:0o700});
      env.BOX_COMPARISON_OUTPUT=output;
      env.BOX_TEST_MANIFEST=path.join(output,'route.json');
    }
    const setup = group.setup.filter(cmd=>!prepared.has(cmd));
    const ready = !setup.length || await runTests(setup,{env,verbose:true,failFast:true});
    if (ready) for (const cmd of setup) prepared.add(cmd);
    const passed = ready && await runTests(group.commands,{env,verbose:true,failFast:group.name==='agent-evaluation'});
    status[i].status = passed?'passed':ready?'failed':'setup failed';
    status[i].seconds = Math.round((Date.now()-started)/100)/10;
    if (!passed) process.exitCode=1;
  }
  console.table(status);
  if (process.env.GITHUB_STEP_SUMMARY) {
    const rows = status.filter(s=>selected.has(s.group));
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY,[
      '| Group | Status | Planned commands | Seconds |','| --- | --- | ---: | ---: |',
      ...rows.map(s=>'| '+[s.group,s.status,s.commands,s.seconds].join(' | ')+' |'),'','',
    ].join('\n'));
  }
}

if (require.main===module) main(process.argv.slice(2)).catch(e=>{console.error(e.message);process.exitCode=2;});
module.exports={releaseGroups};
