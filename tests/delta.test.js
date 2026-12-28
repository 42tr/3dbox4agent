'use strict';const assert=require('node:assert/strict');const D=require('../src/delta'),E=require('../src/engine');
{
 const cameraFrames={drone:{tick:1}},state={sceneId:'park',tick:1,cameraFrames};
 const msg={type:'delta',baseRevision:3,revision:4,patch:[1,{tick:[0,2]}],cameraFramesUnchanged:true};
 const next=D.streamFrame(state,3,msg,true);
 assert.equal(next.cameraFrames,cameraFrames);
 assert.deepEqual(next.world,{sceneId:'park',tick:2});
 assert.throws(()=>D.streamFrame(state,2,msg,true),/delta base/);
 assert.throws(()=>D.streamFrame(state,3,msg),/camera base/);
 assert.throws(()=>D.streamFrame({},3,msg,true),/camera base/);
 assert.throws(()=>D.streamFrame(state,3,{...msg,cameraFrames:{}},true),/camera base/);
 assert.throws(()=>D.streamFrame(state,3,{...msg,patch:[0,{sceneId:'moon'}]},true),/camera base/);
 const {cameraFramesUnchanged,...ordinary}=msg;
 assert.throws(()=>D.streamFrame(state,3,ordinary,true),/camera base/);
 assert.throws(()=>D.streamFrame(state,3,{...ordinary,cameraFrames:[]},true),/camera base/);
 assert.deepEqual(D.streamFrame(state,3,{...ordinary,cameraFrames:{}},true),
    {revision:4,world:next.world,cameraFrames:{}});
}
for(const [a,b] of [[{x:1,y:[1,2]},{x:2,y:[1,2,3]}],[{a:1,b:null},{b:3,c:[]}],[[1,2,3],[1]],[null,{x:false}],[[{x:1}],[{x:2}]], [{},{}]]){const base=structuredClone(a),p=D.diff(a,b),out=D.apply(a,p);assert.deepEqual(out,b);assert.deepEqual(a,base)}
assert.throws(()=>D.apply({},[1,JSON.parse('{"__proto__":[0,{"pwned":true}]}')]));assert.throws(()=>D.apply([1],[2,3,{'2':[0,5]}]));assert.throws(()=>D.apply([],[2,1,{'9':[0,1]}]));
let s=E.create(42),prev=E.snapshot(s),raw=0,delta=0;for(let i=0;i<100&&!s.done;i++){E.step(s);if(s.tick===3)E.fault(s);let next=E.snapshot(s),patch=D.diff(prev,next);assert.deepEqual(D.apply(prev,patch),next);raw+=Buffer.byteLength(JSON.stringify(next));delta+=Buffer.byteLength(JSON.stringify(patch));prev=next}assert(delta<raw*.7,`delta ${delta} raw ${raw}`);console.log('delta codec tests passed',JSON.stringify({rawBytes:raw,deltaBytes:delta}));
