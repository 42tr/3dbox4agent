'use strict';
const assert=require('node:assert/strict');
const {chromium}=require('playwright');
const {createServer}=require('../packages/world/server/world-server');
const {createConsoleServer}=require('../packages/console/server/console-server');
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
  const picker=page.locator('.mc-view-toggle');
  const views=page.getByRole('group',{name:'切换观察视角'});
  for(const width of [1280,390]){
   await page.setViewportSize({width,height:800});
   await picker.click();
   await views.getByRole('button',{name:'无人机 2',exact:true}).click();
   await button('返回全局观察').waitFor();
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
  const mark=page.locator('#mc-marks button').first();
  assert.match(await mark.getAttribute('title'),/T\+\d{4}/);
  await mark.click();
  await page.waitForFunction(()=>Number(document.querySelector('#timeline').value)<Number(document.querySelector('#timeline').max));
  await capture('event-final');
  await click('场景编辑器');
  const editor=page.getByRole('region',{name:'场景搭建'});
  await require('./fixtures/scene-editor').openInspectionScene(editor);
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
  console.log('Console workspace filters, layers, event seek, dock controls, mobile initialization and route comparison passed');
 }finally{await browser?.close();await close(server);await close(world)}
})().catch(error=>{console.error(error);process.exitCode=1});
