'use strict';
const {guard, cachedFields, expose} = require('./native-components');
const {WorldPeer}=require('../native/physics/target/release/box_physics.node');
const fields=['config','nextId','queue','inboxes','sentTick','sentBy','outages','messageRequests'];
const guarded = guard('worldPeerFailure');
function devices(world){return world.agents.map(a=>({id:a.id,x:a.x,y:a.y,disabled:a.disabled,...(a.deployableRelay?{relayReady:a.relayState.deployed&&a.battery>5}:{})}))}
function create(world){
 const peer=Object.fromEntries(fields.filter(key=>world.communication[key]!==undefined).map(key=>[key,world.communication[key]]));
 const native=new WorldPeer(JSON.stringify({tick:world.tick,seed:world.seed,agents:world.agents.map(a=>({id:a.id,...(a.deployableRelay!==undefined?{deployableRelay:a.deployableRelay}:{}),...(a.communicationRange!==undefined?{communicationRange:a.communicationRange}:{}),...(a.communicationBytesPerTick!==undefined?{communicationBytesPerTick:a.communicationBytesPerTick}:{})})),peer}));
 const {methods, refresh, commit} = cachedFields(native, guarded, fields);
 function events(context,operation){
  const {reference}=require('./native-components'),refs=['execution','environment','control','ledger'].map(k=>reference(context[k],k));
  const result=JSON.parse(operation(...refs.map(r=>r.native)));for(const r of refs)r.refresh();Object.defineProperty(result,'published',{value:true});return result;
 }
 return expose({
  ...methods,
  send(input,world,context){return commit(()=>context?events(context,(...refs)=>native.sendEvents(JSON.stringify(input),world.tick,...refs)):JSON.parse(native.send(JSON.stringify({...input,done:world.done,agents:devices(world)}),world.tick)))},
  interrupt(agentId,duration,tick,context){return commit(()=>context?events(context,(...refs)=>native.interruptEvents(agentId,duration,tick,...refs)):native.interrupt(agentId,duration,tick))},
  restore(tick){commit(()=>native.restore(tick))},
  advance(world,obstructions,context){return commit(()=>context?events(context,(...refs)=>native.advanceEvents(world.tick,...refs)):JSON.parse(native.advance(JSON.stringify({agents:devices(world),obstructions}),world.tick)))},
  cancel(tick){commit(()=>native.cancel(tick))},
 },'peer',native,refresh);
}
module.exports={create,fields};
