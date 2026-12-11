'use strict';
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const vm=require('node:vm');
const {test}=require('node:test');
const root=path.join(__dirname,'../packages/world/src');
const E=require(path.join(root,'world-core'));
const serverRelay=require(path.join(root,'reports/relay-comparison'));

test('browser experiment reports stay readable but cannot run worlds or rebuild frames from summaries',()=>{
 const deny=()=>assert.fail('browser attempted local simulation');
 const browser=vm.createContext({SandboxEngine:{...E,create:deny,step:deny,snapshot:deny,sendMessage:deny}});
 for(const file of ['experiments.js','reports/relay-comparison.js']){
  vm.runInContext(fs.readFileSync(path.join(root,file),'utf8'),browser);
 }
 const experiments=browser.SandboxExperiments,relay=browser.SandboxRelayComparison;
 for(const key of Object.keys(require(path.join(root,'experiments'))).filter(k=>k.startsWith('run')))assert.throws(()=>experiments[key](),/世界服务暂未提供/);
 assert.equal(experiments.stats([1,3]).mean,2);
 assert.throws(()=>relay.compare(),/世界服务暂未提供/);
 assert.throws(()=>relay.runPair(),/世界服务暂未提供/);
 const config={scene:E.getScene('industrial-park-v1'),startSeed:42,count:1,policy:'nearest',from:'drone-1',to:'rover-1',relay:'carrier-1'};
 const ids=config.scene.agents.slice(0,3).map(a=>a.role+'-1');
 [config.from,config.to,config.relay]=ids;
 const report=serverRelay.batchReport(config,[serverRelay.runPair(config,42)]);
 assert.equal(relay.parseReport(report).summary.count,1);
 assert.throws(()=>relay.replayPair(report.config,report.pairs[0],'direct'),/摘要没有保存回放帧/);
});
