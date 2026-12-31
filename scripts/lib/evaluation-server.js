'use strict';

// Start the actual Rust services for offline comparisons. Keep the ports and
// stores isolated from a user's deployment and support restarting just Control.
const {spawn,execFileSync} = require('node:child_process');
const {randomBytes} = require('node:crypto');
const {once} = require('node:events');
const {mkdtempSync,rmSync} = require('node:fs');
const {tmpdir} = require('node:os');
const path = require('node:path');
const {backendPath,root} = require('./backend');

async function startEvaluationServer({password,operator=randomBytes(32).toString('hex'),signal,includeScene=false,worldRelay,releaseOnly=false,deploymentGate=false}={}) {
  let binary;
  try { binary = backendPath({releaseOnly}); }
  catch { throw Error('control_build_required'); }
  signal?.throwIfAborted();
  const dir = mkdtempSync(path.join(tmpdir(),'box-leaderboard-'));
  const baseEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) =>
    !/^(BOX_|CONSOLE_|CONTROL_|SCENE_|WORLD_|GRPC_)/.test(k)));
  Object.assign(baseEnv,{BOX_DATA_DIR:dir, BOX_RUNNER_OPERATOR_TOKEN:operator, NO_COLOR:'1',RUST_LOG:'info'});
  const children = new Set();
  const terminate = () => { for (const child of children) child.kill(); };
  process.on('exit',terminate);

  async function launch(service, settings) {
    signal?.throwIfAborted();
    const child = spawn(binary,[service],{cwd:root,env:{...baseEnv,...settings},stdio:['ignore','ignore','pipe']});
    children.add(child);
    child.once('close',()=>children.delete(child));
    let output = '';
    const base = await new Promise((resolve,reject) => {
      let ready = false;
      function finish(error,value) {
        if (ready) return;
        ready = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort',aborted);
        if (error) reject(error);
        else resolve(value);
      }
      const aborted = () => finish(signal.reason);
      const timer = setTimeout(()=>finish(Error(service + ' startup timeout ' + output)),30000);
      child.once('error',finish);
      child.once('exit',()=>finish(Error(service + ' exited ' + output)));
      child.stderr.setEncoding('utf8');
      child.stderr.on('data',chunk => {
        output = (output+chunk).slice(-2000);
        const match = /addr(?:ess)?=(127\.0\.0\.1:\d+)/.exec(output);
        if (match) finish(null,'http://'+match[1]);
      });
      signal?.addEventListener('abort',aborted,{once:true});
      if (signal?.aborted) aborted();
    });
    return {base,child};
  }
  async function stop(child) {
    if (!child?.pid || child.exitCode!==null || child.signalCode) return;
    const exited = once(child,'close');
    child.kill();
    const force = setTimeout(()=>child.kill('SIGKILL'),5000);
    try {await exited;} finally {clearTimeout(force);}
  }
  async function close() {
    try {
      for (const child of [...children].reverse()) await stop(child);
      if(relay) await relay.close();
    } finally {
      process.removeListener('exit',terminate);
      rmSync(dir,{recursive:true,force:true});
    }
  }
  let world,control,consoleServer,scene,relay;
  async function launchControl() {
    const store = path.join(dir,'control');
    control = await launch('control',{
      WORLD_URL:relay?.base||world.base,CONTROL_BIND:control ? new URL(control.base).host : '127.0.0.1:0',
      ...(scene ? {BOX_SCENE_URL:scene.base,BOX_SCENE_TOKEN:operator} : {}),
      BOX_RUNNER_DATA_DIR:store,BOX_CONTROL_DATA_DIR:store,
    });
  }
  async function request(route,token=operator,body,expected=200) {
    const timeout = AbortSignal.timeout(35000);
    const response = await fetch(control.base+route,{method:body===undefined?'GET':'POST',redirect:'error',
      headers:{authorization:'Bearer '+token,'content-type':'application/json'},
      body:body===undefined?undefined:JSON.stringify(body),signal:signal?AbortSignal.any([timeout,signal]):timeout});
    const value = await response.json().catch(error=>{
      throw Error(route+' returned invalid JSON (HTTP '+response.status+')',{cause:error});
    });
    if (response.status!==expected) {
      throw Object.assign(Error(route+' expected '+expected+', received '+response.status+' '+(value.code||'')),
        {code:value.code,status:response.status});
    }
    return value;
  }
  try {
    world = await launch('world',{WORLD_PORT:'0',BOX_WORLD_WORKERS:'4',
      BOX_CATALOG_PATH:path.join(dir,'catalog.sqlite3'),BOX_EVENT_JOURNAL_DIR:path.join(dir,'journal'),
      BOX_REPLAY_JOURNAL:'1',BOX_TRAINING_DATA_DIR:path.join(dir,'training')});
    if(worldRelay)relay=await worldRelay(world.base);
    if (includeScene) scene = await launch('scene',{SCENE_PORT:'0',BOX_SCENE_TOKEN:operator,BOX_SCENE_DATA_DIR:path.join(dir,'scene')});
    await launchControl();
    if (password) {
      const hash = execFileSync(binary,['hash-password'],{input:password,encoding:'utf8'}).trim();
      consoleServer = await launch('console',{CONSOLE_PORT:'0',BOX_WORLD_URL:world.base,BOX_CONTROL_URL:control.base,
        ...(deploymentGate?{BOX_DEPLOYMENT_DRAIN_FILE:path.join(dir,'drain')}:{}),
        ...(scene ? {BOX_SCENE_URL:scene.base,BOX_SCENE_TOKEN:operator} : {}),
        BOX_CONSOLE_USERNAME:'admin',BOX_CONSOLE_PASSWORD_HASH:hash,BOX_CONSOLE_DATA_DIR:path.join(dir,'console')});
    }
  } catch (error) {
    await close();
    throw error;
  }
  return {operator,request,world,relay,dir,sceneBase:scene?.base,get controlBase(){return control.base},consoleBase:consoleServer?.base,
    async restartControl(){await stop(control.child);await launchControl();},close};
}
module.exports={startEvaluationServer};
