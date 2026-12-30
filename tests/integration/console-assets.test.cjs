'use strict';
const assert = require('node:assert/strict');
const {randomUUID} = require('node:crypto');
const {chromium} = require(process.env.BOX_PLAYWRIGHT_MODULE || 'playwright');
const {startEvaluationServer} = require('../../scripts/lib/evaluation-server');

async function checkFiles(base, assetPaths) {
  const index = await fetch(base);
  assert.equal(index.status, 200);
  assert.equal(index.headers.get('cache-control'), 'no-cache');
  const etag = index.headers.get('etag');
  assert(etag);
  const html = await index.text();
  assert(assetPaths.every(url=>html.includes(url.slice(1))));
  const cached = await fetch(base, {headers:{'if-none-match':etag}});
  assert.equal(cached.status, 304);
  assert.equal((await cached.arrayBuffer()).byteLength, 0);
  for (const url of assetPaths) {
    const result = await fetch(base+url,{method:'HEAD'});
    assert.equal(result.status, 200, url);
    assert.match(result.headers.get('cache-control'), /immutable/);
    assert.equal(result.headers.get('content-type'), url.endsWith('.glb')?'model/gltf-binary':'image/png');
    assert(Number(result.headers.get('content-length'))>0);
  }
  for (const file of ['index.html','no.png','INVALID1.json','nested/AAAA1111.png','%2Findex.html']) {
    const response = await fetch(base+'/lunar/'+file);
    assert.equal(response.status,404,file);
    assert.equal(response.headers.get('cache-control'),'no-store');
  }
}

(async()=>{
  const server = await startEvaluationServer({password:randomUUID()});
  let browser;
  try {
    browser = await chromium.launch({headless:true,args:['--enable-unsafe-swiftshader']});
    const page = await browser.newPage({viewport:{width:800,height:650}});
    page.setDefaultTimeout(90000);
    const errors=[], requests=[];
    page.on('pageerror',e=>errors.push(e.message));
    page.on('request',r=>{
      const path=new URL(r.url()).pathname;
      if(path.startsWith('/lunar/'))requests.push(path);
    });
    await page.goto(server.consoleBase);
    await page.waitForFunction(()=>remoteId&&streamReady&&!busy&&state.sceneId==='garden-maze-v1');
    assert(await page.evaluate(()=>!!park),'WebGL must be available');
    assert.equal(requests.length,0);
    const size=await page.evaluate(()=>performance.getEntriesByType('navigation')[0].encodedBodySize);
    assert(size>0&&size<3*1024*1024,'the gzip page should exclude the lunar models and texture');
    // The full-size default must be playable on first load, without a local
    // project. Rendering at display speed must not drop replay revisions.
    assert.deepEqual(await page.evaluate(()=>[is3d, running, state.tick, state.worldSize, state.tasks.length]),[true,false,0,256,6]);
    const button=name=>page.getByRole('button',{name,exact:true});
    await button('运行设置').click();
    const settings=page.getByRole('dialog',{name:'场景与世界设置'});
    assert.equal(await settings.locator('select[name=executionMode]').inputValue(),'primitive');
    assert(await settings.locator('select[name=executionMode]').isDisabled());
    await settings.getByLabel('运行速度',{exact:true}).selectOption('5');
    await button('关闭实验工具').click();
    await button('开始运行').click();
    await page.waitForFunction(()=>state.tick>=6);
    await button('暂停').click();
    await page.waitForFunction(()=>!running&&!busy);
    assert(await page.evaluate(()=>state.agents[0].status==='assigned'&&
      frames.length===state.tick+1&&frames.every((frame,i)=>frame.tick===i)&&
      frames.every(f=>!f.agents[0].route.length&&f.agents[0].distance===0)));
    await page.getByLabel('任务概览',{exact:true}).getByText('等待指令',{exact:true}).waitFor();
    assert.equal(await page.getByLabel('移动目标 X').count(),0);
    assert.equal(await button('填入设备作业地点').count(),0);
    await button('北行 12 米').click();
    await page.waitForFunction(()=>!busy&&state.actions.at(-1)?.status==='completed');
    assert.deepEqual(await page.evaluate(()=>[state.agents[0].x,state.agents[0].y,state.agents[0].distance]),[128,236,12]);
    await button('南行 12 米').waitFor();
    assert.equal(requests.length,0);
    async function change(id) {
      assert(await page.evaluate(id=>connectRemote({...draftRunConfig(),sceneId:id}),id));
      await page.waitForFunction(id=>remoteId&&streamReady&&!busy&&state.sceneId===id,id);
    }
    // Break only the texture. A retry must preserve the loaded models.
    await page.route('**/lunar/*.png',route=>route.abort(),{times:1});
    await change('lunar-outpost-v1');
    const retry=page.getByRole('button',{name:'重新加载月面资源'});
    await retry.waitFor();
    assert.equal(await page.evaluate(()=>park.lunarStatus),'failed');
    const assets=[...new Set(requests)];
    assert.equal(assets.filter(url=>url.endsWith('.glb')).length,13);
    assert.equal(assets.filter(url=>url.endsWith('.png')).length,1);
    assert.equal(requests.length,assets.length);
    await retry.click();
    await page.waitForFunction(()=>park.lunarStatus==='ready');
    assert.equal(requests.length,assets.length+1);
    assert(requests.at(-1).endsWith('.png'));
    await change('industrial-park-v2');
    assert.equal(await page.evaluate(()=>park.lunarStatus),undefined);
    await change('lunar-base-v1');
    assert.equal(await page.evaluate(()=>park.lunarStatus),'ready');
    assert.equal(requests.length,assets.length+1);
    assert.deepEqual(errors,[]);
    await checkFiles(server.consoleBase,assets);
    await checkFiles(server.world.base,assets);
    assert.equal((await fetch(server.consoleBase+'/auth/session')).headers.get('cache-control'),'no-store');
    console.log(JSON.stringify({gzipBytes:size,lunarFiles:assets.length,retried:requests.length-assets.length}));
  } finally {
    await browser?.close();
    await server.close();
  }
})().catch(e=>{console.error(e);process.exitCode=1});
