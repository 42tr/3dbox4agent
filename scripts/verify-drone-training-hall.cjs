'use strict';
// Inspect the exported geometry and import it in isolated Console browser contexts.
const fs=require('node:fs'),path=require('node:path'),http=require('node:http'),assert=require('node:assert/strict');
const {build}=require('esbuild'),{chromium}=require('playwright');
const C=require('../packages/scene-core'),G=require('../packages/scene-core/src/glb-scene'),I=require('../packages/scene-core/src/scene-import'),{readGLB}=require('../packages/scene-core/src/glb');
const dir=path.resolve(process.argv[2]||'.3dbox/asset-packs/drone-training-hall'),base=process.argv[3]||'http://127.0.0.1:18787';
async function until(check,label){const end=Date.now()+30000;while(Date.now()<end){if(await check())return;await new Promise(r=>setTimeout(r,75))}throw Error('Timed out: '+label)}
(async()=>{
 const audit=JSON.parse(fs.readFileSync(path.join(dir,'blender-audit.json'))),models=[];
 for(const name of ['drone-training-hall.glb','drone-training-hall-cutaway.glb']){
  const data=fs.readFileSync(path.join(dir,name)),analysis=await G.analyzeGLBScene(data,name),{json}=readGLB(data);
  assert.deepEqual(analysis.warnings,[]);assert(analysis.nodes.every(n=>n.identity==='stable'));
  const triangleCount=json.meshes.reduce((sum,m)=>sum+m.primitives.reduce((n,p)=>n+json.accessors[p.indices].count/3,0),0);
  assert(triangleCount<=160000 && data.length<50*1024*1024 && analysis.nodes.length<300);
  if(name==='drone-training-hall.glb')assert.equal(triangleCount,audit.triangles);
  const doc=C.createDocument('hall-qa','无人机穿越训练场',true),plan=await I.prepareSceneImport(doc,analysis,{sourceId:'hall'}),preview=I.previewSceneImport(doc,plan);
  assert.deepEqual(preview.issues,[]);assert(plan.layout.offset.every((n,i)=>Math.abs(n-[50,0,50][i])<1e-6));
  assert.equal(preview.document.entities.filter(e=>e.kind!=='decoration').length,0);
  const again=await I.prepareSceneImport(preview.document,analysis,{sourceId:'hall'}),update=I.previewSceneImport(preview.document,again);
  assert(update.changes.every(row=>row.status==='无变化'));
  models.push({name,bytes:data.length,nodes:analysis.nodes.length,triangles:triangleCount,sha256:analysis.hash,bounds:analysis.bounds,import:true,stableUpdate:true});
 }
 const bundle=await build({stdin:{resolveDir:path.resolve(__dirname,'..'),sourcefile:'hall-geometry-qa.mjs',contents:`
  import * as THREE from 'three';
  import {GLTFLoader} from 'three/addons/loaders/GLTFLoader.js';
  (async()=>{
   const bytes=await(await fetch('/model.glb')).arrayBuffer(),gltf=await new GLTFLoader().parseAsync(bytes,'');gltf.scene.updateMatrixWorld(true);
   const gates=await(await fetch('/gates.json')).json(),checks=[];
   for(const g of gates){
    const object=gltf.scene.getObjectByName('SM_'+g.id.replaceAll('-','_').replace('circle_gate','Circle_Gate').replace('square_gate','Square_Gate'));
    if(!object)throw Error('Gate missing: '+g.id);
    const [x,y,z]=g.centerBlender,ray=new THREE.Raycaster(new THREE.Vector3(x,z,-y+2),new THREE.Vector3(0,0,-1),0,4);
    if(ray.intersectObject(object,true).length)throw Error('Gate opening filled: '+g.id);
    const offset=g.shape==='circle'?g.outerDiameter/2-.09:(g.clearWidth+.14)/2;
    ray.ray.origin.x+=offset;
    if(!ray.intersectObject(object,true).length)throw Error('Gate rim missing: '+g.id);
    checks.push(g.id);
   }
   const floor=gltf.scene.getObjectByName('SM_Floor');
   if(!floor.material.map?.image||floor.material.map.image.width!==512)throw Error('Embedded floor texture did not decode');
   const renderer=new THREE.WebGLRenderer({antialias:true,preserveDrawingBuffer:true});renderer.setSize(1600,900);
   renderer.outputColorSpace=THREE.SRGBColorSpace;renderer.toneMapping=THREE.ACESFilmicToneMapping;renderer.toneMappingExposure=.85;
   document.body.append(renderer.domElement);
   const scene=new THREE.Scene();scene.background=new THREE.Color(0x697176);scene.add(gltf.scene);
   scene.add(new THREE.HemisphereLight(0xe4ecf1,0x6a6b63,1.9));
   const light=new THREE.DirectionalLight(0xf0f4f4,2);light.position.set(0,18,20);scene.add(light);
   const camera=new THREE.PerspectiveCamera(2*Math.atan(36/38/ (1600/900))*180/Math.PI,1600/900,.1,200);
   camera.position.set(0,1.8,28.5);camera.lookAt(0,1.8,-15);camera.setViewOffset(1600,900,0,-256,1600,900);
   renderer.render(scene,camera);window.qa={gatesHollow:checks.length,embeddedTexture:true};
  })().catch(e=>{window.qaError=e.message;throw e});
 `},bundle:true,platform:'browser',write:false,logLevel:'silent'});
 const server=http.createServer((req,res)=>{
  if(req.url==='/bundle.js'){res.setHeader('content-type','text/javascript');return res.end(bundle.outputFiles[0].contents)}
  if(req.url==='/model.glb')return res.end(fs.readFileSync(path.join(dir,'drone-training-hall.glb')));
  if(req.url==='/gates.json'){res.setHeader('content-type','application/json');return res.end(JSON.stringify(audit.gates))}
  res.setHeader('content-type','text/html');res.end('<body style="margin:0"><script src="/bundle.js"></script>');
 });
 let browser;
 try{
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  browser=await chromium.launch({headless:true,args:['--enable-unsafe-swiftshader']});
  const context=await browser.newContext({viewport:{width:1600,height:900}}),page=await context.newPage();
  await page.goto('http://127.0.0.1:'+server.address().port);await page.waitForFunction(()=>window.qa||window.qaError);
  assert.equal(await page.evaluate(()=>window.qaError),undefined);
  const geometry=await page.evaluate(()=>window.qa);assert.equal(geometry.gatesHollow,13);
  await page.screenshot({path:path.join(dir,'webgl-reference.png')});await context.close();
  for(const model of models){
   const ctx=await browser.newContext({viewport:{width:1600,height:1000}});
   try{
    const p=await ctx.newPage(),errors=[];p.on('pageerror',e=>errors.push(e.message));await p.goto(base);
    await p.getByRole('button',{name:'场景编辑器',exact:true}).click();const editor=p.getByRole('region',{name:'场景搭建'});
    await editor.getByRole('tab',{name:'本地',exact:true}).click();await editor.getByRole('button',{name:'新建空白场景',exact:true}).click();
    await editor.locator('input[data-import=scene]').setInputFiles(path.join(dir,model.name));
    const preview=editor.getByRole('region',{name:'整场景导入预览'});await preview.waitFor();
    await until(()=>editor.locator('canvas[data-scene-assets=ready]').count(),'all hall nodes and textures');
    assert.equal(await preview.locator('[data-node-key]').count(),model.nodes);assert.equal(await preview.getByRole('alert').count(),0);
    await preview.getByRole('button',{name:'应用到草稿',exact:true}).click();
    await until(()=>editor.locator('.se-tree-row').count().then(n=>n===model.nodes),'imported hierarchy');
    await p.screenshot({path:path.join(dir,'console-'+model.name.replace('.glb','.png'))});
    assert.deepEqual(errors,[]);model.consoleImport=true;model.pageErrors=errors;
   }finally{await ctx.close()}
  }
  fs.writeFileSync(path.join(dir,'validation.json'),JSON.stringify({result:'PASS',base,geometry,models},null,2)+'\n');
  console.log(JSON.stringify({result:'PASS',geometry,models:models.map(({name,nodes,triangles,consoleImport})=>({name,nodes,triangles,consoleImport}))},null,2));
 }finally{if(browser)await browser.close();server.closeAllConnections();await new Promise(r=>server.close(r))}
})().catch(error=>{console.error(error);process.exitCode=1});
