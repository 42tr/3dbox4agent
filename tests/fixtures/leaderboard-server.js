'use strict';
const {spawn} = require('node:child_process');
const {once} = require('node:events');
const {mkdtempSync, rmSync} = require('node:fs');
const {tmpdir} = require('node:os');
const path = require('node:path');
const {createInterface} = require('node:readline');
const {createSupervisor} = require('../../packages/world/server/world-supervisor');
const {createConsoleServer} = require('../../packages/console/server/console-server');
const {hashPassword} = require('../../packages/console/server/console-auth');

async function startFixture() {
  const dir=mkdtempSync(path.join(tmpdir(),'box-leaderboard-'));
  const operator='leaderboard-test-operator';
  const world=createSupervisor({maxWorkers:4,worldOptions:{catalogPath:path.join(dir,'catalog.sqlite3'),journalDir:path.join(dir,'journal'),replayJournal:true}});
  world.listen(0,'127.0.0.1');await once(world,'listening');
  const worldUrl='http://127.0.0.1:'+world.address().port;
  let child,controlBase,consoleServer;
  async function launchControl(){
    const binary=path.join(process.env.CARGO_TARGET_DIR||path.resolve(__dirname,'../../packages/control-server/target'),'debug/threebox-control-server');
    child=spawn(binary,[],{env:{...process.env,WORLD_URL:worldUrl,CONTROL_BIND:'127.0.0.1:0',BOX_CONTROL_DATA_DIR:path.join(dir,'control'),BOX_RUNNER_DATA_DIR:path.join(dir,'control'),BOX_RUNNER_OPERATOR_TOKEN:operator,RUST_LOG:'info'},stdio:['ignore','pipe','pipe']});
    const lines=createInterface({input:child.stdout});let errors='';child.stderr.on('data',b=>errors+=b);
    controlBase=await new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>reject(Error('Control startup timeout: '+errors)),15000);
      child.once('exit',()=>{clearTimeout(timer);reject(Error('Control exited: '+errors))});
      lines.on('line',line=>{const m=/address=(127\.0\.0\.1:\d+)/.exec(line);if(m){clearTimeout(timer);resolve('http://'+m[1])}});
    });
  }
  async function request(route,token=operator,body,expected=200){
    const response=await fetch(controlBase+route,{method:body===undefined?'GET':'POST',headers:{authorization:'Bearer '+token,'content-type':'application/json'},body:body===undefined?undefined:JSON.stringify(body),signal:AbortSignal.timeout(35000)});
    const value=await response.json();if(response.status!==expected)throw Error(`${route}: expected ${expected}, received ${response.status}: ${JSON.stringify(value)}`);return value;
  }
  async function close(){
    if(consoleServer){consoleServer.closeAllConnections();await new Promise(resolve=>consoleServer.close(resolve));}
    if(child&&child.exitCode===null){const exited=once(child,'close');child.kill();await exited;}
    await new Promise(resolve=>world.close(resolve));rmSync(dir,{recursive:true,force:true});
  }
  try{
    await launchControl();
    consoleServer=createConsoleServer({worldUrl,controlUrl:controlBase,auth:{username:'admin',passwordHash:await hashPassword('leaderboard-test-password'),operatorToken:operator,dataDir:path.join(dir,'console'),secure:false}});
    consoleServer.listen(0,'127.0.0.1');await once(consoleServer,'listening');
  }catch(error){await close();throw error;}
  return {operator,request,world,dir,get controlBase(){return controlBase},consoleBase:'http://127.0.0.1:'+consoleServer.address().port,
    async restartControl(){const exited=once(child,'close');child.kill();await exited;await launchControl();},close};
}
module.exports={startFixture};
