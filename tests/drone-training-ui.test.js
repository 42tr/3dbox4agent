'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {chromium}=require('playwright');
const {createServer}=require('../packages/world/server/world-server');
const {createConsoleServer}=require('../packages/console/server/console-server');
const {hashPassword}=require('../packages/console/server/console-auth');
const R=require('../packages/world/src/drone-training/runtime');
const listen=s=>new Promise(r=>s.listen(0,'127.0.0.1',()=>r('http://127.0.0.1:'+s.address().port)));
const close=s=>new Promise(r=>{s.closeAllConnections?.();s.close(r)});
async function capture(page,filename){await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))));await page.screenshot({path:'.impeccable/review/'+filename+'.png'})}
async function until(check,label,ms=15000){const end=Date.now()+ms;while(Date.now()<end){if(await check())return;await new Promise(r=>setTimeout(r,100))}throw Error('Timed out: '+label)}
(async()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'drone-ui-')),world=createServer({catalogPath:path.join(dir,'catalog.sqlite3'),trainingOperatorToken:'test-private'}),worldUrl=await listen(world),server=createConsoleServer({controlUrl:worldUrl,worldUrl,auth:{username:'admin',passwordHash:await hashPassword('test-password'),operatorToken:'test-private',dataDir:path.join(dir,'auth')}}),base=await listen(server);let browser;
 try{
  browser=await chromium.launch({headless:true,args:['--enable-unsafe-swiftshader']});const context=await browser.newContext({viewport:{width:1440,height:1000},acceptDownloads:true});
  await context.request.post(base+'/auth/login',{headers:{origin:base},data:{username:'admin',password:'test-password'}});
  const page=await context.newPage(),errors=[];let created;page.on('pageerror',error=>errors.push(error.message));page.on('response',async response=>{if(response.request().method()==='POST'&&/\/training\/v1\/sessions$/.test(response.url())&&response.ok())created=await response.json()});
  await page.goto(base);await require('./fixtures/flight-ui').openLegacyFlight(page);const panel=page.getByRole('dialog',{name:'场景试飞'}),stage=panel.getByRole('region',{name:'训练视图'});
  await panel.locator('.dt-canvas[data-ready=true]').waitFor({timeout:20000});await until(()=>!!created,'training session');assert.equal(created.course.gates.length,13);assert.equal(await panel.getByRole('button',{name:'开始手动训练',exact:true}).isEnabled(),true);
  const canvas=panel.locator('.dt-canvas canvas');
  await canvas.evaluate(el=>{
   const gl=el.getContext('webgl2'),clear=gl.clear.bind(gl);
   window.trainingRedraws=0;gl.clear=(mask)=>{window.trainingRedraws++;clear(mask)};
  });
  const redraws=()=>page.evaluate(()=>window.trainingRedraws);
  await panel.getByRole('button',{name:'第一人称',exact:true}).click();
  await until(async()=>await redraws()>0,'view change redraws the stationary scene');
  const settled=await redraws();
  await page.waitForTimeout(400);
  assert.equal(await redraws(),settled,'idle session polls leave the last frame on screen');
  await panel.getByRole('button',{name:'跟随',exact:true}).click();
  const remote=async()=>{const res=await context.request.get(base+'/training/v1/sessions/'+created.sessionId,{headers:{authorization:'Bearer '+created.token}});assert(res.ok());return res.json()};
  await panel.getByRole('button',{name:'开始手动训练',exact:true}).click();await until(async()=>await stage.getAttribute('data-training-status')==='running','takeoff',7000);
  assert.match(await stage.locator('.dt-gate-guide').innerText(),/距环 .* m · 上升/);
  await panel.getByRole('button',{name:'启用键盘操控',exact:true}).click();await until(()=>panel.getByRole('button',{name:'停止键盘操控',exact:true}).count(),'keyboard armed');
  // A press and release between timer ticks must reach World in order, even
  // when the release occurs before the first HTTP response.
  const controlEdges=[];
  function observeControl(req){
   if(req.method()==='POST'&&req.url().endsWith('/commands')){
    const body=req.postDataJSON();if(body.type==='control')controlEdges.push(body.input.forward);
   }
  }
  page.on('request',observeControl);
  await panel.evaluate(el=>{
   for(const type of ['keydown','keydown','keyup'])el.dispatchEvent(new KeyboardEvent(type,{code:'KeyW',bubbles:true}));
  });
  await until(()=>controlEdges.length>=2,'short key press and release delivered');
  assert.deepEqual(controlEdges,[1,0],'key repeat is coalesced and the release follows the pending press');
  page.off('request',observeControl);
  const before=(await remote()).state.position;await page.keyboard.down('KeyW');await page.waitForTimeout(750);await page.keyboard.up('KeyW');await page.waitForTimeout(500);const moved=(await remote()).state;assert(moved.position[2]<before[2]-.4,'keyboard changes authoritative pose');
  await panel.getByRole('button',{name:'第一人称',exact:true}).click();const heightBefore=(await remote()).state.position[1];await page.keyboard.down('KeyR');await page.waitForTimeout(600);await page.keyboard.up('KeyR');
  const hover=page.waitForResponse(res=>res.url().endsWith('/commands')&&res.request().method()==='POST'&&res.request().postDataJSON().type==='hover',{timeout:3000});
  await page.keyboard.press('Space');
  assert.ok((await hover).ok(),'server acknowledges the keyboard hover command');
  assert((await remote()).state.position[1]>heightBefore+.2,'view button focus preserves flight keys');assert.equal((await remote()).state.speed,0,'space hovers without activating the focused view button');assert.equal(await panel.getByRole('button',{name:'第一人称',exact:true}).getAttribute('aria-pressed'),'true');fs.mkdirSync('.impeccable/review',{recursive:true});await capture(page,'drone-training-first');
  await panel.getByRole('button',{name:'暂停训练',exact:true}).click();const paused=(await remote()).state;await page.waitForTimeout(250);assert.equal((await remote()).state.elapsed,paused.elapsed);assert.equal(await panel.getByRole('button',{name:'启用键盘操控',exact:true}).isDisabled(),true);
  await panel.getByRole('button',{name:'重置',exact:true}).click();await until(async()=>await stage.getAttribute('data-training-status')==='ready','reset');await panel.getByRole('button',{name:'跟随',exact:true}).click();await panel.getByRole('button',{name:'观看基准飞行',exact:true}).click();
  await until(async()=>await stage.getAttribute('data-training-status')==='running','baseline takeoff',7000);await page.evaluate(()=>window.dispatchEvent(new Event('blur')));await page.waitForTimeout(300);assert.equal((await remote()).state.baseline,true,'blur does not cancel autonomous baseline');await until(async()=>Number(await stage.getAttribute('data-training-next'))>=1,'baseline first gate',20000);await capture(page,'drone-training-desktop');
  await panel.getByRole('button',{name:'场景总览',exact:true}).click();await capture(page,'drone-training-overview');
  await page.setViewportSize({width:390,height:844});assert(await panel.evaluate(el=>el.scrollWidth<=el.clientWidth+1));await capture(page,'drone-training-mobile');await panel.evaluate(el=>{el.scrollTop=el.scrollHeight});await capture(page,'drone-training-mobile-details');await panel.evaluate(el=>{el.scrollTop=0});await page.setViewportSize({width:1440,height:1000});
  await until(async()=>await stage.getAttribute('data-training-status')==='completed','baseline completion',20000);const result=(await remote()).state;assert.equal(result.collisions,0);assert.equal(result.next,3);
  const pending=page.waitForEvent('download');await panel.getByRole('button',{name:'导出记录',exact:true}).click();const saved=await pending,report=R.validateReport(JSON.parse(fs.readFileSync(await saved.path(),'utf8')));assert.equal(report.result.status,'completed');assert.equal(report.frames.at(-1).next,3);
  await panel.getByRole('button',{name:'回看本次训练',exact:true}).click();await panel.getByLabel('回放进度',{exact:true}).waitFor();await panel.getByRole('button',{name:'暂停回放',exact:true}).click();await panel.getByLabel('回放进度',{exact:true}).fill(String(report.frames.length-1));assert.equal(await panel.getByRole('button',{name:'启用键盘操控',exact:true}).count(),0,'replay has no inactive flight controls');await capture(page,'drone-training-replay');
  await panel.locator('input[type=file]').setInputFiles({name:'bad.json',mimeType:'application/json',buffer:Buffer.from('{"format":"bad"}')});await panel.getByRole('alert').filter({hasText:'无法打开训练记录'}).waitFor();
  await panel.locator('input[type=file]').setInputFiles({name:'training.json',mimeType:'application/json',buffer:Buffer.from(JSON.stringify(report))});await until(()=>panel.getByText('回放 · 本地记录',{exact:true}).count(),'portable report');
  const deleted={...created};await panel.getByRole('button',{name:'返回场景搭建',exact:true}).click();await until(async()=>await panel.count()===0,'close training');const records=page.getByRole('button',{name:'试飞记录',exact:true});
  await until(()=>records.evaluate(el=>el===document.activeElement),'return restores flight records focus');
  await records.click();await panel.waitFor();await page.keyboard.press('Escape');
  await until(async()=>await panel.count()===0,'Escape close');
  await until(()=>records.evaluate(el=>el===document.activeElement),'Escape restores flight records focus');
  await page.getByRole('button',{name:'工作台',exact:true}).click();
  await until(()=>page.getByRole('button',{name:'场景编辑器',exact:true}).evaluate(el=>el===document.activeElement),'return restores entry focus');
  assert.deepEqual(errors,[]);
  const missing=await context.request.get(base+'/training/v1/sessions/'+deleted.sessionId,{headers:{authorization:'Bearer '+deleted.token}});assert.equal(missing.status(),404);
  console.log('training browser: Console proxy, WebGL hall, manual controls, pause/reset, baseline completion, four views, responsive layout, export/import/seek and cleanup passed');
 }finally{if(browser)await browser.close();await close(server);await close(world);fs.rmSync(dir,{recursive:true,force:true})}
})().catch(error=>{console.error(error);process.exitCode=1});
