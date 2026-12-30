'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs'),http=require('node:http'),path=require('node:path');
const {chromium}=require('playwright');
const {createServer}=require('../packages/world/server/world-server');
const listen=s=>new Promise(r=>s.listen(0,'127.0.0.1',()=>r('http://127.0.0.1:'+s.address().port)));
const close=s=>new Promise(r=>{s.closeAllConnections();s.close(r)});
(async()=>{
 const journalDir=fs.mkdtempSync(path.join(require('node:os').tmpdir(),'service-only-ui-'));
 const world=createServer({catalogPath:':memory:',journalDir}),worldUrl=await listen(world),requests=[];
 const server=http.createServer(async(req,res)=>{
  if(req.url.startsWith('/control/')){
   const route=req.url==='/control/world/health'?'/health':req.url.slice('/control'.length);
   requests.push({method:req.method,path:route});
   try{
    const body=[];for await(const part of req)body.push(part);
    const response=await fetch(worldUrl+route,{method:req.method,headers:{'content-type':'application/json',...(req.headers.authorization?{authorization:req.headers.authorization}:{})},body:['GET','HEAD'].includes(req.method)?undefined:Buffer.concat(body)});
    res.writeHead(response.status,{'content-type':'application/json'});res.end(Buffer.from(await response.arrayBuffer()));
   }catch(e){res.writeHead(502);res.end(JSON.stringify({error:e.message}))}
  }else{
   const file=path.resolve('packages/console/dist',req.url==='/'?'index.html':req.url.split('?')[0].slice(1));
   if(!file.startsWith(path.resolve('packages/console/dist')+path.sep)||!fs.existsSync(file)){res.writeHead(404);res.end();return}
   res.setHeader('content-type',file.endsWith('.html')?'text/html':file.endsWith('.js')?'text/javascript':'application/octet-stream');res.end(fs.readFileSync(file));
  }
 });
 const base=await listen(server);let browser;
 try{
  browser=await chromium.launch({headless:true,...(process.env.CHROMIUM_PATH?{executablePath:process.env.CHROMIUM_PATH}:{}),args:['--enable-unsafe-swiftshader']});
  const page=await browser.newPage({viewport:{width:1440,height:960}}),errors=[];
  page.on('pageerror',error=>{errors.push(error.message);console.error('browser error:',error.message)});
  page.on('console',message=>{
   if(message.text().includes('Multiple instances of Three.js'))errors.push(message.text());
   if(message.type()==='error')console.error('console:',message.text());
  });
  await page.addInitScript(()=>{
   window.promptedToConnect=false;
   new MutationObserver((_,observer)=>{
    if(document.querySelector('.mc-stage-empty .mc-pill'))window.promptedToConnect=true;
    if(document.querySelector('.mc-source')?.textContent==='世界服务')observer.disconnect();
   }).observe(document,{childList:true,subtree:true});
  });
  // Reload while the first creation response is in flight. World must return
  // the same session when Console resends the request from this tab.
  const lost=Promise.withResolvers();
  await page.route('**/control/sessions',route=>lost.resolve(route.fetch()),{times:1});
  await page.goto(base);
  await page.waitForFunction(()=>!!pendingWorldCreation);
  const {sessionId:firstId}=await (await lost.promise).json();
  assert.ok(firstId);
  await page.reload();
  await page.waitForFunction(id=>remoteId===id&&frames.length>0&&!busy,firstId);
  assert.equal(await page.evaluate(()=>window.promptedToConnect||!!pendingWorldCreation),false);
  assert.equal(await page.evaluate(()=>state.sceneId),'garden-maze-v1');
  const afterRecovery=requests.length;
  // A temporary outage during reload must not replace a recoverable world.
  const retryRoute=route=>route.fulfill({status:503,json:{error:'temporary_unavailable'}});
  await page.route('**/control/world/health',retryRoute,{times:1});
  await page.route('**/control/sessions/*/recording-context',retryRoute,{times:1});
  await page.reload();
  await page.waitForFunction(id=>remoteId===id&&!busy,firstId);
  assert.equal(await page.evaluate(()=>window.promptedToConnect),false);
  // Persistent failures stop at the manual recovery control and keep the session.
  let attempts=0;
  await page.route('**/control/sessions/*/recording-context',route=>{attempts++;return retryRoute(route)});
  await page.reload();
  await page.getByRole('alert').filter({hasText:'恢复世界会话失败'}).waitFor();
  assert.equal(attempts,3);
  await page.unroute('**/control/sessions/*/recording-context');
  await page.locator('.mc-stage-empty').getByRole('button',{name:'恢复世界会话'}).click();
  await page.waitForFunction(id=>remoteId===id&&!busy,firstId);
  assert.deepEqual(requests.slice(afterRecovery).filter(r=>r.method!=='GET'),[],'refresh reuses the first world');
  // Once World confirms that the old session is gone, reconnect paused at T+0.
  await page.getByRole('button',{name:'运行设置',exact:true}).click();
  const settings=page.getByRole('dialog',{name:'场景与世界设置'});
  await settings.locator('select[name=scenario]').selectOption('industrial-park-v2');
  await settings.getByLabel('随机种子').fill('123');
  await settings.getByRole('button',{name:'应用并重新开始',exact:true}).click();
  await page.waitForFunction(()=>state.seed===123&&remoteId&&!busy&&!closingSessions.size);
  const previous=await page.evaluate(()=>({id:remoteId,token:remoteToken}));
  assert.equal((await fetch(worldUrl+'/sessions/'+previous.id,{method:'DELETE',headers:{authorization:'Bearer '+previous.token}})).status,200);
  const beforeExpiry=requests.length;
  await page.reload();
  await page.waitForFunction(id=>remoteId&&remoteId!==id&&!busy,previous.id);
  assert.deepEqual(await page.evaluate(()=>[state.sceneId,state.seed,state.tick,running]),['industrial-park-v2',123,0,false]);
  assert.deepEqual(requests.slice(beforeExpiry).filter(r=>r.method!=='GET'),[{method:'POST',path:'/sessions'}]);
  assert.equal(await page.evaluate(()=>window.promptedToConnect),false);
  await settings.getByRole('button',{name:'关闭实验工具',exact:true}).click();
  assert.deepEqual(await page.evaluate(()=>['create','step','submitAction','assign','sendMessage'].filter(k=>typeof SandboxEngine[k]==='function')),[]);
  async function checkEmptyAccess(){
   assert.deepEqual(await page.evaluate(()=>({observer:$('observerjoin').disabled,journal:$('journalimport').disabled})),{observer:false,journal:false});
   for(const id of ['observerjoin','journalimport']){
    const chooser=page.waitForEvent('filechooser');
    await page.evaluate(id=>$(id).click(),id);await chooser;
   }
  }
  const session=await page.evaluate(()=>({id:remoteId,token:remoteToken}));
  assert.equal(await page.evaluate(()=>running),false,'creation must stay paused');
  await page.getByRole('button',{name:'展开全部 15 台设备'}).click();
  await page.getByRole('searchbox',{name:'筛选设备'}).fill('维修机器人');
  assert.equal(await page.locator('.mc-device-row').count(),5);
  await page.locator('.mc-device-row').filter({hasText:'维修机器人 3'}).click();
  assert.equal(await page.getByRole('button',{name:'展开全部 15 台设备'}).getAttribute('aria-expanded'),'false');
  await page.getByRole('region',{name:'维修机器人 3 详情'}).waitFor();
  const pin=page.locator('.mc-pin-device');
  assert.equal(await pin.getAttribute('aria-pressed'),'true','explicit device selection pins the inspector');
  await pin.click();
  assert.equal(await pin.getAttribute('aria-pressed'),'false');
  await page.locator('.mc-inline-device-actions').getByLabel('移动目标 X',{exact:true}).focus();
  assert.equal(await pin.getAttribute('aria-pressed'),'true','coordinate editing pins the current device');
  await pin.click();
  await page.setViewportSize({width:390,height:844});
  const stage=page.getByRole('region',{name:'仿真场景'});
  const button=name=>page.getByRole('button',{name,exact:true});
  await button('查看任务链').click();
  const normal=await stage.boundingBox();
  await button('缩小场景').click();
  const compact=await stage.boundingBox();
  assert.ok(compact.y>=0&&compact.height<normal.height);
  const search=page.getByLabel('查找任务',{exact:true});
  await search.fill('巡检');
  const card=page.locator('[data-task-card]').first();
  const taskId=await card.getAttribute('data-task-card');
  await card.click();
  await button('查看任务事件').click();
  await button('返回任务链').click();
  assert.equal(await search.inputValue(),'巡检');
  assert.equal(await page.locator('[data-task-card][aria-pressed=true]').getAttribute('data-task-card'),taskId);
  assert.ok(await page.locator('.mc-chain-detail').evaluate(el=>el.open));
  await page.locator('summary[aria-label="记录"]').click();
  await button('事件回放').click();
  const eventFilter=page.getByLabel('回放事件级别');
  await eventFilter.selectOption('issues');
  await button('设备').click();
  await button('查看事件回放').click();
  assert.equal(await eventFilter.inputValue(),'issues');
  for(const viewport of [{width:320,height:640},{width:667,height:375}]){
   await page.setViewportSize(viewport);
   const box=await stage.boundingBox(),tabs=await page.locator('.mc-trace-header').boundingBox();
   assert.ok(box.y>=0&&box.y+box.height<=viewport.height);
   assert.ok(tabs.y>=0&&tabs.y+tabs.height<=viewport.height);
   assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
  }
  await page.setViewportSize({width:1440,height:960});
  await button('工作台').click();
  const archive=await page.evaluate(()=>({format:'3dbox-prototype-v1',source:'server',...recordingExportFields(),config:currentRunConfig(),frames}));
  // Import and play existing frames while connected: no pause, delete, create or step.
  const beforeReplay=requests.length;
  await page.evaluate(input=>loadReplay(input),archive);
  assert.equal(await page.evaluate(()=>!!importedArchive),true);
  assert.equal(await page.evaluate(()=>remoteAction('run')),false);
  await page.getByRole('button',{name:'运行设置',exact:true}).click();
  const restartButton=page.getByRole('button',{name:'应用并重新开始',exact:true});
  await restartButton.waitFor();assert.equal(await restartButton.isDisabled(),true);
  await page.keyboard.press('Escape');
  assert.deepEqual(await page.evaluate(()=>settingsController.submit(worldSettingsContext().key,'restart')),{ok:false,reason:'imported_replay'});
  assert.equal(await page.evaluate(()=>connectRemote()),false,'direct lifecycle call also rejects replay restart');
  await page.evaluate(()=>toggleReplayPlayback());await page.waitForTimeout(200);
  assert.equal(requests.slice(beforeReplay).filter(r=>r.method!=='GET').length,0);
  let failedSync=false;
  await page.route('**/control/sessions/**',route=>{
   if(!failedSync&&route.request().method()==='GET'){failedSync=true;return route.fulfill({status:503,json:{error:'temporary_unavailable'}})}
   return route.continue();
  });
  await page.evaluate(()=>returnToWorld());
  assert.equal(failedSync,true);
  await page.waitForFunction(()=>!remoteStale);
  await page.unroute('**/control/sessions/**');
  assert.equal(await page.evaluate(()=>!!importedArchive),false);
  const beforeDisconnect=requests.length;
  await page.locator('summary[aria-label="运行选项"]').click();
  await button('断开连接').click();
  await page.locator('.mc-stage-empty').waitFor();
  await page.reload();
  await page.waitForFunction(()=>serverSettingsAvailable&&!healthChecking);
  assert.equal(await page.evaluate(()=>remoteId),null,'explicit disconnect survives refresh');
  await page.locator('summary[aria-label="任务工具"]').click();
  await page.getByRole('button',{name:'输入控制指令'}).click();
  await page.getByRole('textbox',{name:'控制指令',exact:true}).fill('开始');
  await page.getByRole('button',{name:'执行控制指令'}).click();
  assert.match(await page.locator('.mc-command-response').innerText(),/请先连接世界服务/);
  assert.equal(await page.locator('.mc-device-count').innerText(),'待连接');
  await checkEmptyAccess();
  assert.equal(await page.evaluate(()=>$('map3d').hidden&&$('map').hidden),true,'disconnect hides stale world canvases');
  assert.equal(requests.slice(beforeDisconnect).filter(r=>r.method!=='GET').length,0,'disconnect is not pause/delete');
  assert.equal((await fetch(worldUrl+'/sessions/'+session.id,{headers:{authorization:'Bearer '+session.token}})).status,200);
  await page.setInputFiles('#journalfile',{name:'journal.json',mimeType:'application/json',buffer:Buffer.from(JSON.stringify({format:'3dbox-journal-access-v1',sessionId:session.id,adminToken:session.token}))});
  await page.waitForFunction(()=>!!journalImported&&!$('journalread').disabled);
  const issued=await fetch(worldUrl+'/sessions/'+session.id+'/observer/credentials',{method:'POST',headers:{authorization:'Bearer '+session.token,'content-type':'application/json'},body:'{}'}).then(r=>r.json());
  const beforeObserver=requests.length;
  await page.setInputFiles('#observerfile',{name:'observer.json',mimeType:'application/json',buffer:Buffer.from(JSON.stringify({format:'3dbox-observer-access-v1',sessionId:issued.sessionId,observerToken:issued.observerToken}))});
  await page.waitForFunction(()=>remoteObserver&&!!remoteId&&!busy);
  await page.evaluate(()=>disconnectWorld());
  assert.equal(requests.slice(beforeObserver).filter(r=>r.method!=='GET').length,0,'joining/exiting observer never pauses or deletes');
  // A live session must retain its own scene/config/export context when disconnected
  // while displaying a different scene B's imported replay.
  await page.evaluate(()=>resumeServerSession());
  await page.waitForFunction(()=>!!remoteId&&!busy&&!remoteStale);
  const liveA=await page.evaluate(()=>({id:remoteId,scene:currentScene,custom:currentCustom,config:currentRunConfig(),exportFields:recordingExportFields()}));
  const replayB=await page.evaluate(input=>{
   const copy=structuredClone(input);
   const scene=structuredClone(currentScene);scene.id='replay-scene-b';scene.name='Replay scene B';
   copy.config={...copy.config,sceneId:scene.id,scene};
   for(const frame of copy.frames)frame.sceneId=scene.id;
   delete copy.recordingContext;delete copy.worldRuntime;
   return copy;
  },archive);
  await page.evaluate(input=>loadReplay(input),replayB);
  assert.equal(await page.evaluate(()=>currentScene.id),'replay-scene-b');
  const beforeReplayDisconnect=requests.length;
  await page.evaluate(()=>disconnectWorld());
  assert.deepEqual(await page.evaluate(()=>savedServerSession),{id:session.id,credential:session.token,...liveA.config});
  assert.equal(requests.slice(beforeReplayDisconnect).filter(r=>r.method!=='GET').length,0,'disconnect during replay must not create, pause or delete');
  await page.evaluate(()=>resumeServerSession());
  await page.waitForFunction(()=>!!remoteId&&!busy&&!remoteStale);
  assert.deepEqual(await page.evaluate(()=>({id:remoteId,scene:currentScene,custom:currentCustom,config:currentRunConfig(),exportFields:recordingExportFields()})),liveA,'restored scene, config and exported recording context must all belong to A');
  // Explicit replay wins over delayed startup health + cached-session restore.
  let healthRoute;
  await page.route('**/control/world/health',route=>{healthRoute=route});
  await page.reload();
  while(!healthRoute)await page.waitForTimeout(20);
  await page.evaluate(input=>loadReplay(input),archive);
  await healthRoute.fulfill({json:await fetch(worldUrl+'/health').then(r=>r.json())});
  await page.waitForFunction(()=>!healthChecking);
  assert.equal(await page.evaluate(()=>remoteId),null);
  assert.equal(await page.evaluate(()=>!!importedArchive),true);
  await page.unroute('**/control/world/health');
  await page.evaluate(()=>returnToWorld());
  await page.evaluate(()=>checkWorldHealth());
  await page.getByRole('button',{name:'恢复世界会话',exact:true}).first().click();
  await page.waitForFunction(()=>remoteId!==null&&frames.length>0);
  for(const status of [401,403,404]){
   await page.evaluate(input=>loadReplay(input),archive);
   await page.route('**/control/sessions/**',route=>route.fulfill({status,json:{error:status===404?'session_not_found':'access_denied'}}));
   await page.evaluate(()=>returnToWorld());
   assert.equal(await page.evaluate(()=>remoteFailure),status===404?'session_closed':'access_denied');
   assert.equal(await page.evaluate(()=>remoteAction('run')),false);
   await page.unroute('**/control/sessions/**');
   await page.evaluate(()=>disconnectWorld());
   await page.evaluate(()=>resumeServerSession());
   await page.waitForFunction(()=>!!remoteId&&!remoteStale&&!remoteFailure);
  }
  page.once('dialog',dialog=>dialog.accept());await page.evaluate(()=>endWorldSession());
  assert.equal((await fetch(worldUrl+'/sessions/'+session.id,{headers:{authorization:'Bearer '+session.token}})).status,404);
  // A standalone imported replay has an explicit exit, with no world creation.
  const beforeStandalone=requests.filter(r=>r.method==='POST').length;
  await page.evaluate(input=>loadReplay(input),archive);
  await page.evaluate(()=>returnToWorld());
  assert.equal(await page.evaluate(()=>frames.length),0);
  assert.equal(await page.evaluate(()=>!!importedArchive),false);
  assert.equal(requests.filter(r=>r.method==='POST').length,beforeStandalone);
  assert.equal(await page.evaluate(()=>$('map3d').hidden&&$('map').hidden),true,'closing standalone replay hides stale frames');
  assert.deepEqual(errors,[]);
  // Non-JSON and incompatible health failures remain visible and never fall back.
  await page.route('**/control/world/health',route=>route.fulfill({status:503,contentType:'text/html',body:'unavailable'}));
  await page.reload();await page.getByRole('alert').filter({hasText:'非 JSON'}).waitFor();
  assert.equal(await page.evaluate(()=>frames.length),0);
  await page.unroute('**/control/world/health');
  await page.route('**/control/world/health',route=>route.fulfill({json:{protocol:99,features:{},runtime:{}}}));
  await page.getByRole('button',{name:'重试世界服务',exact:true}).first().click();
  await page.getByRole('alert').filter({hasText:'协议不兼容'}).waitFor();
  await page.unroute('**/control/world/health');
  await page.getByRole('button',{name:'重试世界服务',exact:true}).first().click();
  await page.waitForFunction(()=>remoteId!==null&&!busy&&!running);
  assert.deepEqual(errors,[]);
  console.log('world-service-only browser: interrupted creation, bounded recovery, expired session, engine boundary, paused create, replay isolation, disconnect, resume, confirmed end and health errors passed');
 }finally{await browser?.close();await close(server);await close(world);fs.rmSync(journalDir,{recursive:true,force:true})}
})().catch(error=>{console.error(error);process.exitCode=1});
