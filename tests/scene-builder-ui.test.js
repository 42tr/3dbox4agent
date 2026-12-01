'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {chromium}=require('playwright');
const {createConsoleServer}=require('../packages/console/server/console-server'),{hashPassword}=require('../packages/console/server/console-auth'),{createSceneServer}=require('../packages/scene-service/src/server');
const {importBundle}=require('../packages/scene-core/src/bundle');
const listen=s=>new Promise(r=>s.listen(0,'127.0.0.1',()=>r('http://127.0.0.1:'+s.address().port)));
const close=s=>new Promise(r=>{s.closeAllConnections();s.close(r)});
async function capture(page,file){await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))));await page.screenshot({path:file})}
async function until(check,label,timeout=15000){const end=Date.now()+timeout;while(Date.now()<end){if(await check())return;await new Promise(r=>setTimeout(r,50))}throw Error('Timed out: '+label)}
(async()=>{
 const directory=fs.mkdtempSync(path.join(os.tmpdir(),'scene-ui-')),scene=createSceneServer({dataDir:path.join(directory,'scene'),token:'test-scene-token'}),sceneUrl=await listen(scene),server=createConsoleServer({sceneUrl,sceneToken:'test-scene-token',htmlPath:path.resolve('packages/console/dist/index.html'),auth:{username:'admin',passwordHash:await hashPassword('correct-password'),operatorToken:'test-private',dataDir:path.join(directory,'auth')}}),base=await listen(server),browser=await chromium.launch({headless:true,args:['--enable-unsafe-swiftshader']});
 try{
  const context=await browser.newContext({viewport:{width:1440,height:960},acceptDownloads:true});const login=await context.request.post(base+'/auth/login',{headers:{origin:base},data:{username:'admin',password:'correct-password'}});assert.equal(login.status(),200);
  const page=await context.newPage(),errors=[];page.on('pageerror',e=>errors.push(e.message));await page.goto(base);await page.getByRole('button',{name:'场景搭建',exact:true}).click();const editor=page.getByRole('region',{name:'场景搭建'});await editor.waitFor();await until(()=>editor.getByText('已保存到此浏览器',{exact:true}).count(),'local autosave');
  assert.equal(await editor.getByRole('button',{name:'试运行',exact:true}).isEnabled(),true);
  await editor.getByRole('button',{name:'障碍设施',exact:true}).click();await editor.getByLabel('东向 X',{exact:true}).fill('65');
  await editor.locator('input[data-import=asset]').setInputFiles(path.resolve('packages/console/assets/mission-control/codex-outpost/scout-rover.glb'));await until(async()=>await editor.getByText(/已导入 scout-rover.glb/).count()>0,'GLB import');
  await editor.getByRole('button',{name:'存到服务器',exact:true}).click();await until(()=>editor.getByText('工程已保存到服务器',{exact:true}).count(),'server save');
  const downloadPromise=page.waitForEvent('download');await editor.getByRole('button',{name:'导出工程包',exact:true}).click();const download=await downloadPromise;const portable=await importBundle(new Uint8Array(fs.readFileSync(await download.path())));assert.equal(Object.keys(portable.assets).length,1);assert.equal(portable.document.entities.filter(e=>e.kind==='obstacle')[0].position[0],65);
  await editor.getByRole('button',{name:'试运行',exact:true}).click();await until(async()=>/T\+[1-9]/.test(await editor.locator('.se-trial').innerText()),'simulation advances');await editor.getByRole('button',{name:'暂停',exact:true}).click();await editor.getByRole('button',{name:'返回编辑',exact:true}).click();assert.equal(await editor.getByRole('button',{name:'试运行',exact:true}).isEnabled(),true);
  await editor.getByRole('button',{name:'保存服务器可运行版本',exact:true}).click();await until(()=>editor.getByText(/已保存可运行版本 /).count(),'immutable server release');
  await until(()=>editor.getByText('已保存到此浏览器',{exact:true}).count(),'saved capture');
  fs.mkdirSync('.impeccable/review',{recursive:true});await capture(page,'.impeccable/review/desktop.png');
  await editor.getByRole('button',{name:'重开本地工作台',exact:true}).click();await until(async()=>await page.locator('.scene-editor').count()===0,'apply to workbench');await until(()=>page.locator('#map3d[data-scene-assets=ready]').count(),'authored GLB renders in workbench');
  await page.reload();await page.getByRole('button',{name:'场景搭建',exact:true}).click();await until(()=>page.getByRole('region',{name:'场景搭建'}).getByRole('button',{name:'scout-rover',exact:true}).count(),'draft and asset restore');
  await page.setViewportSize({width:390,height:844});await capture(page,'.impeccable/review/mobile.png');assert.ok(await page.locator('.scene-editor').evaluate(el=>el.scrollWidth<=el.clientWidth+1),'no editor horizontal overflow on mobile');
  await page.evaluate(()=>{window.__sceneOriginalPut=IDBObjectStore.prototype.put;IDBObjectStore.prototype.put=function(){throw new DOMException('Injected quota failure','QuotaExceededError')}});
  await page.getByLabel('场景名称',{exact:true}).fill('未保存的重要改动');
  await until(()=>page.locator('.se-save-state[data-error=true]').count(),'injected IndexedDB failure');
  await page.getByRole('region',{name:'场景搭建'}).getByRole('button',{name:'工作台',exact:true}).click();
  assert.equal(await page.locator('.scene-editor').count(),1,'failed save keeps the live editor open');
  assert.equal(await page.getByLabel('场景名称',{exact:true}).inputValue(),'未保存的重要改动');
  assert.ok(await page.locator('.se-save-state[data-error=true]').isVisible(),'save failure is visible on narrow screens');
  await capture(page,'.impeccable/review/save-failure-mobile.png');
  await page.setViewportSize({width:1440,height:960});await capture(page,'.impeccable/review/save-failure-desktop.png');
  const first=page.getByRole('region',{name:'场景搭建'}).getByRole('button',{name:'工作台',exact:true});await first.focus();await page.keyboard.press('Shift+Tab');
  assert.ok(await page.evaluate(()=>!!document.activeElement.closest('.scene-editor')),'reverse Tab stays in the editor');await page.keyboard.press('Tab');assert.equal(await first.evaluate(el=>el===document.activeElement),true,'forward Tab wraps to the first editor control');
  assert.ok(await page.locator('.mc-workbench').evaluate(el=>el.inert&&el.getAttribute('aria-hidden')==='true'),'covered workbench is inert and inaccessible');
  await page.evaluate(()=>{IDBObjectStore.prototype.put=window.__sceneOriginalPut});await first.click();
  await until(()=>page.getByRole('button',{name:'场景搭建',exact:true}).evaluate(el=>el===document.activeElement),'focus restored to opener');
  assert.deepEqual(errors,[]);console.log('Scene builder browser flow: GLB import, placement, local recovery, authenticated server save, bundle export, isolated trial and responsive layout passed');await context.close();
 }finally{await browser.close();await close(server);await close(scene);fs.rmSync(directory,{recursive:true,force:true})}
})().catch(e=>{console.error(e);process.exitCode=1});
