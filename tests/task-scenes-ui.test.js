'use strict';
const assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {chromium}=require('playwright');
const {createServer,createConsoleServer}=require('./service-fixtures');
const {hashPassword}=require('../packages/console/server/console-auth');
const Core=require('../packages/scene-core');
const {DroneClient}=require('../packages/agent/src/drone-client');
const {waypointInput}=require('../packages/world/src/drone-training/navigation');
const listen=s=>new Promise((resolve,reject)=>{
 s.once('error',reject);
 s.listen(0,'127.0.0.1',()=>resolve('http://127.0.0.1:'+s.address().port));
});
const close=s=>new Promise(resolve=>{s.closeAllConnections?.();s.close(resolve)});
const button=(root,name)=>root.getByRole('button',{name,exact:true});
const click=(root,name)=>button(root,name).click();
const capture=async(page,name)=>{
 if(process.env.TASK_SCENE_SCREENSHOTS)await page.screenshot({path:path.join(process.env.TASK_SCENE_SCREENSHOTS,name+'.png')});
};

async function seedPreviousDatabase(page){
 await page.evaluate(doc=>new Promise((resolve,reject)=>{
  const opening=indexedDB.open('3dbox-scene-builder',2);
  opening.onupgradeneeded=()=>{
   const db=opening.result;
   const docs=db.createObjectStore('documents',{keyPath:'id'});
   db.createObjectStore('assets',{keyPath:'digest'});
   db.createObjectStore('templates',{keyPath:'id'});
   docs.put({id:doc.id,document:doc,updatedAt:new Date().toISOString()});
  };
  opening.onerror=()=>reject(opening.error);
  opening.onsuccess=()=>{opening.result.close();resolve()};
 }),Core.createDocument('old-project','升级前的空白工程',true));
}

// Flip one byte in the stored model without changing its digest or the scene.
// A second call restores the original bytes for a retry in the same menu.
async function flipModelByte(page,name){
 await page.evaluate(name=>new Promise((resolve,reject)=>{
  const open=indexedDB.open('3dbox-scene-builder');
  open.onerror=()=>reject(open.error);
  open.onsuccess=()=>{
   const db=open.result,tx=db.transaction(['taskScenes','assets'],'readwrite');
   tx.oncomplete=()=>{db.close();resolve()};
   tx.onabort=()=>{db.close();reject(tx.error)};
   const scene=tx.objectStore('taskScenes').get(name);
   scene.onsuccess=()=>{
    const [hash]=Object.keys(scene.result.document.assets);
    const assets=tx.objectStore('assets'),model=assets.get(hash);
    model.onsuccess=()=>{
     const bytes=new Uint8Array(model.result.bytes);
     bytes[0]^=1;
     assets.put({...model.result,bytes});
    };
   };
  };
 }),name);
}

async function storageErrors(page,editor,dialog,base){
 // A quota failure cannot quietly replace an existing entry or close the editor.
 await click(editor,'设为任务场景');
 await dialog.getByLabel('任务场景名称').fill('南区巡检');
 await page.evaluate(()=>{
  const original=IDBObjectStore.prototype.put;
  IDBObjectStore.prototype.put=function(...args){
   if(this.name!=='taskScenes')return original.apply(this,args);
   IDBObjectStore.prototype.put=original;
   throw new DOMException('quota exceeded','QuotaExceededError');
  };
 });
 await click(dialog,'更新任务场景');
 await dialog.getByText(/未能写入任务场景/).waitFor();
 // Keep this confirmation open while a second editor replaces the same version.
 const other=await page.context().newPage();
 try{
  other.setDefaultTimeout(15000);
  await other.goto(base);
  await click(other,'场景编辑器');
  const second=other.getByRole('region',{name:'场景搭建',exact:true});
  await require('./fixtures/scene-editor').openInspectionScene(second);
  await click(second,'设为任务场景');
  const update=second.getByRole('dialog',{name:'保存为任务场景'});
  await update.getByLabel('任务场景名称').fill('南区巡检');
  await click(update,'更新任务场景');
  await second.getByRole('dialog',{name:'已保存任务场景'}).waitFor();
 }finally{await other.close()}
 await click(dialog,'更新任务场景');
 await dialog.getByText(/已被更新或移除/).waitFor();
 await click(dialog,'取消');
}

async function flightAgent(page,settings,route,base){
 await page.evaluate(()=>Object.defineProperty(navigator,'clipboard',{configurable:true,value:{
  writeText:async text=>{window.flightCopy=text}
 }}));
 const panel=settings.locator('.mc-flight-agent');
 await panel.locator('summary').click();
 await click(panel,'复制训练接入提示词');
 await panel.getByText(/等待起飞/).waitFor();
 const prompt=await page.evaluate(()=>window.flightCopy);
 const url=new URL(prompt.match(/会话地址 (https?:\/\/\S+)/)[1]);
 const token=prompt.match(/Authorization: Bearer (\S+)/)[1];
 assert.equal(url.origin,base);
 assert.match(url.pathname,/^\/training\/v1\/sessions\/[a-f0-9-]{36}$/);
 assert(!prompt.includes('室内飞行训练'));
 assert(!await page.evaluate(value=>[document.body.innerText,JSON.stringify(localStorage),JSON.stringify(sessionStorage)].some(t=>t.includes(value)),token));
 const client=new DroneClient({baseUrl:base,token,sessionId:url.pathname.split('/').pop()});
 const report=await client.report();
 assert(prompt.includes(report.courseHash));
 await click(panel,'新增接入');
 await click(panel,'复制训练接入提示词');
 await panel.getByText('接入列表 · 2',{exact:true}).waitFor();
 const other=await page.evaluate(()=>window.flightCopy);
 const secondId=other.match(/sessions\/([a-f0-9-]{36})/)[1];
 const secondToken=other.match(/Authorization: Bearer (\S+)/)[1];
 assert(token!==secondToken&&!url.pathname.endsWith(secondId));
 const second=new DroneClient({baseUrl:base,token:secondToken,sessionId:secondId});
 const card=panel.getByRole('group',{name:'练习 '+secondId.slice(0,8)});
 assert.equal((await second.report()).courseHash,report.courseHash);
 await page.evaluate(()=>{window.flightCopy=null});
 await click(card,'再次复制训练提示词');
 await page.waitForFunction(()=>!!window.flightCopy);
 assert(await page.evaluate(value=>window.flightCopy===value,other));
 assert(!await page.evaluate(value=>[document.body.innerText,JSON.stringify(localStorage),JSON.stringify(sessionStorage)].some(t=>t.includes(value)),secondToken));
 await panel.getByText('接入列表 · 2',{exact:true}).evaluate(el=>el.scrollIntoView({block:'start'}));
 await capture(page,'agent-parallel');
 await click(card,'结束接入');
 assert(await button(card,'保留运行').evaluate(el=>el===document.activeElement));
 await click(card,'确认结束');
 await card.waitFor({state:'hidden'});
 await assert.rejects(second.report(),e=>e.status===404||e.status===410);
 assert.equal((await client.report()).courseHash,report.courseHash);
 assert.equal(report.course.sequence.length,3);
 assert.equal(report.course.sceneDocument?.trainingRoutes,undefined);
 assert.match(report.course.name,/室内飞行训练.*室内三环入门/);
 const started=await client.start();
 assert.equal(started.clock,'manual');
 assert.equal(started.history.enabled,false);
 await client.step(report.course.countdownSeconds*20+1);
 await client.action({up:.3});await client.step(4);
 assert.equal(client.state.status,'running');
 await client.observe();
 await click(panel,'刷新进度');
 await panel.getByText('飞行中 · 已通过 0/3 件器材 · 第 '+client.state.tick+' 步').waitFor();
 await capture(page,'agent');
 await route.selectOption({label:'十三器材全程'});
 await panel.locator('summary').click();
 assert.equal(await button(panel,'结束接入').count(),0);
 await route.selectOption({label:'室内三环入门'});
 await panel.locator('summary').click();
 // Fly the remainder from external observations. No baseline command is
 // sent to the server, and the original workbench clock stays independent.
 const pilot={config:report.course};
 while(client.state.status==='running'){
  pilot.state=client.state;
  await client.action(waypointInput(pilot));
  await client.step(6);
 }
 const {result}=await client.report();
 assert.equal(result.status,'completed');
 assert.equal(result.next,3);
 assert.equal(result.baseline,false);
 await click(panel,'刷新进度');
 await panel.getByText(/已完成 · 已通过 3\/3 件器材/).waitFor();
 await click(panel,'结束接入');
 await button(panel,'复制训练接入提示词').waitFor();
 await assert.rejects(client.report(),e=>e.status===404||e.status===410);
 // The production World has an authenticated run index, unlike the
 // in-process reference fixture. No training token survives this reload.
 if(process.env.BOX_BACKEND_BIN){
  await click(panel,'复制训练接入提示词');
  await panel.getByText(/等待起飞/).waitFor();
  const third=await page.evaluate(()=>window.flightCopy);
  const sessionId=third.match(/sessions\/([a-f0-9-]{36})/)[1];
  const restored=new DroneClient({baseUrl:base,token:third.match(/Authorization: Bearer (\S+)/)[1],sessionId});
  await page.route(base+'/training/v1/sessions/'+sessionId,route=>route.fulfill({status:401,json:{error:'unauthorized'}}),{times:1});
  await click(panel,'结束接入');
  await click(panel,'确认结束');
  await panel.getByText(/尚未确认练习是否结束/).waitFor();
  assert.equal((await restored.report()).courseHash,report.courseHash);
  await click(settings,'关闭实验工具');
  await page.waitForURL(base+'/');
  await page.reload();
  await page.waitForFunction(()=>remoteId&&!busy);
  await click(page,'运行设置');
  await settings.locator('select[name=scenario]').selectOption({label:'室内飞行训练'});
  await route.selectOption({label:'室内三环入门'});
  await panel.locator('summary').click();
  const practice=panel.getByRole('group',{name:'练习 '+sessionId.slice(0,8)});
  await practice.getByText(/管理员权限结束/).waitFor();
  assert.equal(await button(practice,'再次复制训练提示词').count(),0);
  await click(practice,'结束接入');
  await click(practice,'确认结束');
  await practice.waitFor({state:'hidden'});
  await assert.rejects(restored.report(),e=>e.status===404||e.status===410);
 }
 await panel.locator('summary').click();
 await page.evaluate(()=>{delete navigator.clipboard;delete window.flightCopy});
}

async function exercise(page,base){
 const errors=[];
 page.on('pageerror',e=>errors.push(e.message));
 page.setDefaultTimeout(15000);
 const editor=page.getByRole('region',{name:'场景搭建',exact:true});
 const dialog=editor.getByRole('dialog',{name:'保存为任务场景'});
 const saved=editor.getByRole('dialog',{name:'已保存任务场景'});
 const settings=page.getByRole('dialog',{name:'场景与世界设置'});
 const scene=settings.locator('select[name=scenario]');
 const name=editor.getByLabel('场景名称',{exact:true});
 const select=async label=>{
  const value=await scene.selectOption({label});
  await page.waitForFunction(id=>document.querySelector('select[name=scenario]')?.value===id,value[0]);
 };
 const apply=async label=>{
  await click(settings,'应用并重新开始');
  await page.waitForFunction(label=>!busy&&currentScene?.name===label,label);
 };
 async function save(label,go=false,update=false){
  await click(editor,'保存选项');
  await click(editor,'保存为任务场景');
  await dialog.getByLabel('任务场景名称').fill('   ');
  assert(await button(dialog,'保存任务场景').isDisabled());
  await dialog.getByLabel('任务场景名称').fill(label);
  await button(dialog,update?'更新任务场景':'保存任务场景').waitFor();
  if(update)await dialog.getByText(/已有同名任务场景/).waitFor();
  if(go&&!update)await capture(page,'save');
  await click(dialog,update?'更新任务场景':'保存任务场景');
  await click(saved,go?'前往运行设置':'继续搭建');
  if(go)await settings.waitFor();
 }
 await page.goto(base);
 await page.waitForFunction(()=>remoteId&&!busy);
 const original=await page.evaluate(()=>remoteId);
 await seedPreviousDatabase(page);
 assert.deepEqual(await page.evaluate(()=>[currentScene.id,currentScene.name,currentCustom,state.worldSize,state.agents.length,state.tasks.length,running]),
  ['garden-maze-v1','日晷花园迷宫',false,256,1,6,false]);
 await click(page,'运行设置');
 assert.equal(await scene.inputValue(),'garden-maze-v1');
 assert.equal(await scene.locator('option').first().textContent(),'日晷花园迷宫');
 assert.equal(await scene.locator('option[value=garden-maze-v1]').count(),1);
 await settings.getByText('256 × 256 m · 1 台设备 · 6 项任务').waitFor();
 await click(settings,'关闭实验工具');
 await click(page,'场景编辑器');
 await editor.getByText('已保存到此浏览器',{exact:true}).waitFor();
 assert.equal(await name.inputValue(),'升级前的空白工程');
 await page.setViewportSize({width:320,height:568});
 await editor.locator('.se-file-toggle').click();
 await click(editor,'保存为任务场景');
 assert(await dialog.evaluate(el=>el.scrollWidth<=el.clientWidth+1));
 assert(await button(dialog,'保存任务场景').isDisabled());
 await page.keyboard.press('Escape');
 await page.setViewportSize({width:1440,height:900});
 const doc=Core.createDocument('workshop','北区巡检草稿');
 doc.world.taskFlow={version:1,nodes:[{id:'delay',type:'delay',name:'等待开工',steps:3}],
   links:[{from:'delay',to:doc.tasks[0].id,port:'out'}]};
 await editor.locator('input[data-import=asset]').setInputFiles({name:'north.json',mimeType:'application/json',buffer:Buffer.from(JSON.stringify(doc))});
 await page.waitForFunction(()=>document.querySelector('.se-title')?.value==='北区巡检草稿');
 await editor.locator('input[data-import=asset]').setInputFiles(path.resolve('packages/console/assets/mission-control/codex-outpost/scout-rover.glb'));
 await editor.getByText(/已导入 scout-rover.glb/).waitFor();
 await save('  北区定时巡检  ');
 await name.fill('草稿改动');
 await require('./fixtures/scene-editor').openInspectionScene(editor);
 await save('南区巡检');
 await storageErrors(page,editor,dialog,base);
 await save('  南区巡检  ',true,true);
 await page.waitForFunction(()=>worldSettingsContext().taskSceneId&&customScene.name==='南区巡检');
 assert.equal(await scene.locator('optgroup[label="我的任务场景"] option').count(),2);
 assert.equal(await page.evaluate(()=>remoteId),original);
 const staged=await scene.inputValue();
 await flipModelByte(page,'北区定时巡检');
 await scene.selectOption({label:'北区定时巡检'});
 await settings.getByText(/模型文件已损坏/).waitFor();
 assert.equal(await scene.inputValue(),staged);
 assert.equal(await page.evaluate(()=>customScene.name),'南区巡检');
 assert.equal(await page.evaluate(()=>remoteId),original);
 await flipModelByte(page,'北区定时巡检');
 await select('北区定时巡检');
 await settings.getByText(/模型文件已损坏/).waitFor({state:'hidden'});
 await settings.getByText('巡检作业点',{exact:true}).first().waitFor({state:'attached'});
 assert.equal(await page.evaluate(()=>remoteId),original);
 await capture(page,'world');
 await apply('北区定时巡检');
 assert.equal(await page.evaluate(()=>state.taskFlow.nodes.length),1);
 await page.waitForFunction(()=>document.querySelector('#map3d')?.dataset.sceneAssets==='ready');
 const north=await page.evaluate(()=>remoteId);
 assert.notEqual(north,original);
 await click(settings,'关闭实验工具');

 // A reload reattaches the active presentation, without overwriting the mutable draft.
 await page.reload();
 await page.waitForFunction(id=>remoteId===id&&!busy,north);
 await page.waitForFunction(()=>liveSceneRelease?.document.name==='北区定时巡检'&&document.querySelector('#map3d')?.dataset.sceneAssets==='ready');
 // Losing the server session must not also lose the exact local model revision.
 const revision=await page.evaluate(()=>liveSceneRelease.taskSceneId);
 await page.evaluate(()=>request('/sessions/'+remoteId,'DELETE'));
 await page.reload();
 await page.waitForFunction(id=>remoteId&&remoteId!==id&&!busy,north);
 await page.waitForFunction(()=>document.querySelector('#map3d')?.dataset.sceneAssets==='ready');
 assert.deepEqual(await page.evaluate(()=>[liveSceneRelease?.taskSceneId,currentScene.id,state.tick,running]),[revision,revision,0,false]);
 await click(page,'运行设置');
 await settings.getByText(/本机保存/).waitFor();
 assert.equal(await scene.locator('option:checked').textContent(),'北区定时巡检');
 await select('南区巡检');
 assert.equal(await page.evaluate(()=>currentScene.name),'北区定时巡检');
 await apply('南区巡检');
 assert.equal(await page.evaluate(()=>!!state.taskFlow),false);
 await select('现代工业园区');
 await apply('现代工业园区');
 assert.equal(await page.evaluate(()=>liveSceneRelease),null);
 await click(settings,'关闭实验工具');

 // A training scene keeps every route and gets its own flight session.
 const beforeFlight=await page.evaluate(()=>remoteId);
 await click(page,'场景编辑器');
 await editor.getByText('已恢复本地草稿',{exact:true}).or(editor.getByText('已保存到此浏览器',{exact:true})).first().waitFor();
 await editor.locator('input[data-import=asset]').setInputFiles(path.resolve('output/indoor-drone-hall.3dtraining'));
 await editor.locator('canvas[data-route-gates="13"]').waitFor();
 await save('室内飞行训练',true);
 const route=settings.locator('select[name=trainingRoute]');
 await route.waitFor();
 assert.equal(await route.locator('option').count(),4);
 assert.equal(await route.locator('option:checked').textContent(),'十三器材全程');
 await capture(page,'all-gates');
 await route.selectOption({label:'室内三环入门'});
 await settings.getByText('无人机训练 · 3 件器材').waitFor();
 assert.equal(await button(settings,'应用并重新开始').count(),0);
 await capture(page,'flight');
 await page.setViewportSize({width:390,height:844});
 await flightAgent(page,settings,route,base);
 assert.equal(await page.evaluate(()=>remoteId),beforeFlight);
 assert(await settings.evaluate(el=>el.scrollWidth<=el.clientWidth+1));
 await capture(page,'mobile');
 const created=page.waitForResponse(r=>r.request().method()==='POST'&&r.url().endsWith('/training/v1/sessions'));
 await click(settings,'进入训练');
 const launched=await (await created).json();
 assert.equal(launched.course.gates.length,3);
 assert.match(launched.course.name,/室内飞行训练.*室内三环入门/);
 const flight=page.getByRole('dialog',{name:'场景试飞'});
 await button(flight,'观看基准飞行').waitFor();
 await click(flight,'返回任务场景');
 await route.waitFor();
 assert.equal(await route.locator('option:checked').textContent(),'室内三环入门');
 assert.equal(await page.evaluate(()=>remoteId),beforeFlight);
 await page.setViewportSize({width:1440,height:900});
 await click(settings,'编辑副本');
 await editor.locator('canvas[data-route-gates="3"]').waitFor();
 assert.equal(await name.inputValue(),'室内飞行训练');
 await name.fill('另一个训练场');
 await click(editor,'工作台');
 await click(page,'运行设置');
 await select('室内飞行训练');
 assert.equal(await route.locator('option:checked').textContent(),'十三器材全程','editing a copy must not change the saved route');
 await click(settings,'移除');
 await click(settings,'取消');
 await click(settings,'移除');
 await click(settings,'确认移除');
 await route.waitFor({state:'hidden'});
 assert.equal(await scene.locator('optgroup[label="我的任务场景"] option').count(),2);
 assert.equal(await page.evaluate(()=>remoteId),beforeFlight);
 await select('南区巡检');
 await apply('南区巡检');
 const south=await page.evaluate(()=>remoteId);
 await settings.getByText(/本机保存/).waitFor();
 await click(settings,'移除');
 await click(settings,'确认移除');
 await page.waitForFunction(()=>worldConfig.scenario==='garden-maze-v1');
 assert.equal(await scene.locator('option:checked').textContent(),'日晷花园迷宫');
 assert.equal(await scene.locator('optgroup[label="我的任务场景"] option').count(),1);
 assert.equal(await page.evaluate(()=>remoteId),south);
 assert.equal(await page.evaluate(()=>currentScene.name),'南区巡检');
 await apply('日晷花园迷宫');
 assert.equal(await page.evaluate(()=>currentCustom||!!liveSceneRelease),false);
 assert.equal(await page.evaluate(()=>state.obstacles.length),64);
 assert.deepEqual(errors,[]);
}

(async()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'task-scenes-ui-'));
 const token='test-private';
 const world=createServer({catalogPath:path.join(dir,'world.sqlite3'),trainingDataDir:path.join(dir,'training'),trainingOperatorToken:token});
 const worldUrl=await listen(world);
 const auth={username:'admin',passwordHash:await hashPassword('test-password'),operatorToken:token,dataDir:path.join(dir,'auth')};
 const server=createConsoleServer({worldUrl,controlUrl:worldUrl,auth});
 const base=await listen(server);
 let browser,page;
 try{
  browser=await chromium.launch({headless:true,args:['--enable-unsafe-swiftshader']});
  const context=await browser.newContext({viewport:{width:1440,height:900}});
  const login=await context.request.post(base+'/auth/login',{headers:{origin:base},data:{username:'admin',password:'test-password'}});
  assert.equal(login.status(),200);
  page=await context.newPage();
  await page.route('**/control/world/health',async route=>route.fulfill({response:await context.request.get(worldUrl+'/health')}));
  await exercise(page,base);
  console.log('Task scenes: named snapshots, update, switching, workflow and model restore, training routes, separate launch, copy and removal passed');
 }catch(error){
  if(page&&!page.isClosed()){
   await capture(page,'failed');
   console.error((await page.locator('dialog[open]').allTextContents()).join(' ').slice(-700));
  }
  throw error;
 }finally{
  await browser?.close();await close(server);await close(world);fs.rmSync(dir,{recursive:true,force:true});
 }
})().catch(error=>{console.error(error);process.exitCode=1});
