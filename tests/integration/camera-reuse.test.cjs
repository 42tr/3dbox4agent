'use strict';
// Simultaneous subscribers exercise the fan-out cache as well as the wire format.
const assert = require('node:assert/strict');
const {once} = require('node:events');
const {setTimeout:wait} = require('node:timers/promises');
const WebSocket = require('ws');
const {startEvaluationServer} = require('../../scripts/lib/evaluation-server');
const {decode} = require('../../src/stream-protobuf');
const {streamFrame} = require('../../src/delta');

(async()=>{
  const server=await startEvaluationServer();
  const base=server.world.base;
  const sockets=[];
  async function post(path,body,token){
    const result=await fetch(base+path,{method:'POST',headers:{'content-type':'application/json',
      ...(token?{authorization:'Bearer '+token}:{})},body:JSON.stringify(body),signal:AbortSignal.timeout(30000)});
    assert(result.ok,path+' '+result.status);
    return result.json();
  }
  async function listen(sessionId,token,afterRevision,options={}){
    const ws=new WebSocket(base.replace('http:','ws:')+'/stream',{origin:base});
    sockets.push(ws);
    const messages=[];
    ws.on('message',raw=>messages.push({value:decode(raw),bytes:raw.length}));
    await once(ws,'open',{signal:AbortSignal.timeout(10000)});
    const ready=once(ws,'message',{signal:AbortSignal.timeout(10000)});
    ws.send(JSON.stringify({type:'subscribe',sessionId,token,afterRevision,encoding:'protobuf-v2',...options}));
    await ready;
    const hello=messages.shift().value;
    assert.equal(hello.type,'ready');
    return {hello,messages,async take(n){
      const until=Date.now()+15000;
      while(messages.length<n&&Date.now()<until)await wait(10);
      assert(messages.length>=n,'missing stream updates');
      return messages.splice(0,n);
    }};
  }
  try {
    const reuse={reuseCameraFrames:true};
    for(const dispatchMode of ['rule','external']){
      const session=await post('/sessions',{sceneId:'industrial-park-v2',seed:42,policy:'nearest',dispatchMode,physicsMode:'kinematic'});
      const {sessionId:id,adminToken:admin}=session, url='/sessions/'+id;
      const {observerToken}=await post(url+'/observer/credentials',{},admin);
      const {agentToken}=await post(url+'/agents/drone-1/credentials',{},admin);
      const old=await listen(id,admin,0), compact=await listen(id,observerToken,0,reuse);
      const scoped=await listen(id,agentToken,0,reuse);
      assert.equal(old.hello.reuseCameraFrames,undefined);
      assert.equal(compact.hello.reuseCameraFrames,true);
      assert.equal(scoped.hello.reuseCameraFrames,undefined);
      assert.equal((await scoped.take(1))[0].value.type,'observation');
      let state=session.world, original=0, compressed=0, reused=0, revision=0;
      for(let batch=0;batch<10;batch++){
        const last=await post(url+'/step',{count:10},admin);
        const fullUpdates=await old.take(10), shortUpdates=await compact.take(10);
        for(let i=0;i<10;i++){
          const full=fullUpdates[i].value, msg=shortUpdates[i].value;
          original+=fullUpdates[i].bytes;
          compressed+=shortUpdates[i].bytes;
          assert.equal(full.cameraFramesUnchanged,undefined);
          assert.equal(Object.keys(full.cameraFrames).length,10);
          if(msg.cameraFramesUnchanged){
            assert(revision>0);
            assert.equal(msg.cameraFrames,undefined);
            assert.equal(msg.type,'delta');
            reused++;
          }
          const frame=msg.type==='frame'?msg:streamFrame(state,revision,msg,true);
          const {cameraFramesUnchanged,...rest}=msg;
          assert.deepEqual({...rest,cameraFrames:frame.cameraFrames},full);
          state={...frame.world,cameraFrames:frame.cameraFrames};
          assert.equal(frame.revision,++revision);
        }
        const {cameraFrames,...world}=state;
        assert.deepEqual(world,last.world);
        assert.deepEqual(cameraFrames,last.cameraFrames);
      }
      assert(reused>=80);
      assert(compressed<original*.6);
      console.log(JSON.stringify({dispatchMode,revision,original,compressed,reused}));
      const reconnect=await listen(id,admin,revision,reuse);
      const gap=await listen(id,observerToken,revision-1,reuse);
      await post(url+'/step',{count:2},admin);
      for(const [socket,type] of [[reconnect,'delta'],[gap,'frame']]){
        const [first,second]=await socket.take(2);
        assert.equal(first.value.type,type);
        assert(first.value.cameraFrames);
        assert.equal(first.value.cameraFramesUnchanged,undefined);
        assert.equal(second.value.cameraFramesUnchanged,true);
      }
      for(const socket of sockets.splice(0))socket.terminate();
    }
  }finally{
    for(const socket of sockets)socket.terminate();
    await server.close();
  }
})().catch(e=>{console.error(e);process.exitCode=1});
