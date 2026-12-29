'use strict';
const assert=require('node:assert/strict');
const {chromium}=require('playwright');
const {createServer}=require('../packages/world/server/world-server');
const {createConsoleServer}=require('../packages/console/server/console-server');
const {sceneFixture}=require('./fixtures/scene-builder-glb');
const listen=server=>new Promise(resolve=>server.listen(0,'127.0.0.1',()=>resolve('http://127.0.0.1:'+server.address().port)));
const close=server=>new Promise(resolve=>{server.closeAllConnections();server.close(resolve)});

(async()=>{
 const world=createServer({catalogPath:':memory:'}),worldUrl=await listen(world);
 const server=createConsoleServer({worldUrl,controlUrl:worldUrl}),base=await listen(server);
 let browser;
 try{
  browser=await chromium.launch({args:['--enable-unsafe-swiftshader']});
  const page=await browser.newPage({viewport:{width:1280,height:800}});
  page.setDefaultTimeout(15000);
  const errors=[];
  page.on('pageerror',error=>errors.push(error.message));
  const button=name=>page.getByRole('button',{name,exact:true});
  const click=name=>button(name).click();
  const capture=async name=>{
   if(process.env.BOX_SCREENSHOTS){
    await page.waitForTimeout(600);
    await page.screenshot({path:process.env.BOX_SCREENSHOTS+'/'+name+'.jpg',quality:92});
   }
  };
  await page.goto(base);
  await page.getByText(/未找到世界服务接口/).first().waitFor();
  assert(await button('编辑场景草稿').isEnabled());
  assert(await button('打开已有回放').isEnabled());
  await page.route('**/control/world/health',async route=>route.fulfill({response:await page.request.get(worldUrl+'/health')}));
  await click('重试世界服务');
  await button('开始运行').waitFor();
  await require('./fixtures/task-scenes').openIndustrialPark(page);
  const picker=page.locator('.mc-view-toggle');
  const stage=page.locator('.mc-stage');
  const delivery=page.locator('[data-step="deliver"]');
  assert.equal(await page.locator('.mc-step').count(),5);
  const summary=page.getByRole('region',{name:'任务概览'});
  const progress=summary.locator('progress');
  assert.deepEqual(await progress.evaluate(p=>[p.value,p.max]),[0,5]);
  assert((await summary.boundingBox()).height<=80,'the initial task summary should fit in two rows');
  assert((await page.locator('.mc-task-strip').boundingBox()).height<=40,'task segments should fit in a single row');
  for(const menu of ['任务工具','记录视图']){
   await page.locator(`.mc-menu summary[aria-label="${menu}"]`).click();
   const items=await page.locator('.mc-menu[open] .mc-menu-items').boundingBox();
   assert(items.y>=0&&items.y+items.height<=page.viewportSize().height,`${menu} is clipped`);
   await page.keyboard.press('Escape');
  }
  assert(!await page.locator('.mc-device-list').isVisible());
  assert(!await page.locator('#timeline').isVisible());
  await delivery.click();
  assert.equal(await stage.locator('.mc-map-overlay').getAttribute('data-task'),'deliver');
  assert.equal(await picker.innerText(),'全局观察');
  assert(!await page.locator('.mc-device-detail').isVisible(),'an unassigned task must not show a random agent');
  await click('取消选择任务');
  const views=page.getByRole('group',{name:'切换观察视角'});
  for(const width of [1280,390]){
   await page.setViewportSize({width,height:800});
   await picker.click();
   await views.getByRole('button',{name:'无人机 2',exact:true}).click();
   await button('返回全局观察').waitFor();
   assert(!await page.locator('.mc-task-strip').isVisible(),'device scope hides global task data');
   assert.equal(await picker.innerText(),'无人机 2');
   await picker.click();
   await views.getByRole('button',{name:'运输车 1',exact:true}).click();
   await page.waitForFunction(()=>document.querySelector('#view').value==='vehicle-1');
   await picker.click();
   await views.getByRole('button',{name:'全局观察',exact:true}).click();
   await button('异常 0').waitFor();
   assert.equal(await picker.innerText(),'全局观察');
  }
  await page.setViewportSize({width:1280,height:800});
  await click('异常 0');
  await page.getByText('没有匹配的设备',{exact:true}).waitFor();
  await click('全部 15');
  await click('搜索设备');
  await page.getByRole('searchbox',{name:'筛选设备'}).fill('无人机 2');
  await page.locator('.mc-device-row').click();
  await button('取消固定').waitFor();
  await click('相机');
  assert(!await page.locator('.mc-inline-device-actions').isVisible());
  await click('控制');
  assert(await page.locator('.mc-inline-device-actions').isVisible());
  assert(!await page.locator('.mc-camera-section').isVisible());
  await click('概览');
  await click('取消固定');
  await click('开始运行');
  await page.waitForFunction(()=>document.querySelectorAll('#mc-marks button').length>=2);
  await click('暂停');
  const mark=page.locator('#mc-marks button').first();
  assert.match(await mark.getAttribute('title'),/T\+\d{4}/);
  const associated=Number(await mark.getAttribute('data-count'));
  await mark.click();
  await page.waitForFunction(()=>Number(document.querySelector('#timeline').value)<Number(document.querySelector('#timeline').max));
  await capture('event-final');
  assert(associated>1);
  assert.equal(await page.locator('.mc-replay-events li').count(),associated);
  // Test layers against the same retained device, independent of server speed.
  await click('查看执行轨迹');
  await page.waitForFunction(()=>document.querySelector('.mc-map-overlay').dataset.agent==='drone-3');
  await click('显示视图工具');
  const layer=page.locator('.mc-map-overlay');
  const sensing=page.getByLabel('感知范围',{exact:true}).first();
  await sensing.check();
  assert.equal(await layer.getAttribute('data-sensing'),'true');
  await page.waitForFunction(()=>{
   const overlay=document.querySelector('.mc-map-overlay');
   return getComputedStyle(overlay).backgroundColor==='rgba(0, 0, 0, 0)'&&
    overlay.getContext('2d').getImageData(0,0,overlay.width,overlay.height).data.some(x=>x>0);
  });
  await capture('layers-final');
  for(const name of ['设备标记','路线与轨迹','作业区域','感知范围']){
   await page.locator('.mc-layers').getByLabel(name,{exact:true}).uncheck();
  }
  await page.waitForFunction(()=>{
   const c=document.querySelector('.mc-map-overlay');
   return !c.getContext('2d').getImageData(0,0,c.width,c.height).data.some(x=>x>0);
  });
  for(const name of ['设备标记','路线与轨迹','作业区域']){
   await page.locator('.mc-layers').getByLabel(name,{exact:true}).check();
  }
  await click('隐藏视图工具');
  await capture('workbench-final');
  assert.equal(await page.locator('#clock').textContent(),await page.locator('.mc-tick').textContent());
  await click('返回最新');
  await page.setViewportSize({width:390,height:844});
  const timeline=stage.locator('#timeline');
  const liveTrack=await timeline.boundingBox();
  assert((await stage.locator('.timeline').boundingBox()).height<=52,'live controls should fit in one row');
  await timeline.press('Home');
  await button('返回最新').waitFor();
  assert.deepEqual(await timeline.boundingBox(),liveTrack,'the track should not move when the live shortcut appears');
  await click('返回最新');
  await page.setViewportSize({width:1280,height:800});
  await click('开始运行');
  const results=page.getByRole('region',{name:'任务复盘'});
  await results.waitFor({timeout:45000});
  assert.equal(await results.getByRole('button').count(),5);
  assert.deepEqual(await progress.evaluate(p=>[p.value,p.max]),[5,5]);
  assert(!await page.locator('.mc-device-detail').isVisible());
  await capture('result');
  await delivery.click();
  const insight=page.getByRole('region',{name:'选中任务'});
  await insight.waitFor();
  assert.match(await insight.innerText(),/运输车 4/);
  assert.match(await insight.locator('[aria-current=step]').innerText(),/已装载备件/);
  assert.equal(await stage.locator('#clock').textContent(),'T+0039');
  assert.equal(await layer.getAttribute('data-agent'),'vehicle-4');
  assert.equal(await picker.innerText(),'全局观察');
  await capture('delivery');
  await click('显示视图工具');
  await click('切换俯视图');
  await click('隐藏视图工具');
  const plan=page.getByRole('group',{name:'俯视图设备'});
  await plan.getByRole('button',{name:'检查运输车 4',pressed:true}).waitFor();
  assert.equal(await plan.locator('[data-task=deliver]').count(),1);
  assert(await plan.locator('svg').isVisible());
  await plan.getByRole('button',{name:'检查无人机 5'}).click();
  await page.getByRole('region',{name:'无人机 5 详情'}).waitFor();
  assert.equal(await page.locator('#view').inputValue(),'global');
  await click('显示视图工具');
  await click('切换 3D');
  await click('隐藏视图工具');
  await delivery.click();
  await insight.getByRole('button',{name:/备件已送至维修点/}).click();
  await page.waitForFunction(()=>document.querySelector('#clock').textContent==='T+0082');
  await click('上一个快照');
  await page.waitForFunction(()=>document.querySelector('#clock').textContent==='T+0081');
  await delivery.click();
  const liveSpeed=await page.locator('#speed').inputValue();
  await page.getByLabel('回放速度',{exact:true}).selectOption('0.5');
  await click('播放回放');
  await page.waitForFunction(()=>Number(document.querySelector('#timeline').value)>39);
  await click('暂停回放');
  await page.getByLabel('回放速度',{exact:true}).selectOption('5');
  assert.equal(await page.locator('#speed').inputValue(),liveSpeed,'playback and simulation speeds are independent');
  await delivery.click();
  for(const [width,height] of [[320,640],[375,812],[390,844],[667,375],[600,800],[800,650],[1280,800]]){
   await page.setViewportSize({width,height});
   await page.waitForFunction(()=>{
    const bar=document.querySelector('.mc-task-strip');
    const bounds=document.querySelector('#mc-marks').getBoundingClientRect();
    const slider=document.querySelector('#timeline').getBoundingClientRect();
    const marks=[...document.querySelectorAll('#mc-marks button')].map(el=>el.getBoundingClientRect());
    return document.documentElement.scrollWidth<=innerWidth&&bar.scrollWidth<=bar.clientWidth+1&&marks.length>0&&
     slider.height>=20&&bounds.bottom<=slider.top+1&&
     marks.every((b,i)=>b.width>=24&&b.height>=24&&b.left>=(i?marks[i-1].right:bounds.left)-1&&b.right<=bounds.right+1);
   });
   const controls=await page.locator('.mc-transport button,.mc-transport select,.mc-latest').evaluateAll(elements=>
    elements.map(el=>{const {left,right,top,bottom,height}=el.getBoundingClientRect();return {left,right,top,bottom,height}}));
   assert.equal(controls.length,5);
   for(const [index,box] of controls.entries()){
    assert(box.height>=(width<=760?44:32),`playback target at ${width}×${height} is only ${box.height}px high`);
    assert(box.left>=(index?controls[index-1].right:0)&&box.right<=width&&box.top>=0&&box.bottom<=height,
     `playback control ${index} is clipped or overlaps at ${width}×${height}`);
   }
   if(width===390)await capture('delivery-phone');
  }
  await click('查看结果');
  await results.waitFor();
  await results.getByRole('button',{name:/从西侧仓库运输备件/}).click();
  await insight.locator('.mc-task-link').click();
  await page.locator('[data-task-card="deliver"][aria-pressed=true]').waitFor();
  await click('查看执行设备');
  assert.equal(await picker.innerText(),'全局观察');
  assert.equal(await page.locator('.mc-pin-device').getAttribute('aria-pressed'),'true');
  await click('场景编辑器');
  const editor=page.getByRole('region',{name:'场景搭建'});
  const startPanel=editor.getByRole('region',{name:'场景起点'});
  await startPanel.waitFor();
  await capture('empty-scene');
  await click('从模板创建');
  await button('园区运输').waitFor();
  await button('无人机训练').waitFor();
  await click('返回创建选项');
  const chooser=page.waitForEvent('filechooser');
  await click('导入已有场景');
  await (await chooser).setFiles({name:'workshop.glb',mimeType:'model/gltf-binary',buffer:Buffer.from(sceneFixture().bytes)});
  const preview=editor.getByRole('region',{name:'整场景导入预览'});
  await preview.getByRole('button',{name:'取消导入'}).click();
  await startPanel.waitFor();
  assert.equal(await editor.locator('.se-tree-row').count(),0,'cancel leaves the empty draft untouched');
  await click('自由搭建');
  assert(!await startPanel.isVisible());
  await editor.getByRole('button',{name:'长方体',exact:true}).click();
  await editor.getByRole('button',{name:'长方体 1',exact:true}).waitFor();
  assert.equal(await editor.locator('.se-tree-row').count(),1);
  await editor.getByRole('tab',{name:'本地',exact:true}).click();
  await click('新建空白场景');
  await click('从模板创建');
  await click('巡检任务');
  await button('巡检车').waitFor();
  assert(!await startPanel.isVisible());
  const search=editor.getByRole('searchbox',{name:'搜索场景对象'});
  await search.fill('仓储');
  assert.equal(await editor.locator('.se-tree-row').count(),1);
  await search.fill('');
  await editor.getByLabel('筛选对象类型').selectOption('agent');
  assert.equal(await editor.locator('.se-tree-row').count(),1);
  await editor.getByLabel('筛选对象类型').selectOption('');
  await click('巡检车');
  await click('聚焦选中对象');await click('视角复位');
  await click('收起属性栏');
  assert(!await editor.locator('.se-properties').isVisible());
  await click('展开属性栏');
  const divider=editor.getByRole('separator',{name:'调整资源栏'});
  const initial=await divider.boundingBox();
  await divider.press('ArrowRight');
  assert((await divider.boundingBox()).x>initial.x);
  const right=editor.getByRole('separator',{name:'调整属性栏'});
  const start=await right.boundingBox();
  await page.mouse.move(start.x+4,start.y+80);
  await page.mouse.down();
  await page.mouse.move(start.x-25,start.y+80,{steps:5});
  await page.mouse.up();
  assert((await right.boundingBox()).x<start.x);
  await click('导出选项');await button('完整工程（.3dbox）').waitFor();await page.keyboard.press('Escape');
  await capture('editor-final');
  await editor.getByRole('tab',{name:'训练'}).click();
  await page.setViewportSize({width:390,height:844});
  assert(!await editor.locator('.se-library').isVisible());
  await capture('init-phone');
  await click('初始化训练路线');
  await editor.locator('canvas[data-route-gates="1"]').waitFor();
  await capture('route-phone');
  for(const width of [320,390,768,1024,1280]){
   await page.setViewportSize({width,height:800});
   assert(await editor.evaluate(el=>el.scrollWidth<=el.clientWidth+1),'editor overflow '+width);
  }
  await click('复制路线');
  await click('添加训练方框');
  await editor.locator('.se-comparison input').check();
  await click('路线总览');
  await capture('training-final');
  await editor.getByLabel('高度与地面投影').uncheck();
  await editor.locator('.se-comparison input').uncheck();
  await editor.getByRole('tab',{name:'对象',exact:true}).click();
  await click('对象组');
  await click('巡检车');
  const parent=editor.getByLabel('父级对象',{exact:true});
  await parent.selectOption({label:'对象组 1'});
  await click('折叠或展开对象组 1');
  assert.equal(await button('巡检车').count(),0);
  await click('折叠或展开对象组 1');
  assert.equal(await button('巡检车').count(),1);
  assert.deepEqual(errors,[]);
  console.log('Console workspace filters, layers, 2D/3D task review, playback, responsive controls and scene creation passed');
 }finally{await browser?.close();await close(server);await close(world)}
})().catch(error=>{console.error(error);process.exitCode=1});
