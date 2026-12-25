'use strict';
const assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {chromium}=require('playwright');
const {createServer,createConsoleServer}=require('./service-fixtures');
const {hashPassword}=require('../packages/console/server/console-auth');
const {importTrainingBundle}=require('../packages/scene-core/src/training-bundle');
const {routes}=require('../packages/scene-core/src/training-routes');
const {source}=require('../packages/world/src/drone-training/hall.json');
const model=fs.readFileSync(require.resolve('../packages/console/assets/drone-training/hall.glb'));
const listen=s=>new Promise(r=>s.listen(0,'127.0.0.1',()=>r('http://127.0.0.1:'+s.address().port)));
const close=s=>new Promise(r=>{s.closeAllConnections?.();s.close(r)});
const button=(root,name)=>root.getByRole('button',{name,exact:true});
const click=(root,name)=>button(root,name).click();

async function exercise(context,base){
 const page=await context.newPage();
 page.setDefaultTimeout(20000);
 const errors=[],sessions=[];
 page.on('pageerror',err=>errors.push(err.message));
 page.on('request',req=>{
  if(req.method()==='POST'&&req.url().endsWith('/training/v1/sessions'))sessions.push(req);
 });
 const editor=page.getByRole('region',{name:'场景搭建',exact:true});
 const guide=editor.getByRole('dialog',{name:'搭建教程'});
 const lesson=editor.getByRole('region',{name:'无人机训练场搭建教程'});
 const flight=page.getByRole('dialog',{name:'场景试飞'});
 const name=editor.getByLabel('场景名称',{exact:true});
 const saved=()=>editor.getByText('已保存到此浏览器',{exact:true}).waitFor();
 const models=n=>editor.locator('canvas[data-scene-assets=ready][data-scene-visible-models="'+n+'"]').waitFor();
 const gates=n=>editor.locator('canvas[data-route-gates="'+n+'"]').waitFor();
 const download=async(root,label,extension)=>{
  const [file]=await Promise.all([page.waitForEvent('download'),click(root,label)]);
  assert(file.suggestedFilename().endsWith(extension));
  return fs.readFileSync(await file.path());
 };
 const open=async()=>{
  await page.goto(base);
  await click(page,'场景编辑器');
  await saved();
 };
 await open();
 await name.fill('保留的原工程');
 await context.setOffline(true);
 await click(editor,'搭建教程');
 const file=await download(guide,'下载训练场模型','.glb');
 assert(file.equals(model));
 await click(guide,'搭建训练场');
 await click(guide,'俯视布局');
 assert.equal(await button(guide,'俯视布局').getAttribute('aria-pressed'),'true');
 await click(guide,'室内视角');
 await page.keyboard.press('Escape');
 await button(guide,'搭建训练场').waitFor();
 await page.setViewportSize({width:390,height:844});
 await click(guide,'搭建训练场');
 await button(guide,'室内视角').waitFor();
 assert(await guide.evaluate(el=>el.scrollWidth<=el.clientWidth+1&&el.scrollHeight<=el.clientHeight+1));
 assert((await download(guide,'下载场馆模型','.glb')).equals(file));
 const upload=async buffer=>{
  const [chooser]=await Promise.all([page.waitForEvent('filechooser'),click(guide,'选择本地 GLB')]);
  await chooser.setFiles({name:'本地场馆.glb',mimeType:'model/gltf-binary',buffer});
 };
 await upload(file.subarray(0,100));
 await guide.getByRole('alert').filter({hasText:'场馆不匹配'}).waitFor();
 assert.equal(await name.inputValue(),'保留的原工程');
 await upload(file);
 await lesson.waitFor();
 assert.equal(await name.inputValue(),'室内无人机训练场');
 await click(lesson,'铺设场地');
 await models(14);
 await click(lesson,'安装屋架与灯光');
 await models(57);
 assert(await editor.evaluate(el=>el.scrollWidth<=el.clientWidth+1));
 await page.setViewportSize({width:1440,height:900});
 await click(editor,'撤销');
 await models(14);
 await button(lesson,'安装屋架与灯光').waitFor();
 await click(editor,'重做');
 await models(57);
 await click(lesson,'退出教程');
 await saved();
 await context.setOffline(false);

 // Reload from IndexedDB, then continue using the embedded copy offline.
 await open();
 await models(57);
 await context.setOffline(true);
 await click(editor,'搭建教程');
 await click(guide,'搭建训练场');
 await click(guide,'继续搭建');
 assert((await download(lesson,'下载模型','.glb')).equals(file));
 await click(lesson,'悬挂 5 个圆环');
 await models(62);
 await click(lesson,'布置 8 个方框');
 await models(70);
 await click(lesson,'创建三环路线');
 await gates(3);
 await click(lesson,'创建全场路线');
 await gates(13);
 await click(lesson,'保存为任务场景');
 const taskScene=editor.getByRole('dialog',{name:'保存为任务场景'});
 await taskScene.getByText(/无人机训练.*4 条路线/).waitFor();
 await click(taskScene,'保存任务场景');
 await click(editor.getByRole('dialog',{name:'已保存任务场景'}),'继续搭建');
 assert.equal(sessions.length,0);
 assert.equal(await flight.count(),0);
 const buffer=await download(lesson,'下载训练工程','.3dtraining');
 const {draft,assets}=await importTrainingBundle(buffer);
 assert(Buffer.from(assets[source.assetSha256]).equals(model));
 assert.equal(draft.scene.entities.length,74);
 const courses=[['十三器材全程',13],['八方框往返',8],['室内五环进阶',5],['室内三环入门',3]];
 assert.deepEqual(routes(draft.scene).map(t=>[t.routeName,t.gates.length]),courses);
 await context.setOffline(false);
 await click(editor,'验证航线');
 await editor.getByText(/基准验证通过/).waitFor();
 const session=page.waitForResponse(r=>r.request().method()==='POST'&&r.url().endsWith('/training/v1/sessions'));
 await click(lesson,'试飞当前路线');
 const launched=await (await session).json();
 assert(launched.baseline.available);
 assert.equal(launched.course.gates.length,13);
 assert(launched.course.gates.every(g=>g.suspensionHeight===14.7));
 await button(flight,'观看基准飞行').waitFor();
 await click(flight,'返回场景搭建');
 for(const [label,count] of courses.slice(1)){
  await lesson.getByRole('combobox',{name:'切换教程路线'}).selectOption({label});
  await gates(count);
 }
 await click(lesson,'完成教程');
 await lesson.waitFor({state:'hidden'});
 assert.equal(sessions.length,1);
 await editor.getByRole('tab',{name:'对象',exact:true}).click();
 assert.equal(await editor.getByText(/障碍设施需要贴地/).count(),0);
 await editor.getByRole('tab',{name:'本地',exact:true}).click();
 await editor.getByText('保留的原工程',{exact:true}).waitFor();

 // Reopen the actual downloaded project as a copy, then start a fresh kit.
 await editor.locator('input[data-import=asset]').setInputFiles({name:'训练场.3dtraining',mimeType:'application/zip',buffer});
 await gates(13);
 await click(editor,'1. 悬吊圆环 01');
 await editor.getByText('吊点高度 · 14.7 m',{exact:true}).click();
 const mount=editor.getByLabel('吊点高度 / m',{exact:true});
 assert.equal(await mount.inputValue(),'14.7');
 await mount.fill('5');
 await editor.getByText(/吊点须高于边框/).first().waitFor();
 await click(editor,'撤销');
 assert.equal(await mount.inputValue(),'14.7');
 await editor.getByRole('checkbox',{name:'安装吊杆和顶托'}).uncheck();
 await mount.waitFor({state:'hidden'});
 await click(editor,'撤销');
 assert.equal(await mount.inputValue(),'14.7');
 await editor.getByRole('tab',{name:'对象',exact:true}).click();
 await click(editor,'搭建教程');
 await click(guide,'搭建训练场');
 await click(guide,'新建训练场');
 await button(lesson,'铺设场地').waitFor();
 await click(lesson,'铺设场地');
 await models(14);
 assert.deepEqual(errors,[]);
 console.log('Drone hall guide passed: local GLB, offline stages, restore, export, flight and re-import');
}

(async()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'drone-hall-ui-'));
 const token='test-private';
 const world=createServer({catalogPath:path.join(dir,'catalog.sqlite3'),trainingDataDir:path.join(dir,'training'),trainingOperatorToken:token});
 const worldUrl=await listen(world);
 const auth={username:'admin',passwordHash:await hashPassword('test-password'),operatorToken:token,dataDir:path.join(dir,'auth')};
 const server=createConsoleServer({worldUrl,controlUrl:worldUrl,auth});
 const base=await listen(server);
 let browser;
 try{
  browser=await chromium.launch({headless:true,args:['--enable-unsafe-swiftshader']});
  const context=await browser.newContext({viewport:{width:1440,height:900},acceptDownloads:true});
  const response=await context.request.post(base+'/auth/login',{headers:{origin:base},data:{username:'admin',password:'test-password'}});
  assert.equal(response.status(),200);
  await exercise(context,base);
 }finally{
  await browser?.close();
  await close(server);await close(world);
  fs.rmSync(dir,{recursive:true,force:true});
 }
})().catch(error=>{console.error(error);process.exitCode=1});
