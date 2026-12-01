'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {createSceneServer}=require('../packages/scene-service/src/server'),{createConsoleServer}=require('../packages/console/server/console-server'),{hashPassword}=require('../packages/console/server/console-auth');
const Core=require('../packages/scene-core'),{importBundle}=require('../packages/scene-core/src/bundle');
const listen=s=>new Promise(r=>s.listen(0,'127.0.0.1',()=>r('http://127.0.0.1:'+s.address().port)));
const close=s=>new Promise(r=>{s.closeAllConnections();s.close(r)});
(async()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'box-scenes-'));let scene=createSceneServer({dataDir:dir,token:'scene-private'}),base=await listen(scene);const html=path.join(dir,'console.html');fs.writeFileSync(html,'console');const consoleServer=createConsoleServer({sceneUrl:base,sceneToken:'scene-private',htmlPath:html,auth:{username:'admin',passwordHash:await hashPassword('correct-password'),operatorToken:'operator-private',dataDir:path.join(dir,'auth')}});const consoleBase=await listen(consoleServer);
 try{
  assert.equal((await fetch(base+'/v1/scenes')).status,401);assert.equal((await fetch(consoleBase+'/scene-api/v1/scenes')).status,401);
  const login=await fetch(consoleBase+'/auth/login',{method:'POST',headers:{origin:consoleBase,'content-type':'application/json'},body:JSON.stringify({username:'admin',password:'correct-password'})});assert.equal(login.status,200);const cookie=login.headers.get('set-cookie').split(';')[0];
  const request=(route,method='GET',data,headers={})=>fetch(consoleBase+'/scene-api/v1'+route,{method,headers:{cookie,...(method!=='GET'?{origin:consoleBase,'content-type':'application/json'}:{}),...headers},body:data===undefined?undefined:typeof data==='string'||Buffer.isBuffer(data)?data:JSON.stringify(data)});
  assert.equal((await request('/scenes','POST',{}, {origin:'https://attacker.invalid'})).status,403);
  let r=await request('/capabilities');assert.equal(r.status,200);const capabilities=await r.json();assert.equal(capabilities.identityMode,'single-admin');assert.ok(capabilities.formats.includes(Core.HIERARCHY_FORMAT));
  const d=Core.createDocument('saved-scene','保存测试');r=await request('/scenes','POST',d);assert.equal(r.status,201);assert.equal(r.headers.get('etag'),'"1"');
  d.name='更新草稿';r=await request('/scenes/'+d.id+'/draft','PUT',d,{'if-match':'"1"'});assert.equal(r.status,200);assert.equal(r.headers.get('etag'),'"2"');assert.equal((await request('/scenes/'+d.id+'/draft','PUT',d,{'if-match':'"1"'})).status,412);
  const bytes=fs.readFileSync('packages/console/assets/mission-control/codex-outpost/scout-rover.glb'),hash=await Core.digest(new Uint8Array(bytes));r=await request('/assets?name=rover.glb','POST',bytes,{'content-type':'model/gltf-binary'});assert.equal(r.status,202);const job=await r.json();let imported;for(let n=0;n<100;n++){imported=await (await request('/asset-jobs/'+job.id)).json();if(imported.state!=='processing')break;await new Promise(r=>setTimeout(r,25))}assert.equal(imported.state,'ready',JSON.stringify(imported));assert.equal(imported.digest,hash);
  d.assets[hash]={digest:hash,name:'rover.glb'};d.entities[0].assetId=hash;r=await request('/scenes/'+d.id+'/draft','PUT',d,{'if-match':'"2"'});assert.equal(r.status,200);
  r=await request('/scenes/'+d.id+'/releases','POST',{revision:3});assert.equal(r.status,201);const release=(await r.json()).release;assert.equal(release.world.agents[0].spawns[0].x,20);
  r=await request('/scenes/'+d.id+'/export?release='+release.id);assert.equal(r.status,200);const portable=await importBundle(new Uint8Array(await r.arrayBuffer()));assert.equal(portable.document.name,'更新草稿');assert.deepEqual(portable.assets[hash],new Uint8Array(bytes));
  r=await request('/blobs/'+hash);assert.deepEqual(Buffer.from(await r.arrayBuffer()),bytes);
  // Hierarchical node visuals must survive authoritative publication, while an
  // otherwise valid document cannot reference a node outside the uploaded GLB.
  const {sceneFixture}=require('./fixtures/scene-builder-glb'),{analyzeGLBScene}=require('@42tr/3dbox4agent-scene-core/glb-scene'),{prepareSceneImport,previewSceneImport}=require('@42tr/3dbox4agent-scene-core/scene-import');
  const fixture=sceneFixture(),analysis=await analyzeGLBScene(fixture.bytes,'hierarchy.glb'),plan=await prepareSceneImport(Core.createDocument('hierarchy-scene','层级场景'),analysis,{sourceId:'blender'}),hierarchy=previewSceneImport(Core.createDocument('hierarchy-scene','层级场景'),plan).document;
  r=await request('/assets?name=hierarchy.glb','POST',Buffer.from(fixture.bytes),{'content-type':'model/gltf-binary'});assert.equal(r.status,202);const hierarchyJob=await r.json();let asset;
  for(let n=0;n<100;n++){asset=await(await request('/asset-jobs/'+hierarchyJob.id)).json();if(asset.state!=='processing')break;await new Promise(r=>setTimeout(r,25))}assert.equal(asset.state,'ready');
  r=await request('/scenes','POST',hierarchy);assert.equal(r.status,201);
  const invalidNode=Core.clone(hierarchy);invalidNode.id='invalid-node';invalidNode.entities.find(e=>e.visual).visual.nodeIndex=9999;assert.equal((await request('/scenes','POST',invalidNode)).status,422);
  r=await request('/scenes/'+hierarchy.id+'/releases','POST',{revision:1});assert.equal(r.status,201);const hierarchyRelease=(await r.json()).release;assert.deepEqual(hierarchyRelease.manifest.viewerFeatures,['gltf-node-visuals-v1','scene-hierarchy-v1']);
  r=await request('/scenes/'+hierarchy.id+'/export?release='+hierarchyRelease.id);assert.equal(r.status,200);assert.deepEqual((await importBundle(new Uint8Array(await r.arrayBuffer()))).document,hierarchy);
  const T=require('@42tr/3dbox4agent-scene-core/templates'),TB=require('@42tr/3dbox4agent-scene-core/template-bundle'),template=await T.createTemplate(hierarchy,[hierarchy.entities.find(e=>e.importSource?.key==='base').id],{name:'服务器园区模板'});
  assert.equal((await fetch(base+'/v1/templates')).status,401);r=await request('/templates','POST',template.template);assert.equal(r.status,201);assert.equal((await r.json()).id,template.id);assert.equal((await request('/templates','POST',template.template)).status,200,'same immutable version is idempotent');
  const renamed=Core.clone(template.template);renamed.name='模板新版';r=await request('/templates','POST',renamed);assert.equal(r.status,201);assert.notEqual((await r.json()).id,template.id);assert.equal((await(await request('/templates/'+template.id)).json()).template.name,'服务器园区模板');
  const badTemplate=Core.clone(template.template);badTemplate.entities.find(e=>e.visual).visual.nodeIndex=9999;assert.equal((await request('/templates','POST',badTemplate)).status,422);
  r=await request('/templates/'+template.id+'/export');assert.equal(r.status,200);assert.deepEqual((await TB.importTemplateBundle(new Uint8Array(await r.arrayBuffer()))).template,template.template);
  const invalid=Core.clone(d);invalid.id='missing-asset';invalid.assets={['0'.repeat(64)]:{digest:'0'.repeat(64),name:'missing.glb'}};invalid.entities[0].assetId='0'.repeat(64);assert.equal((await request('/scenes','POST',invalid)).status,422);
 }finally{await close(consoleServer);await close(scene)}
 // Reopen the same SQLite and blob directory: neither draft nor model is process-local.
 scene=createSceneServer({dataDir:dir,token:'scene-private'});base=await listen(scene);try{const r=await fetch(base+'/v1/scenes/saved-scene',{headers:{authorization:'Bearer scene-private'}});assert.equal(r.status,200);const value=await r.json();assert.equal(value.revision,3);assert.equal(value.document.name,'更新草稿');const templates=await(await fetch(base+'/v1/templates',{headers:{authorization:'Bearer scene-private'}})).json();assert.equal(templates.templates.length,2,'immutable templates survive restart')}finally{await close(scene);fs.rmSync(dir,{recursive:true,force:true})}
 console.log('Scene service: authenticated Console proxy, binary upload, optimistic locking, immutable releases, bundles and restart persistence passed');
})().catch(e=>{console.error(e);process.exitCode=1});
