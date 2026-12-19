'use strict';

const {spawn} = require('node:child_process');
const {randomBytes} = require('node:crypto');
const {once} = require('node:events');
const {accessSync, constants, mkdtempSync, rmSync} = require('node:fs');
const {tmpdir} = require('node:os');
const path = require('node:path');
const {createInterface} = require('node:readline');
const {createSupervisor} = require('../../packages/world/server/world-supervisor');
const {createConsoleServer} = require('../../packages/console/server/console-server');
const {hashPassword} = require('../../packages/console/server/console-auth');

// An isolated loopback stack shared by local regression runs and integration tests.
// Never borrow an operator token, a live World or a database from the deployment.
async function startEvaluationServer({password,operator = randomBytes(32).toString('hex'),signal} = {}) {
  const binary = path.join(process.env.CARGO_TARGET_DIR || path.resolve(__dirname,'../../packages/control-server/target'),
    'debug/threebox-control-server');
  try { accessSync(binary,constants.X_OK); }
  catch { throw Error('control_build_required'); }
  signal?.throwIfAborted();
  const dir = mkdtempSync(path.join(tmpdir(),'box-leaderboard-'));
  const world = createSupervisor({maxWorkers:4,worldOptions:{
    catalogPath:path.join(dir,'catalog.sqlite3'),journalDir:path.join(dir,'journal'),replayJournal:true,
    trainingDataDir:path.join(dir,'training'),trainingOperatorToken:operator,
  }});
  let worldUrl, child, controlBase, consoleServer;
  async function launchControl() {
    // Keep the Console proxy working across a Control restart.
    const bind = controlBase ? new URL(controlBase).host : '127.0.0.1:0';
    child = spawn(binary,[],{env:{...process.env,WORLD_URL:worldUrl,CONTROL_BIND:bind,
      BOX_CONTROL_DATA_DIR:path.join(dir,'control'),BOX_RUNNER_DATA_DIR:path.join(dir,'control'),
      BOX_RUNNER_OPERATOR_TOKEN:operator,RUST_LOG:'info'},stdio:['ignore','pipe','pipe']});
    const lines = createInterface({input:child.stdout});
    let errors = '';
    child.stderr.on('data',chunk=>{ errors=(errors+chunk).slice(-2000); });
    controlBase = await new Promise((resolve,reject)=>{
      function finish(error,value) {
        clearTimeout(timer);
        signal?.removeEventListener('abort',aborted);
        if (error) reject(error);
        else resolve(value);
      }
      const aborted = ()=>finish(signal.reason);
      const timer = setTimeout(()=>finish(Error('Control startup timeout: '+errors)),15000);
      child.once('error',finish);
      child.once('exit',()=>finish(Error('Control exited: '+errors)));
      lines.on('line',line=>{
        const match = /address=(127\.0\.0\.1:\d+)/.exec(line);
        if (match) finish(null,'http://'+match[1]);
      });
      signal?.addEventListener('abort',aborted,{once:true});
      if (signal?.aborted) aborted();
    });
  }
  async function request(route,token=operator,body,expected=200) {
    const timeout = AbortSignal.timeout(35000);
    const response = await fetch(controlBase+route,{method:body===undefined?'GET':'POST',redirect:'error',
      headers:{authorization:'Bearer '+token,'content-type':'application/json'},
      body:body===undefined?undefined:JSON.stringify(body),signal:signal?AbortSignal.any([timeout,signal]):timeout});
    const value = await response.json();
    if (response.status!==expected) {
      throw Object.assign(Error(route+' expected '+expected+', received '+response.status+' '+(value.code||'')),
        {code:value.code,status:response.status});
    }
    return value;
  }
  async function stopControl() {
    if (!child?.pid || child.exitCode!==null || child.signalCode) return;
    const exited = once(child,'close');
    child.kill();
    const force = setTimeout(()=>child.kill('SIGKILL'),3500);
    try { await exited; } finally { clearTimeout(force); }
  }
  async function close() {
    if (consoleServer) {
      consoleServer.closeAllConnections();
      await new Promise(resolve=>consoleServer.close(resolve));
    }
    await stopControl();
    await new Promise(resolve=>world.close(resolve));
    rmSync(dir,{recursive:true,force:true});
  }
  try {
    world.listen(0,'127.0.0.1');
    await once(world,'listening');
    worldUrl = 'http://127.0.0.1:'+world.address().port;
    await launchControl();
    if (password) {
      consoleServer = createConsoleServer({worldUrl,controlUrl:controlBase,auth:{username:'admin',
        passwordHash:await hashPassword(password),operatorToken:operator,dataDir:path.join(dir,'console'),secure:false}});
      consoleServer.listen(0,'127.0.0.1');
      await once(consoleServer,'listening');
    }
  } catch (error) {
    await close();
    throw error;
  }
  return {operator,request,world,dir,get controlBase(){return controlBase},
    consoleBase:consoleServer ? 'http://127.0.0.1:'+consoleServer.address().port : undefined,
    async restartControl(){await stopControl();await launchControl();},close};
}
module.exports={startEvaluationServer};
