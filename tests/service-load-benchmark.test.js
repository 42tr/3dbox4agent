'use strict';
const assert=require('node:assert/strict'),{spawnSync}=require('node:child_process'),Report=require('../src/service-load-report');
const result=spawnSync(process.execPath,['scripts/benchmark-service.js','2','8'],{encoding:'utf8',timeout:30000,maxBuffer:1024*1024});assert.equal(result.status,0,result.stderr);const report=JSON.parse(result.stdout),view=Report.summarize(report);assert(view.equal);assert.equal(view.stateHashEncoding,'canonical-json-v1');assert.equal(report.format,'3dbox-service-load-v2');
assert.equal(view.native,true);
assert.deepEqual(view.runs.map(r=>r.processes),[3,1]);
assert.equal(report.runs[1].runtime.physicsBackend,'rust');
const legacy=structuredClone(report);
legacy.format='3dbox-service-load-v1';
legacy.runs[1].runtime.physicsBackend='wasm';
delete legacy.runs[1].runtime.backend;
for(const run of legacy.runs)delete run.processes;
assert.equal(Report.summarize(legacy).native,false);
delete legacy.config.stateHashEncoding;assert.equal(Report.summarize(legacy).stateHashEncoding,'json-stringify-v1');assert.equal(view.rows.length,2);for(const run of view.runs){assert.equal(run.executedSteps,16);assert.equal(run.messageAttempts,4);assert(run.wallMs>0);assert(run.stepLatencyMs.p95>=run.stepLatencyMs.p50)}
for(const corrupt of [r=>r.runs[1].runtime.physicsBackend='wasm',r=>r.runs[1].processes=3,r=>r.runs[0].processes=1,r=>r.config.stateHashEncoding='unknown',r=>r.pairs[0].equal=false,r=>r.runs[1].worlds[0].sha256='x',r=>r.runs[0].stepRequests++,r=>r.runs[0].messageAttempts++,r=>r.runs[1].runtime.communicationBackend='js',r=>r.runs[0].stepLatencyMs.p95=-1]){const bad=structuredClone(report);corrupt(bad);assert.throws(()=>Report.summarize(bad))}
const bad=spawnSync(process.execPath,['scripts/benchmark-service.js','17','10'],{encoding:'utf8'});assert.notEqual(bad.status,0);console.log('isolated HTTP backend load benchmark, parity and report validation passed');
