'use strict';
// Uses isolated browser contexts; never saves to the connected server.
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict'),{chromium}=require('playwright');
const dir=path.resolve(process.argv[2]||'.3dbox/asset-packs/blender-complete-scenes'),base=process.argv[3]||'http://127.0.0.1:18787';
async function savedDocument(page){return page.evaluate(()=>new Promise((resolve,reject)=>{
 const open=indexedDB.open('3dbox-scene-builder',2);open.onerror=()=>reject(open.error);open.onsuccess=()=>{
  const db=open.result,request=db.transaction('documents','readonly').objectStore('documents').getAll();
  request.onerror=()=>{db.close();reject(request.error)};request.onsuccess=()=>{db.close();resolve(request.result.sort((a,b)=>b.updatedAt.localeCompare(a.updatedAt))[0]?.document)};
 };
}))}
async function until(check,label){const end=Date.now()+30000;while(Date.now()<end){if(await check())return;await new Promise(r=>setTimeout(r,75))}throw Error('Timed out: '+label)}
(async()=>{
 const report=JSON.parse(fs.readFileSync(path.join(dir,'validation.json'))),results=[];
 let browser;
 try{
  browser=await chromium.launch({headless:true,args:['--enable-unsafe-swiftshader']});
  for(const spec of report.scenes){
   const context=await browser.newContext({viewport:{width:1600,height:1000},acceptDownloads:true});
   try{
    const page=await context.newPage(),errors=[];page.on('pageerror',e=>errors.push(e.message));
    await page.goto(base);await page.getByRole('button',{name:'场景编辑器',exact:true}).click();
    const editor=page.getByRole('region',{name:'场景搭建'});
    await editor.getByRole('tab',{name:'本地',exact:true}).click();
    await editor.getByRole('button',{name:'新建空白场景',exact:true}).click();
    await editor.locator('input[data-import=scene]').setInputFiles(path.join(dir,spec.id+'.glb'));
    const preview=editor.getByRole('region',{name:'整场景导入预览'});await preview.waitFor();
    await until(()=>editor.locator('canvas[data-scene-assets=ready]').count(),'GLB node models');
    assert.equal(await preview.locator('[data-node-key]').count(),spec.importedNodes);
    assert.equal(await preview.getByRole('alert').count(),0);
    await preview.getByRole('button',{name:'应用到草稿',exact:true}).click();
    await until(async()=>(await savedDocument(page))?.entities?.length===spec.importedNodes,'imported node persistence');
    const raw=await savedDocument(page),expected=JSON.parse(fs.readFileSync(path.join(dir,spec.id+'.scene.json')));
    for(const e of expected.entities){
     const actual=raw.entities.find(n=>n.importSource?.key===e.importSource.key);
     assert(actual,e.name);assert.equal(actual.kind,e.kind);
     assert(actual.position.every((n,i)=>Math.abs(n-e.position[i])<1e-5),e.name+' position');
     assert.equal(!!actual.parentId,!!e.parentId,e.name+' parent');
    }
    await page.screenshot({path:path.join(dir,'console-'+spec.id+'-glb.png')});
    await editor.locator('input[data-import=asset]').setInputFiles(path.join(dir,spec.id+'.3dbox'));
    await until(()=>editor.getByLabel('场景名称',{exact:true}).inputValue().then(value=>value===spec.name),'complete project');
    await until(()=>editor.locator('canvas[data-scene-assets=ready]').count(),'bundle models');
    assert.equal(await editor.getByRole('button',{name:'试运行',exact:true}).isEnabled(),true);
    const chooser=page.waitForEvent('filechooser');await editor.getByRole('button',{name:'更新来源',exact:true}).click();
    await(await chooser).setFiles(path.join(dir,spec.id+'.glb'));await preview.waitFor();
    await until(()=>preview.getByText('无变化',{exact:true}).count().then(n=>n===spec.importedNodes),'unchanged Blender source identity');
    await preview.getByRole('button',{name:'应用到草稿',exact:true}).click();
    await editor.getByRole('button',{name:'试运行',exact:true}).click();
    await editor.locator('.se-trial').getByText('5/5 项任务完成',{exact:true}).waitFor({timeout:45000});
    await page.screenshot({path:path.join(dir,'console-'+spec.id+'-trial.png')});
    await editor.getByRole('button',{name:'返回编辑',exact:true}).click();
    const event=page.waitForEvent('download');await editor.getByRole('button',{name:'导出工程包',exact:true}).click();
    const download=await event,{importBundle}=require('../packages/scene-core/src/bundle');
    const exported=await importBundle(fs.readFileSync(await download.path()));
    assert.equal(exported.document.entities.length,spec.importedNodes);assert.equal(exported.document.tasks.length,5);
    await page.reload();await page.getByRole('button',{name:'场景编辑器',exact:true}).click();
    await until(()=>page.getByLabel('场景名称',{exact:true}).inputValue().then(value=>value===spec.name),'draft recovery');
    assert.deepEqual(errors,[]);
    results.push({id:spec.id,result:'PASS',rawGLBNodes:spec.importedNodes,semanticPositions:true,sourceUpdate:true,bundleImport:true,completedTasks:5,bundleExport:true,reload:true,pageErrors:errors});
    console.log(spec.id+': GLB hierarchy, semantics, source update, bundle, five tasks, export and reload passed');
   }finally{await context.close()}
  }
  fs.writeFileSync(path.join(dir,'browser-validation.json'),JSON.stringify({result:'PASS',base,scenes:results},null,2)+'\n');
 }finally{if(browser)await browser.close()}
})().catch(error=>{console.error(error);process.exitCode=1});
