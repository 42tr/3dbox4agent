'use strict';
const fs = require('node:fs');
const path = require('node:path');
const {randomUUID} = require('node:crypto');
const {setTimeout: delay} = require('node:timers/promises');
const Bundle = require('../../packages/scene-core/src/bundle');
const Core = require('../../packages/scene-core');
const Engine = require('../../src/engine');
const {mcpClient} = require('../../packages/control/src/transport-agent');
const protocol = 'survey-evaluation-v1';
async function waitFor(read, timeout = 30000) {
  const until = Date.now()+timeout;
  while (Date.now()<until) {
    const result = await read();
    if (result) return result;
    await delay(75);
  }
  throw Error('evaluation_preparation_timeout');
}
async function scene(f, route, body, method, extra) {
  const binary = body instanceof Uint8Array;
  const r=await fetch(f.sceneBase+'/v1/'+route,{method:method||(body===undefined?'GET':'POST'),
    headers:{authorization:'Bearer '+f.operator,'content-type':binary?'model/gltf-binary':'application/json',...extra},
    body:binary?body:JSON.stringify(body),redirect:'error',
    signal:AbortSignal.any([AbortSignal.timeout(15000),...(f.signal?[f.signal]:[])])});
  const result=await r.json();
  if(!r.ok)throw Error('Scene HTTP '+r.status+' '+(result.error||''));
  return result;
}
async function prepare(f, project='courtyard') {
  const folder=path.resolve(__dirname,'../../docs/agent-evaluation/example');
  if(typeof project==='string'&&!['courtyard','warehouse','routes'].includes(project))throw Error('unknown_survey_example');
  const files=typeof project==='string'?{
    scene:path.join(folder,(project==='routes'?'warehouse':project)+'.3dbox'),
    draft:path.join(folder,project+'.draft.json'),
  }:project;
  const draft=JSON.parse(fs.readFileSync(files.draft,'utf8'));
  if (draft?.format!==protocol) throw Error('需要从“校题与发布”导出的试题定义文件。');
  const {document,assets}=await Bundle.importBundle(fs.readFileSync(files.scene));
  const expected=await Core.createRelease(document,Engine,{staticOnly:true});
  if(draft.release_id!==expected.id||draft.plan?.scene_id!==document.id)throw Error('练习场景和试题定义的版本不一致。');
  for (const [digest,bytes] of Object.entries(assets)) {
    const job=await scene(f,'assets?name='+digest+'.glb',bytes);
    await waitFor(async()=>{
      const poll=await scene(f,'asset-jobs/'+job.id);
      if(poll.state==='failed')throw Error('asset_import_failed');
      return poll.state==='ready';
    });
  }
  const {revision}=await scene(f,'scenes',document);
  const {release}=await scene(f,'scenes/'+document.id+'/releases',{revision});
  if(release.id!==expected.id)throw Error('evaluation_scene_mismatch');
  return {document,draft,release};
}
async function calibrate(f,draft) {
  const call=(path,data)=>f.request('/evaluations/v1/'+path,f.operator,data);
  const check=await call('preflight',{draft});
  const params={draft,digest:check.digest,request_id:randomUUID()};
  const job=await call('calibrations',params);
  const result=await waitFor(async()=>{const v=await call('calibrations/'+job.id);return v.status!=='running'&&v;},310000);
  return {check,params,result};
}
async function publish(f,draft) {
  const {check,params,result}=await calibrate(f,draft);
  if(result.status!=='passed')throw Error('校题未通过 '+(result.error||result.status));
  const input={...params,calibration_id:result.id,confirm_changes:true,request_id:randomUUID()};
  const published=await f.request('/evaluations/v1/releases',f.operator,input);
  return {published,check,params,result,input};
}
async function register(f,name,settings={evaluation_protocol:protocol},version='v1',custom=false) {
  const owner=await f.request('/runs/v1/integrations',f.operator,{label:name,evaluation_only:true});
  const candidate=await f.request('/leaderboard/v1/candidates',f.operator,
    {integration_id:owner.integration.id,agent_name:name,agent_version:version,provider:custom?'local':'builtin',
      model:custom?'undeclared':'none',model_version:custom?'undeclared':'none',settings});
  const call=mcpClient(f.controlBase+'/mcp/control',owner.token);
  return {candidate,owner,call};
}
async function batch(f,release,agents,repetitions=1) {
  return f.request('/leaderboard/v1/batches',f.operator,
    {name:'自定义试题对照',evaluation_release_id:release.id,candidate_ids:agents.map(a=>a.candidate.id),
      repetitions,request_id:randomUUID()});
}
module.exports={prepare,scene,calibrate,publish,register,batch,protocol,waitFor};
