'use strict';
const assert = require('node:assert/strict');
const path = require('node:path');
const {randomUUID} = require('node:crypto');
const {DatabaseSync} = require('node:sqlite');
const {chromium} = require(process.env.BOX_PLAYWRIGHT_MODULE || 'playwright');
const {startEvaluationServer} = require('../../scripts/lib/evaluation-server');

(async()=>{
  const password=randomUUID();
  const server=await startEvaluationServer({password});
  const base=server.consoleBase, owner=await server.request('/runs/v1/integrations',server.operator,{label:'分页测试'});
  let browser, db;
  try {
    db=new DatabaseSync(path.join(server.dir,'control','control.sqlite3'));
    db.exec('PRAGMA busy_timeout=5000');
    const insert=db.prepare('INSERT INTO task_runs(id,owner,request,signature,body) VALUES(?,?,?,?,?)');
    const ids=[];
    function add(index,traits={}){
      const id=randomUUID(), request=randomUUID();
      const run={run_id:id,request_id:request,owner_id:owner.integration.id,owner_label:'分页测试',
        objective:{instruction:'任务 '+index},status:'cancelled',phase:'finished',tick:index,
        world_revision:index,control_epoch:1,archive_status:'unavailable',event_cursor:0,
        recording_context:{extra:'x'.repeat(8192)},...traits};
      insert.run(id,owner.integration.id,request,'test',JSON.stringify(run));
      ids.push(id);
    }
    db.exec('BEGIN');
    for(let i=1;i<=54;i++)add(i);
    db.exec('COMMIT');
    const first=await server.request('/runs/v1/runs?view=summary',owner.token);
    assert.equal(first.runs.length,50);
    assert.equal(first.next_before,ids[4]);
    assert(Buffer.byteLength(JSON.stringify(first))<20000);
    add(55); // Insertions cannot shift rows below the cursor.
    const next=await server.request('/runs/v1/runs?view=summary&before='+first.next_before,owner.token);
    assert.equal(next.next_before,null);
    assert.deepEqual([...first.runs,...next.runs].map(r=>r.run_id),ids.slice(0,54).reverse());
    add(56,{owner_id:'mismatched-body'});
    add(57,{assessment:{}});
    const scoped=await server.request('/runs/v1/runs?view=summary&limit=2',owner.token);
    assert.deepEqual(scoped.runs.map(r=>r.tick),[57,55]);
    assert(!Object.hasOwn(scoped.runs[0],'owner_label'));
    await server.request('/runs/v1/runs?view=summary&before='+ids[55],owner.token,undefined,400);
    db.close();
    db=null;
    browser=await chromium.launch({headless:true,args:['--disable-webgl']});
    const context=await browser.newContext({viewport:{width:1320,height:960}});
    const login=await context.request.post(base+'/auth/login',{headers:{origin:base},data:{username:'admin',password}});
    assert(login.ok());
    const page=await context.newPage(),requests=[],errors=[];
    page.on('pageerror',e=>errors.push(e.message));
    page.on('request',r=>{
      const u=new URL(r.url());
      if(u.pathname.startsWith('/console-api/runs/v1/runs'))requests.push(u);
    });
    await page.goto(base);
    await page.locator('summary[aria-label="实验"]').click();
    await page.getByRole('button',{name:'Agent 任务',exact:true}).click();
    const panel=page.getByRole('region',{name:'Agent 任务',exact:true});
    const rows=panel.getByRole('button',{name:'选择运行',exact:true});
    await rows.first().waitFor();
    assert.equal(await rows.count(),50);
    const nav=panel.getByRole('navigation',{name:'任务运行分页'});
    await nav.getByRole('button',{name:'下一页'}).click();
    await panel.getByText('任务 1',{exact:true}).waitFor();
    assert.equal(await rows.count(),7);
    await rows.last().click();
    await panel.locator('.mc-agent-detail').getByText(/执行记录已同步/).waitFor();
    await nav.getByRole('button',{name:'上一页'}).click();
    await panel.getByText('任务 57',{exact:true}).waitFor();
    assert(await panel.locator('.mc-agent-detail').isVisible());
    await page.getByRole('button',{name:'关闭实验工具'}).click();
    const count=requests.length;
    await page.waitForTimeout(3300); // Longer than the list and detail refresh intervals.
    assert.equal(requests.length,count,'hidden terminal run should be idle');
    assert(requests.every(url=>!url.pathname.endsWith('/runs')||url.searchParams.get('view')==='summary'));
    assert.deepEqual(errors,[]);
    console.log('Run list cursors, owner checks, page selection and terminal idle state passed.');
  }finally{
    db?.close();
    await browser?.close();
    await server.close();
  }
})().catch(e=>{console.error(e);process.exitCode=1});
