'use strict';
const assert=require('node:assert/strict');
const fs=require('node:fs');
const {randomUUID}=require('node:crypto');
const {chromium}=require(process.env.BOX_PLAYWRIGHT_MODULE||'playwright');
const {startEvaluationServer}=require('../../scripts/lib/evaluation-server');
const Replay=require('../../src/replay');

(async()=>{
 const server=await startEvaluationServer({password:randomUUID()});
 let browser;
 try{
  browser=await chromium.launch({headless:true,args:['--disable-webgl']});
  const page=await browser.newPage({viewport:{width:1440,height:900},acceptDownloads:true});
  page.setDefaultTimeout(60000);
  const errors=[];
  page.on('pageerror',e=>errors.push(e.message));
  await page.goto(server.consoleBase);
  await page.waitForFunction(()=>remoteId&&streamReady&&!busy);
  // The 15-device fleet rolls the history window and crosses 50 MiB by
  // revision 1050. The default garden has only a single rover.
  assert(await page.evaluate(()=>connectRemote({...draftRunConfig(),sceneId:'industrial-park-v2',dispatchMode:'external'})));
  await page.waitForFunction(()=>streamReady&&!busy&&revision===0);
  const {session,token}=await page.evaluate(()=>({session:remoteId,token:remoteToken}));
  const selectedTask=page.locator('.mc-task-strip button').last();
  let journal;
  async function advance(){
   // Advance independently while the viewing tab inspects an older revision.
   const response=await fetch(server.world.base+'/sessions/'+session+'/step',{
    method:'POST',headers:{authorization:'Bearer '+token,'content-type':'application/json'},
    body:JSON.stringify({count:25})
   });
   assert.equal(response.status,200);
   const target=(await response.json()).revision;
   await page.waitForFunction(rev=>revision===rev,target);
  }
  for(let i=1;i<=28;i++){
   await advance();
   if(i===1){
    const download=page.waitForEvent('download');
    const status=await page.evaluate(async()=>{
     await journalReplay(false);
     return $('journalstatus').textContent;
    });
    assert.match(status,/已下载 26 个快照/);
    journal=Replay.unwrapArchive(JSON.parse(fs.readFileSync(await (await download).path(),'utf8')));
    assert.deepEqual(journal.coverage.revisionRange,[0,25]);
    await page.evaluate(()=>{
     $('timeline').value='5';
     return $('timeline').oninput({target:$('timeline')});
    });
    await selectedTask.click();
    assert.equal(await selectedTask.getAttribute('aria-pressed'),'true');
   }
   if(i===17)await page.evaluate(()=>{
    // A bad camera base after the window has rolled should fetch missing
    // snapshots without discarding the pinned selection or export prefix.
    const original=SandboxDelta.streamFrame;
    SandboxDelta.streamFrame=(...args)=>{
     if(!args[2].cameraFramesUnchanged)return original(...args);
     SandboxDelta.streamFrame=original;
     window.rejectedDelta=true;
     throw Error('missing camera base');
    };
   });
  }
  assert(await page.evaluate(()=>window.rejectedDelta));
  const view=await page.evaluate(()=>({
   selected:frames[viewIndex].tick,latest:state.tick,
   label:$('observerstatus').textContent,info:SandboxReplayFiles.info(frames),
   retained:frames.length,oldest:frames[1].tick
  }));
  assert.equal(view.selected,5);
  assert.equal(await selectedTask.getAttribute('aria-pressed'),'true','a pinned snapshot should keep its selected task');
  assert.match(view.label,/当前显示版本 5$/);
  assert.equal(view.latest,700);
  assert.equal(view.info.count,701);
  assert(view.info.windowBytes<=16*1048576);
  assert.equal(view.retained,view.info.windowFrames+1);
  assert.equal(view.oldest,701-view.info.windowFrames);
  await page.getByRole('button',{name:'查看事件回放',exact:true}).click();
  const panel=page.getByRole('region',{name:'事件与快照回放'});
  await panel.getByText('回放工具与说明',{exact:true}).click();
  async function download(name){
   const pending=page.waitForEvent('download');
   await panel.getByRole('button',{name,exact:true}).click();
   const file=await (await pending).path();
   assert(fs.statSync(file).size<=Replay.MAX_BYTES);
   const loaded=Replay.unwrapArchive(JSON.parse(fs.readFileSync(file,'utf8')));
   return {file,...loaded};
  }
  const local=await download('仅导出最近 '+view.info.windowFrames+' 帧');
  assert.deepEqual(local.coverage,{start:'partial',end:'unfinished',revisionRange:[view.oldest,700]});
  const full=await download('导出回放');
  assert.deepEqual(full.coverage,{start:'complete',end:'unfinished',revisionRange:[0,700]});
  assert.equal(full.archive.frames.length,701);
  assert(full.archive.frames.every((frame,i)=>frame.tick===i));
  assert.deepEqual(journal.archive.frames,full.archive.frames.slice(0,26));
  assert.deepEqual(local.archive.frames,full.archive.frames.slice(view.oldest));
  await page.evaluate(()=>{
   $('timeline').value='1';
   return $('timeline').oninput({target:$('timeline')});
  });
  await page.waitForFunction(()=>viewIndex===1);
  await page.locator('.mc-task-strip button:last-child[aria-pressed="false"]').waitFor();
  await page.setInputFiles('#replayFile',full.file);
  await page.waitForFunction(()=>importedArchive&&frames.length===701);
  assert.deepEqual(await page.evaluate(()=>importedArchive.coverage),full.coverage);
  await page.getByRole('button',{name:'返回在线世界',exact:true}).click();
  await page.waitForFunction(()=>!importedArchive&&streamReady&&revision===700);
  assert.equal(await page.evaluate(()=>SandboxReplayFiles.info(frames).count),701);
  for(let i=0;i<14;i++)await advance();
  assert.equal(await page.evaluate(()=>revision),1050);
  await page.locator('summary[aria-label="运行选项"]').click();
  await page.getByRole('button',{name:'重开当前运行',exact:true}).click();
  const dialog=page.getByRole('dialog',{name:'重开当前运行'});
  await dialog.getByRole('button',{name:'导出回放',exact:true}).click();
  await dialog.getByText(/导出失败.*50 MiB/).waitFor();
  const pending=page.waitForEvent('download');
  await dialog.getByRole('button',{name:/仅导出最近/}).click();
  const saved=await (await pending).path();
  const partial=Replay.unwrapArchive(JSON.parse(fs.readFileSync(saved,'utf8')));
  assert.equal(partial.coverage.start,'partial');
  assert.deepEqual(partial.coverage.revisionRange,[1051-partial.archive.frames.length,1050]);
  await dialog.getByRole('button',{name:'取消',exact:true}).click();
  assert.equal(await page.evaluate(()=>remoteId),session);
  assert.equal(await page.evaluate(()=>revision),1050);
  assert.deepEqual(errors,[]);
  console.log('Live history: pinned revision, camera recovery, 701-frame reimport, 50 MiB rejection and opt-in partial export passed.');
 }finally{await browser?.close();await server.close()}
})().catch(error=>{console.error(error);process.exitCode=1});
