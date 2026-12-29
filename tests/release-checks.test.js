'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const {execFileSync,spawnSync} = require('node:child_process');
const YAML = require('yaml');
const {readSuite} = require('../scripts/run-tests');
const {releaseGroups} = require('../scripts/run-release-checks');

const workflow = name=>YAML.parse(fs.readFileSync('.github/workflows/'+name+'.yml','utf8'));

test('every default command has a single release group, including construction and flight checks',()=>{
  const suite=readSuite('tests/default.suite');
  assert.equal(require('../package.json').directories.test,'tests');
  assert.equal(suite.filter(c=>c.startsWith('node tests/construction')).length,8);
  const groups=releaseGroups(), commands=groups.flatMap(g=>g.commands);
  assert.equal(new Set(commands).size,commands.length);
  for (const command of suite) assert(commands.includes(command),command);
  const byName=Object.fromEntries(groups.map(g=>[g.name,g]));
  assert.equal(byName['sim-world'].commands.length,2);
  assert.equal(byName['sim-action'].commands.length,2);
  for (const name of ['rust-backend','control','task-browser','agent-evaluation'])
    assert(byName[name].setup.includes('npm run build:backend:debug'),name);
  for (const script of ['integration/standalone.test','runner-token-reload.test','server-bind.test','event-journal.test','backend-contracts'])
    assert(byName['rust-backend'].commands.includes('node tests/'+script+'.js'),script);
  assert(byName['rust-backend'].commands.includes('cargo test --locked --manifest-path packages/backend/Cargo.toml'));
  assert(byName['rust-backend'].commands.includes('node tests/integration/camera-reuse.test.cjs'));
  assert(byName['rust-backend'].commands.includes('node tests/integration/journal-download.test.cjs'));
  for (const script of ['archive-integrity.test.js','integration/console-assets.test.cjs','integration/run-pages.test.cjs','integration/agent-connect-browser.test.cjs',
    'integration/agent-quick-test-browser.test.cjs','integration/live-history.test.cjs','photo-modeling-ui.test.js','task-scenes-ui.test.js','console-workspace-ui.test.js','integration/task-runs-browser.test.cjs'])
    assert(byName['task-browser'].commands.includes('node tests/'+script),script);
  assert(byName['agent-evaluation'].commands.includes('node tests/integration/comparison-cli.test.js'));
  assert(byName['agent-evaluation'].commands.includes('node tests/integration/agent-invitations.test.cjs'));
  assert(byName['agent-evaluation'].commands.includes('node tests/integration/first-survey-browser.test.cjs'));
  assert(byName['agent-evaluation'].commands.includes('node --test tests/survey-review.test.js'));
  assert(byName['control'].commands.includes('npm run typecheck:ui'));
  const plan=JSON.parse(execFileSync(process.execPath,['scripts/run-release-checks.js','--matrix'],{encoding:'utf8'}));
  assert.deepEqual(plan.include,groups.filter(g=>g.name!=='container').map(({name,chromium})=>({name,chromium})));
  assert.deepEqual(plan.include.filter(row=>row.chromium).map(r=>r.name),['task-browser','agent-evaluation']);
});

test('default tests that start the Python SDK gateway have a Rust executable in their CI job',()=>{
  const groups=releaseGroups();
  const gatewayTests=fs.readdirSync('tests').filter(file=>file.endsWith('.py') &&
    /^from grpc_gateway import /m.test(fs.readFileSync(path.join('tests',file),'utf8')));
  const launchers=readSuite('tests/default.suite').filter(command=>{
    const file=command.match(/^node (tests\/\S+\.test\.js)$/)?.[1];
    if (!file) return false;
    const source=fs.readFileSync(file,'utf8');
    return gatewayTests.some(test=>source.includes(test));
  });
  assert(launchers.includes('node tests/surface-server.test.js'));
  for (const command of launchers) {
    const job=groups.find(g=>g.commands.includes(command));
    assert.equal(job.name,'rust-backend',command);
    assert(job.setup.includes('npm run build:backend:debug'),command);
  }
});

test('GitHub checks identify the failed command without changing the result',()=>{
  const check = 'node -e "process.exit(9)"';
  const program = `require('./scripts/run-tests').runTests(['node -v',${JSON.stringify(check)}])
    .then(passed=>process.exitCode=passed?0:1)`;
  for (const ci of ['true','false']) {
    const child=spawnSync(process.execPath,['-e',program],{encoding:'utf8',env:{...process.env,GITHUB_ACTIONS:ci}});
    assert.equal(child.status,1);
    assert.match(child.stderr,/1 of 2 test commands failed/);
    const annotations=child.stderr.split('\n').filter(line=>line.startsWith('::error'));
    assert.deepEqual(annotations,ci==='true'?['::error title=Failed check::'+check]:[]);
  }
});

test('stable tags require all CI shards and the tested container digest',()=>{
  const build=workflow('build-image'), tests=workflow('test');
  const {promote,arm64,standalone}=build.jobs;
  assert.equal(build.jobs.tests.uses,'./.github/workflows/test.yml');
  assert(Object.hasOwn(tests.on,'workflow_call') && Object.hasOwn(tests.on,'pull_request'));
  assert(tests.jobs.checks.strategy.matrix.includes('needs.plan.outputs.matrix'));
  assert.equal(tests.jobs.checks.strategy['fail-fast'],false);
  assert(tests.jobs.checks.steps.some(s=>s.run?.includes('npm run test:release -- "$GROUP"')));
  assert(tests.jobs.checks.steps.some(s=>s.if?.includes('rust-backend') && s.run?.includes('grpc-stream')));
  for (const job of [arm64,standalone]) assert(job.steps.some(s=>s.run==='npm ci'));
  assert.deepEqual(new Set(promote.needs),new Set(['tests','arm64','standalone','build']));
  assert(promote.if.includes('success()'));
  const metadata=arm64.steps.find(s=>s.id==='meta').with;
  assert.equal(metadata.flavor,'latest=false');
  assert.equal(metadata.tags.trim(),'type=sha,format=long,prefix=sha-');
  assert.equal(arm64.outputs.digest,'${{ steps.candidate.outputs.digest }}');
  assert(arm64.steps.some(s=>s.run?.includes('container --reuse-image') && s.env.DIGEST===arm64.outputs.digest));
  assert(standalone.steps.some(s=>s.run==='npm run test:release -- container'));
  const publish=promote.steps.at(-1);
  assert.equal(publish.run,'bash scripts/promote-image.sh');
  assert.equal(publish.env.IMAGE_DIGEST,'${{ needs.arm64.outputs.digest }}');
  const stable=promote.steps.find(s=>s.id==='stable');
  assert.equal(stable.env.IMAGE_DIGEST,publish.env.IMAGE_DIGEST);
  assert.equal(publish.env.STABLE_DIGEST,'${{ steps.stable.outputs.digest }}');
  const archive=promote.steps.find(s=>s.uses?.startsWith('actions/download-artifact@'));
  assert.equal(archive.with.name,standalone.steps.find(s=>s.uses?.startsWith('actions/upload-artifact@')).with.name);
  assert.equal(stable.if,'github.ref_name == github.event.repository.default_branch');
  assert.equal(archive.if,stable.if);
});

test('promotion skips superseded commits and verifies all tags against the original digest',t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'3dbox-promote-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const stub=(name,body)=>fs.writeFileSync(path.join(dir,name),'#!/usr/bin/env bash\nset -eu\n'+body+'\n',{mode:0o755});
  stub('gh','echo "$HEAD_SHA"');
  stub('docker',`
    echo "$*" >> "$TRACE"
    if [[ "$3" == inspect ]]; then
      case "$4" in
        *:stable) echo "Digest: \${INSPECT_STABLE:-$STABLE_DIGEST}" ;;
        *) echo "Digest: \${INSPECT_DIGEST:-$IMAGE_DIGEST}" ;;
      esac
    fi`);
  const sha='f'.repeat(40), digest='sha256:'+'d'.repeat(64), image='ghcr.io/owner/project';
  const stable='sha256:'+'b'.repeat(64);
  const trace=path.join(dir,'trace');
  function simulate(branch,extra={},expected=0) {
    fs.writeFileSync(trace,'');
    const result=spawnSync('bash',['scripts/promote-image.sh'],{encoding:'utf8',env:{
      PATH:dir+path.delimiter+process.env.PATH,GITHUB_REPOSITORY:'Owner/Project',GITHUB_SHA:sha,
      GITHUB_REF_NAME:branch,DEFAULT_BRANCH:'main',HEAD_SHA:sha,TRACE:trace,
      BRANCH_TAG:image+':branch-'+branch,IMAGE_DIGEST:digest,STABLE_DIGEST:stable,...extra,
    }});
    assert.equal(result.status,expected,result.stderr);
    return fs.readFileSync(trace,'utf8');
  }
  assert.equal(simulate('main',{HEAD_SHA:'newer'}),'');
  const branch=simulate('topic',{STABLE_DIGEST:''});
  assert(branch.includes(image+':branch-topic'));
  assert.doesNotMatch(branch,/:latest|:arm64|:stable/);
  const published=simulate('main');
  assert(published.includes('--prefer-index=false'));
  assert(published.includes(image+'@'+digest));
  assert(published.includes('--tag '+image+':stable '+image+'@'+stable));
  assert(published.includes('inspect '+image+':stable'));
  for (const tag of ['latest','arm64','branch-main']) {
    assert(published.includes('--tag '+image+':'+tag));
    assert(published.includes('inspect '+image+':'+tag));
  }
  simulate('main',{INSPECT_DIGEST:'wrong'},1);
  simulate('main',{INSPECT_STABLE:'wrong'},1);
  assert.equal(simulate('main',{STABLE_DIGEST:''},1),'');
  assert.equal(simulate('main',{IMAGE_DIGEST:'wrong'},1),'');
  assert.equal(simulate('main',{BRANCH_TAG:image+':latest'},1),'');
});

test('the stable index includes exactly the tested ARM64 and AMD64 images',t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'3dbox-index-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const write=(name,body)=>fs.writeFileSync(path.join(dir,name),body);
  const hash=content=>require('node:crypto').createHash('sha256').update(content).digest('hex');
  const archive='3dbox4agent-standalone-linux-amd64.tar.gz';
  const digest=key=>'sha256:'+key.repeat(64);
  const platform=(architecture,digest)=>({platform:{architecture,os:'linux'},digest});
  const arm=platform('arm64',digest('a'));
  const attestation={platform:{architecture:'unknown',os:'unknown'},digest:digest('c')};
  const single=JSON.stringify({config:{digest:digest('e')}});
  const amd=platform('amd64','sha256:'+hash(single));
  write(archive,'tested');
  write(archive+'.sha256',hash('tested')+'  '+archive+'\n');
  write('source-arm',JSON.stringify({manifests:[arm,attestation]}));
  write('source-amd',single);
  write('docker',`#!/usr/bin/env bash
set -eu
echo "$*" >> trace
case "$1" in
  image) echo "\${PLATFORM:-linux/amd64}" ;;
  buildx)
    if [[ "$3" == inspect ]]; then
      case "$5" in
        *@*) cat source-arm ;;
        *-amd64) cat source-amd ;;
        *-multi) cat combined ;;
        *) exit 2 ;;
      esac
    fi ;;
esac
`);
  fs.chmodSync(path.join(dir,'docker'),0o755);
  function assemble(manifests,success,extra={}){
    const index=JSON.stringify({manifests});
    write('combined',index);
    write('trace','');
    write('result','');
    const child=spawnSync('bash',['scripts/prepare-stable-image.sh',dir],{encoding:'utf8',env:{
      PATH:dir+path.delimiter+process.env.PATH,GITHUB_REPOSITORY:'Owner/Project',GITHUB_SHA:'f'.repeat(40),
      GITHUB_OUTPUT:path.join(dir,'result'),IMAGE_DIGEST:digest('d'),...extra,
    }});
    assert.equal(child.status===0,success,child.stderr);
    assert.equal(fs.readFileSync(path.join(dir,'result'),'utf8'),success?'digest=sha256:'+hash(index)+'\n':'');
    return fs.readFileSync(path.join(dir,'trace'),'utf8');
  }
  const trace=assemble([arm,attestation,amd],true);
  assert(trace.includes('ghcr.io/owner/project@'+amd.digest));
  assert(!trace.includes(':stable'));
  assemble([arm,platform('amd64',digest('f'))],false);
  assemble([arm,amd,arm],false);
  assemble([arm],false);
  assert(!assemble([arm,amd],false,{PLATFORM:'linux/arm64'}).includes('push'));
  write('source-amd',JSON.stringify({manifests:[amd,attestation]}));
  assemble([arm,amd,attestation],true);
  write(archive,'wrong archive');
  assert.equal(assemble([arm,amd],false),'');
});
