'use strict';

const assert = require('node:assert/strict');
const {createHash, randomUUID} = require('node:crypto');
const vm = require('node:vm');
const {buildSync} = require('esbuild');
const engine = require('../packages/world/src/world-core');
const templates = require('../packages/control/schemas/quick-tests.v1.json');

const bundle = buildSync({
  stdin:{contents:"export * from './agent-prompt'; export * from './world-settings';",resolveDir:'packages/console/src'},
  bundle:true,write:false,format:'cjs',target:'es2020'
});
const scope = {module:{exports:{}},window:{SandboxEngine:engine},location:{origin:'https://example.test'},TextEncoder,Uint8Array};
vm.runInNewContext(bundle.outputFiles[0].text,scope);
const {defaultWorldSettings,settingsOptions,testScene,parameters,prompt,resumePrompt,sceneKey,submission} = scope.module.exports;
const defaults = {latest:true,observer:false,imported:false};
const request = randomUUID();
const mcpInput = scene => JSON.parse(prompt(scene,'mcp',request).join('\n').split('\n').find(s=>s.startsWith('{"request_id"')));

for(const [id,name] of settingsOptions.scenario){
  const values = {...defaultWorldSettings,scenario:id,seed:'0',physicsMode:'rapier'};
  const current = {name:engine.getScene(id).name,seed:0,physicsMode:'rapier'};
  const context = {...defaults,values,current};
  const live = testScene(id,context,false), draft = testScene(id,context,true);
  assert.equal(sceneKey(live),sceneKey(draft),id);
  assert(!live.blocked&&live.template&&!live.custom,id);
  assert.equal(live.name,name);
  assert.deepEqual(JSON.parse(submission(live)),{scene_id:id,physics_mode:'rapier',seed:0});
  const input = mcpInput(live);
  assert.deepEqual(input.objective,templates[id].objective);
  assert.equal(input.scene_id,id);
  assert(prompt(live,'invite',request).join('\n').includes(templates[id].objective.instruction));
}

const preset = 'garden-maze-v1';
const id=randomUUID();
const resume=resumePrompt(id,'box_resume_example');
assert(resume.includes(id)&&resume.includes('observation.active')&&resume.includes('不要另建运行'));
assert(!resume.includes('box_create_run'));
const start=prompt(testScene(preset,{...defaults,values:defaultWorldSettings,current:{seed:42,physicsMode:'kinematic'}},false),'invite','').join('\n');
for(const text of [start,resume]){
  assert.match(text,/^POST https:\/\/example\.test\/control\/runs\/v1\/invitations\/claim$/m);
  for(const term of ['原 request_id','decision.status','action.status','world_revision','box_get_run','box_observe','未生成验收结果']){
    assert(text.includes(term),term);
  }
}
const imported = engine.normalizeScene(engine.getScene(preset));
imported.navigation = 'time';
// An imported scene may have the same ID and differ only by an override.
const values = {...defaultWorldSettings,scenario:'_custom'};
const current = {name:imported.name,customScene:imported,seed:42,physicsMode:'kinematic'};
const context = {...defaults,values,current,draftScene:imported};
const actual = testScene(preset,context,false), pending = testScene(preset,context,true);
assert.equal(sceneKey(actual),sceneKey(pending));
assert.match(actual.id,/^custom-[a-f0-9]{32}$/);
assert.equal(imported.id,preset);
const {scene_json} = JSON.parse(submission(actual));
assert.equal(JSON.parse(scene_json).navigation,'time');
assert.equal(JSON.parse(scene_json).id,actual.id);
assert.equal(mcpInput(actual).scene_sha256,createHash('sha256').update(scene_json).digest('hex'));
assert(!JSON.stringify(parameters(actual)).includes('obstacles'));
const changed = {...imported,name:'不可信的场景名称'};
const next = testScene(preset,{...context,draftScene:changed},true);
assert.notEqual(sceneKey(next),sceneKey(actual));
for(const mode of ['invite','mcp'])assert(!prompt(next,mode,request).join('\n').includes(changed.name));
for(const flags of [{observer:true},{imported:true},{latest:false}]){
  const blocked = testScene(preset,{...context,...flags},false);
  assert(blocked.blocked&&!blocked.snapshot&&!blocked.template);
}
console.log('Agent prompts match all selectable presets, custom configuration hashes, pinned IDs and read-only views');
