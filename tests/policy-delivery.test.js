'use strict';
const assert=require('node:assert/strict'),reportUI=require('./report-ui-support'),E=require('../src/engine'),Report=require('../src/policy-report'),Replay=require('../src/replay');
const scene=E.getScene();scene.id='delivery-comparison-test';scene.obstacles=[];scene.tasks=[{...scene.tasks.find(t=>t.id==='deliver'),dependsOn:[]}];
const world=E.create(42,'nearest',scene,{dispatchMode:'external'}),frames=[E.snapshot(world)],agent=world.agents.find(a=>a.id==='vehicle-1');assert(E.assign(world,'deliver',agent.id).ok);while(!world.done&&world.tick<1000){E.step(world);frames.push(E.snapshot(world))}assert(world.done&&!world.failed);
const normalized=E.normalizeScene(scene),run={format:'3dbox-multiprocess-v1',experiment:'asynchronous-policy-v1',status:'completed',config:{seed:42,sceneId:scene.id,speed:2,dispatchMode:'external',linkProfile:'default',policyProtocol:1,maxTicks:1000,scout:false},scene:normalized,policySha256:'a'.repeat(64),metrics:E.metrics(world),events:world.events,decisions:world.decisions,proposals:world.proposals,historyTruncated:false,archive:{format:'3dbox-prototype-v1',source:'server',config:{seed:42,policy:'nearest',sceneId:scene.id,scene:normalized},frames}};
const report={format:'3dbox-policy-comparison-v1',config:{count:1,startSeed:42,sceneId:scene.id,scene:normalized,speed:2,dispatchMode:'external',linkProfile:'default',policyProtocol:1,physicsMode:'kinematic',maxTicks:1000},policySha256:{baseline:'a'.repeat(64),candidate:'a'.repeat(64)},pairs:[{seed:42,baseline:run,candidate:structuredClone(run)}]};
assert.equal(Report.sceneName(report),scene.name);assert.equal(Report.pairDetails(report)[0].eligible,true);const result=Report.summarize(report);assert.equal(result.delivery[0].measuredRuns,1);assert(result.delivery[0].emptyDistance.mean>0);assert(result.delivery[0].loadedDistance.mean>0);assert(Report.extractRun(report,42,'baseline'));
const wrong=structuredClone(report);wrong.pairs[0].baseline.metrics.deliveryTravel.emptyTicks=world.tick*world.agents.length+1;assert.throws(()=>Report.summarize(wrong),/运输活动指标无效/);
const forged=structuredClone(report);forged.pairs[0].baseline.metrics.deliveryTravel.emptyDistance-=.01;assert(Report.summarize(forged));assert.throws(()=>Report.extractRun(forged,42,'baseline'),/回放与运行记录不一致/);
const old=structuredClone(report);delete old.pairs[0].baseline.metrics.deliveryTravel;assert.equal(Report.summarize(old).delivery[0].measuredRuns,0);
// Exercise the actual import handler with a custom scene using a minimal DOM.
(async()=>{
 const $=reportUI('let loadedPolicyComparison=null,', "$('plannerreportfile').onchange", {
  policyValidationExample:null,SandboxPolicyReport:Report,SandboxReplay:Replay,downloadJson:()=>{}
 });
 const payload=structuredClone(report);payload.pairs[0].baseline.reason='<img src=x>';
 const data=JSON.stringify(payload),change=$('policyreportfile').onchange;
 let finish;
 const slow=change({target:{files:[{size:1,text:()=>new Promise(resolve=>{finish=resolve})}]}});
 const target={files:[{size:Buffer.byteLength(data),text:async()=>data}],value:'local'};
 await change({target});
 assert.equal(target.value,'');
 finish('{');await slow; // A stale parse error must not clear the newer report.
 assert($('policyreportstatus').textContent.includes(scene.name),$('policyreportstatus').textContent);
 assert.equal($('policyreportpairs').hidden,false);
 const rows=$('policyreportpairrows').children;
 assert.equal(rows.length,1);
 assert.equal(rows[0].children[4].textContent,'计入');
 assert(rows[0].children[2].textContent.includes('<img src=x>'));
 assert.equal($('policyreportselect').options.length,2);
 await change({target:{files:[{size:50*1024*1024+1,text:async()=>data}]}});
 assert.match($('policyreportstatus').textContent,/超过 50/);
 assert.equal($('policyreportpairs').hidden,true);
 console.log('policy delivery and custom-scene report import passed')})().catch(e=>{console.error(e);process.exitCode=1});
