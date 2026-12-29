'use strict';
const assert=require('node:assert/strict');
const fs=require('node:fs');
const {chromium}=require('playwright');
const {createServer}=require('../packages/world/server/world-server');
const {createConsoleServer}=require('../packages/console/server/console-server');
const {importBundle}=require('../packages/scene-core/src/bundle');
const {inspectGLB}=require('../packages/scene-core/src/glb');
const listen=s=>new Promise(r=>s.listen(0,'127.0.0.1',()=>r('http://127.0.0.1:'+s.address().port)));
const close=s=>new Promise(r=>{s.closeAllConnections();s.close(r)});
const button=(root,name)=>root.getByRole('button',{name,exact:true});
const click=(root,name)=>button(root,name).click();
const field=(root,name)=>root.getByLabel(name,{exact:true});

async function exerciseGuide(page,editor,worldUrl,launches){
 const overview=editor.getByRole('dialog',{name:'搭建教程',exact:true});
 const lesson=editor.getByRole('region',{name:'通用场景搭建教程',exact:true});
 const open=()=>click(editor,'搭建教程');
 const pick=async name=>{await click(lesson,'能力总览');await click(overview,name)};
 const count=()=>editor.locator('.se-tree-row').count();
 const groups={
  创建与导入:['基础形状','照片建模','导入 Blender GLB','对象模板'],
  编辑与布局:['位置与外观','网格与吸附','组合与连续放置','预览与导出'],
  仿真与评测:['仿真对象','任务编排','试运行与回放','Agent 试题'],
 };
 await open();
 assert.match(await overview.innerText(),/12 项搭建能力/);
 for(const [name,titles] of Object.entries(groups)){
  const section=overview.getByRole('group',{name,exact:true});
  assert.equal(await section.getByRole('button').count(),titles.length);
  for(const title of titles){
   const option=button(section,title);
   assert(await option.isVisible(),title);
   assert((await option.innerText()).replace(title,'').trim(),'missing explanation for '+title);
  }
 }
 // No tab switching or scrolling to discover the tools on these screens.
 for(const [width,height] of [[320,568],[320,640],[390,844],[680,412],[764,600],[1280,720]]){
  await page.setViewportSize({width,height});
  assert(await overview.evaluate(el=>el.scrollWidth<=el.clientWidth+1&&el.scrollHeight<=el.clientHeight+1),width+'×'+height);
 }
 await page.keyboard.press('Escape');
 await overview.waitFor({state:'hidden'});
 await page.waitForFunction(()=>document.activeElement?.textContent==='搭建教程');
 await click(editor,'收起资源栏');
 await open();
 await click(overview,'对象模板');
 await editor.getByRole('region',{name:'对象模板库'}).waitFor();
 assert.equal(await editor.getByRole('tab',{name:'模板'}).getAttribute('aria-selected'),'true');
 await pick('照片建模');
 await click(page.getByRole('dialog',{name:'照片建模'}),'返回场景编辑器');
 await pick('导入 Blender GLB');
 const selectFile=async label=>{
  const [chooser]=await Promise.all([page.waitForEvent('filechooser'),click(lesson,label)]);
  return chooser;
 };
 const model=await selectFile('导入单个模型');
 assert.equal(await model.element().getAttribute('data-import'),'asset');
 await model.setFiles([]);
 const scene=await selectFile('导入整场景 GLB');
 assert.equal(await scene.element().getAttribute('data-import'),'scene');
 await scene.setFiles({name:'parts.glb',mimeType:'model/gltf-binary',buffer:Buffer.from(require('./fixtures/scene-builder-glb').sceneFixture({}).bytes)});
 await click(editor.getByRole('region',{name:'整场景导入预览'}),'取消导入');
 await pick('任务编排');
 await click(page.getByRole('dialog',{name:'任务编排'}),'返回场景');
 await pick('Agent 试题');
 await click(page.getByRole('dialog',{name:'Agent 试题'}),'返回场景');
 await pick('试运行与回放');
 await button(lesson,'添加移动设备').waitFor();
 assert.equal(await count(),0);
 assert(await button(editor,'撤销').isDisabled(),'browsing topics must not change the draft');
 assert.deepEqual(launches,[]);

 await page.setViewportSize({width:390,height:844});
 await pick('仿真对象');
 const summary=editor.locator('.se-simulation-tools summary');
 await button(editor,'移动设备').waitFor();
 assert(await summary.evaluate(el=>{
  const b=el.getBoundingClientRect();
  return el.contains(document.elementFromPoint(b.left+20,b.top+b.height/2));
 }),'the simulation section must be clear of the sticky tabs');
 await pick('基础形状');
 await click(editor,'球体');
 await page.setViewportSize({width:1280,height:720});
 await click(editor,'收起属性栏');
 await pick('位置与外观');
 await field(editor,'自定义颜色').waitFor();
 await click(editor,'砖红');
 await click(lesson,'能力总览');
 await page.keyboard.press('Delete');
 await page.keyboard.press('Control+z');
 await page.keyboard.press('Escape');
 await button(lesson,'能力总览').waitFor();
 assert.equal(await count(),1,'keyboard shortcuts cannot reach objects behind the guide');
 assert.equal(await button(editor,'砖红').getAttribute('aria-pressed'),'true');
 assert(await button(editor,'重做').isDisabled());
 await pick('组合与连续放置');
 await button(lesson,'再添加一个长方体').waitFor();
 await page.waitForFunction(()=>document.activeElement?.classList.contains('se-object-name'));
 await click(lesson,'开始连续放置');
 await button(editor,'退出放置').waitFor();
 await click(lesson,'结束连续放置');
 assert.equal(await button(editor,'退出放置').count(),0);
 await click(lesson,'开始连续放置');
 await pick('网格与吸附');
 assert.equal(await button(editor,'退出放置').count(),0,'changing tools must exit continuous placement');
 await click(lesson,'调整吸附间距');
 await page.waitForFunction(()=>document.activeElement?.closest('label')?.firstChild?.textContent==='平移吸附间距');
 await click(editor,'长方体');
 await pick('组合与连续放置');
 await click(lesson,'开启多选');
 await click(editor,'球体 1');
 await click(lesson,'组合选中对象');
 await button(editor,'解散对象组').waitFor();
 await pick('预览与导出');
 await click(lesson,'进入静态预览');
 await click(editor,'退出预览');
 const [download]=await Promise.all([page.waitForEvent('download'),click(lesson,'导出 .3dbox')]);
 const {document:doc}=await importBundle(fs.readFileSync(await download.path()));
 assert.equal(doc.entities.length,3);
 assert.equal(doc.tasks.length,0);
 assert.deepEqual(launches,[]);

 // This fixture connects Console directly to World, without a control gateway.
 await page.route('**/control/world/health',async route=>route.fulfill({response:await page.request.get(worldUrl+'/health')}));
 await page.setViewportSize({width:390,height:844});
 await pick('试运行与回放');
 await click(lesson,'添加移动设备');
 assert(await button(lesson,'添加巡检作业').evaluate(el=>el.getBoundingClientRect().bottom<=innerHeight));
 await click(lesson,'添加巡检作业');
 assert(await button(lesson,'开始试运行').evaluate(el=>el.getBoundingClientRect().bottom<=innerHeight));
 assert.deepEqual(launches,[],'a complete setup should still wait for the user');
 await click(lesson,'开始试运行');
 await click(editor,'返回编辑');
 assert.equal(launches.length,1);
 assert(launches[0].endsWith('/control/sessions'));
 await click(lesson,'退出教程');
 await button(editor,'搭建教程').waitFor();
}

(async()=>{
 const world=createServer({catalogPath:':memory:'}),worldUrl=await listen(world);
 const server=createConsoleServer({worldUrl,controlUrl:worldUrl}),base=await listen(server);
 let browser;
 const errors=[],launches=[];
 async function openEditor(page){
  page.setDefaultTimeout(12000);
  page.on('pageerror',e=>errors.push(e.message));
  await page.goto(base);
  await click(page,'场景编辑器');
  const editor=page.getByRole('region',{name:'场景搭建',exact:true});
  await editor.getByText('已保存到此浏览器',{exact:true}).waitFor();
  page.on('request',req=>{
   if(req.method()==='POST'&&/\/(?:training\/v1|control)\/sessions$/.test(new URL(req.url()).pathname))launches.push(req.url());
  });
  return editor;
 }
 try{
  browser=await chromium.launch({headless:true,args:['--enable-unsafe-swiftshader']});
  const page=await browser.newPage({viewport:{width:1440,height:960},acceptDownloads:true});
  const editor=await openEditor(page);
  const lesson=editor.getByRole('region',{name:'通用场景搭建教程'});
  const canvas=editor.locator('canvas[aria-label="场景三维编辑画布"]');
  const step=async text=>lesson.locator('[aria-current=step]').filter({hasText:text}).waitFor();
  const count=()=>editor.locator('.se-tree-row').count();
  const readDraft=async()=>{
   const download=page.waitForEvent('download');
   await click(editor,'导出草稿配置');
   return JSON.parse(fs.readFileSync(await (await download).path(),'utf8'));
  };
  const noFlight=async()=>{
   assert.equal(await canvas.getAttribute('data-scene-training'),'off');
   assert.equal(await button(editor,'试飞').count(),0);
   assert.equal(await editor.locator('.se-suggest').count(),0);
   assert.equal(await page.getByRole('dialog',{name:'场景试飞'}).count(),0);
   assert.deepEqual(launches,[]);
  };
  assert.equal(await count(),0,'first visit starts with a blank scene');
  const simulation=editor.locator('.se-simulation-tools');
  assert(!await simulation.evaluate(el=>el.open));
  await simulation.locator('summary').click();
  assert(await button(editor,'移动设备').isVisible());
  await simulation.locator('summary').click();
  const grid=field(editor,'显示地面网格');
  assert(await grid.isChecked());
  await grid.uncheck();
  await editor.getByRole('combobox',{name:'平移吸附间距',exact:true}).selectOption('0.5');
  assert.equal(await editor.locator('.se-validation .error').count(),0);
  assert.ok(await button(editor,'试运行').isDisabled());
  await field(editor,'场景名称').fill('我的庭院');
  await click(editor,'搭建教程');
  await click(lesson,'开始搭建');
  await step('放置对象');
  await click(editor,'圆柱体');
  await step('调整外形');
  await click(lesson,'能力总览');
  await click(lesson,'对象模板');
  await click(lesson,'能力总览');
  await click(lesson,'继续入门练习');
  await step('调整外形');
  assert.equal(await count(),1);
  await field(editor,'高').fill('9');
  await step('复用对象');
  await click(editor,'撤销');
  await step('调整外形');
  await click(editor,'重做');
  await click(lesson,'复制一份');
  await step('自由搭建');
  assert.equal(await count(),2);
  await click(editor,'撤销');
  await step('复用对象');
  await click(editor,'重做');
  await step('自由搭建');
  await click(editor,'砖红');
  await editor.locator('canvas[data-scene-visible-models="2"]').waitFor();
  await click(editor,'俯视');
  await click(editor,'连续放置');
  const bounds=await canvas.boundingBox();
  for(const x of [.35,.65])await canvas.click({position:{x:bounds.width*x,y:bounds.height*.55}});
  await page.keyboard.press('Escape');
  assert.equal(await count(),4);
  await noFlight();
  await click(editor,'预览场景');
  await editor.locator('canvas[data-scene-preview=on]').waitFor();
  assert(!await editor.locator('.se-properties').isVisible());
  await page.keyboard.press('Delete');
  await page.keyboard.press('Escape');
  await step('自由搭建');
  await click(lesson,'完成教程');
  await click(editor,'墙体');
  await editor.locator('canvas[data-scene-visible-models="5"]').waitFor();
  await noFlight();
  assert.equal(await field(editor,'场景名称').inputValue(),'我的庭院');
  assert.equal(await count(),5,'the same project remains editable after finishing');
  assert(await button(editor,'应用场景到工作台').isDisabled());
  const event=page.waitForEvent('download');
  await click(editor,'导出工程包');
  const download=await event;
  assert(download.suggestedFilename().endsWith('.3dbox'));
  const bytes=fs.readFileSync(await download.path());
  const {document:doc,assets}=await importBundle(bytes);
  assert.equal(doc.droneTraining,undefined);
  assert.equal(doc.trainingRoutes,undefined);
  assert.equal(doc.tasks.length,0);
  assert(doc.entities.every(e=>e.kind==='decoration'));
  assert.equal(new Set(doc.entities.map(e=>e.position.join(','))).size,5);
  assert.equal(Object.keys(assets).length,3,'colored copies share only the intended models');
  for(const data of Object.values(assets))assert(inspectGLB(data).meshes>0);
  assert.notEqual(doc.entities[0].assetId,doc.entities[1].assetId);
  assert.equal(doc.entities[1].assetId,doc.entities[3].assetId);

  // Previously placed models do not silently advance the current lesson.
  await click(editor,'搭建教程');
  await click(lesson,'开始搭建');
  await step('放置对象');
  assert.equal(await count(),5);
  await click(lesson,'退出教程');
  assert.equal((await readDraft()).id,doc.id);

  // Choosing a blank canvas while the autosave debounce is pending must
  // preserve the source. Cancelling the guide must keep the new scene too.
  await click(editor,'搭建教程');
  await page.evaluate(()=>{
   const put=IDBObjectStore.prototype.put;
   IDBObjectStore.prototype.put=function(...args){
    if(this.name!=='documents')return put.apply(this,args);
    IDBObjectStore.prototype.put=put;
    throw new DOMException('Injected failure','QuotaExceededError');
   };
  });
  await click(lesson,'从空白开始');
  await editor.getByText(/已保留原工程/).waitFor();
  assert.equal(await count(),5);
  assert.equal(await field(editor,'场景名称').inputValue(),'我的庭院');
  await field(editor,'场景名称').fill('庭院原稿');
  await click(lesson,'从空白开始');
  await step('放置对象');
  assert.equal(await count(),0);
  await page.setViewportSize({width:390,height:844});
  await click(lesson,'添加长方体');
  await click(lesson,'放大 1.2 倍');
  await click(lesson,'复制一份');
  await step('自由搭建');
  assert(await editor.evaluate(el=>el.scrollWidth<=el.clientWidth+1));
  await click(editor,'撤销');
  await click(lesson,'退出教程');
  await click(editor,'重做');
  await click(editor,'预览场景');
  assert((await canvas.boundingBox()).height>800,'preview fills a portrait phone');
  await click(editor,'退出预览');
  await click(editor,'展开对象与资源');
  assert.equal(await count(),2);
  await page.setViewportSize({width:1280,height:900});
  await click(editor,'长方体 1');
  await click(editor,'多选');
  await click(editor,'长方体 1 副本');
  const original=(await readDraft()).entities;
  await click(editor,'组合所选');
  await button(editor,'解散对象组').waitFor();
  assert.equal(await count(),3);
  await click(editor,'折叠全部对象组');
  assert.equal(await count(),1);
  await field(editor,'搜索场景对象').fill('长方体');
  assert.equal(await count(),2);
  await field(editor,'搜索场景对象').clear();
  await click(editor,'展开全部对象组');
  assert.equal(await count(),3);
  await click(editor,'连续放置');
  await canvas.click({position:{x:190,y:300}});
  await click(editor,'退出放置');
  assert.equal(await count(),6,'stamping an assembly copies its subtree');
  const grouped=(await readDraft()).entities;
  for(const group of grouped.filter(e=>e.kind==='group')){
   const parts=grouped.filter(e=>e.parentId===group.id);
   assert.equal(parts.length,2);
   for(const [i,part] of parts.entries()){
    assert.equal(part.assetId,original[i].assetId);
    assert.deepEqual(part.size,original[i].size);
    assert.equal(part.position[1],original[i].position[1]);
   }
   const delta=pair=>pair[1].position.map((value,i)=>Math.round(1000*(value-pair[0].position[i])));
   assert.deepEqual(delta(parts),delta(original),'copy retains the relative layout');
  }
  await click(editor,'解散对象组');
  assert.equal(await count(),5);
  const ungrouped=(await readDraft()).entities;
  for(const part of original)assert.deepEqual(ungrouped.find(e=>e.id===part.id),part);
  await click(editor,'撤销');
  assert.equal(await count(),6);
  await click(editor,'重做');
  assert.equal(await count(),5);
  await editor.getByRole('tab',{name:'本地',exact:true}).click();
  await editor.locator('.se-document').filter({hasText:'庭院原稿'}).click();
  await editor.locator('canvas[data-scene-visible-models="5"]').waitFor();
  await noFlight();

  // Re-importing an earlier export must not overwrite later work in that project.
  await field(editor,'场景名称').fill('庭院改稿');
  await editor.locator('input[data-import=asset]').setInputFiles({name:'庭院.3dbox',mimeType:'application/zip',buffer:bytes});
  await editor.getByText(/作为副本打开/).waitFor();
  const copy=await readDraft();
  assert.notEqual(copy.id,doc.id);
  assert.equal(copy.name,doc.name);
  await editor.getByText('已保存到此浏览器',{exact:true}).waitFor();
  await editor.getByRole('tab',{name:'本地',exact:true}).click();
  await editor.locator('.se-document').filter({hasText:'庭院改稿'}).click();
  assert.equal((await readDraft()).id,doc.id);
  await click(editor,'俯视');
  const view=await canvas.boundingBox();
  await button(editor,'球体').dragTo(canvas,{targetPosition:{x:view.width*.68,y:view.height*.36}});
  await editor.locator('canvas[data-scene-visible-models="6"]').waitFor();
  const dragged=await readDraft();
  const sphere=dragged.entities.find(e=>dragged.assets[e.assetId]?.shape==='sphere');
  assert(sphere.position[0]>50&&sphere.position[2]<50,'palette drag uses the ground under the pointer');
  assert(sphere.position.every(n=>Number.isInteger(n*2)),'drag uses the half meter snap');
  await noFlight();

  // A second, offline browser can resume without the original IndexedDB.
  const other=await browser.newPage({viewport:{width:1280,height:820}});
  const imported=await openEditor(other);
  await other.context().setOffline(true);
  await imported.locator('input[data-import=asset]').setInputFiles({name:'庭院.3dbox',mimeType:'application/zip',buffer:bytes});
  await imported.locator('canvas[data-scene-visible-models="5"]').waitFor();
  await click(imported,'圆柱体 1');
  assert.equal(await field(imported,'高').inputValue(),'9');
  await field(imported,'自定义颜色').fill('#2367a1');
  await imported.getByRole('button',{name:'撤销',exact:true,disabled:false}).waitFor();
  await click(imported,'撤销');
  assert.equal(await field(imported,'自定义颜色').inputValue(),'#efac73');
  await click(imported,'紫色');
  await imported.getByRole('button',{name:'紫色',pressed:true}).waitFor();
  await click(imported,'预览场景');
  await click(imported,'退出预览');
  await click(imported,'添加首台设备');
  assert(await button(imported,'移动设备').isVisible(),'adding a device exposes the other simulation tools');
  await click(imported,'添加首项任务');
  assert(await button(imported,'试运行').isEnabled());
  assert.deepEqual(launches,[]);
  // The largest template must be fully editable even without a World service
  // or a network request for its textures and repeated models.
  await imported.getByRole('tab',{name:'本地',exact:true}).click();
  await click(imported,'新建空白场景');
  await click(imported,'从模板创建');
  await click(imported,'花园迷宫');
  const garden=imported.locator('canvas[data-scene-preview=on][data-scene-assets=ready]');
  await garden.waitFor({timeout:30000});
  const visible=Number(await garden.getAttribute('data-scene-visible-models'));
  await click(imported,'退出预览');
  assert(await button(imported,'试运行').isEnabled());
  await click(imported,'俯视');
  const gardenDownload=other.waitForEvent('download');
  await click(imported,'导出工程包');
  const {document:maze}=await importBundle(fs.readFileSync(await (await gardenDownload).path()));
  assert.equal(maze.world.worldSize,256);
  assert.equal(maze.entities.filter(e=>e.kind==='obstacle').length,64);
  assert.equal(visible,maze.entities.filter(e=>e.assetId).length);
  assert.equal(maze.tasks.length,6);
  assert.deepEqual(launches,[]);
  await other.close();
  const practice=await browser.newPage({viewport:{width:1280,height:720},acceptDownloads:true});
  await exerciseGuide(practice,await openEditor(practice),worldUrl,launches);
  await practice.close();
  assert.deepEqual(errors,[]);
  console.log('Tutorial overview: all 12 topics, tool navigation, mobile layouts and explicit launch passed');
  console.log('Free building: blank project, live tutorial, manual edits, undo/redo, grouping, repeated placement, static preview, mobile, draft preservation, offline model round trip and optional simulation passed');
 }finally{await browser?.close();await close(server);await close(world)}
})().catch(e=>{console.error(e);process.exitCode=1});
