'use strict';
const {checkpoints, guard, freeze, expose} = require('./native-components');
const {WorldLedger}=require('../native/physics/target/release/box_physics.node');
const guarded = guard('worldLedgerFailure');
function create(world){
 const initial={tick:world.tick,done:world.done,failed:world.failed,events:world.events},native=new WorldLedger(JSON.stringify(initial));
 let events=freeze(JSON.parse(JSON.stringify(initial.events)));
 function refreshCache() { events=freeze(JSON.parse(native.snapshot()).events); }
 return expose({
  ...checkpoints(native, guarded, refreshCache),
  get tick(){return native.tick},get done(){return native.done},get failed(){return native.failed},get events(){return events},
  advance(){return guarded(()=>native.advance(native.tick))},finish(failed){guarded(()=>native.finish(failed))},
  control(world){return require('./rust-world-control').create(world,native,this)},
  append(payload){guarded(()=>{const event=freeze(JSON.parse(native.append(JSON.stringify(payload))));events=Object.freeze([...events,event])})},
  snapshot(){return JSON.parse(native.snapshot())},free(){native.free();events=Object.freeze([])}
 },'ledger',native,refreshCache);
}
module.exports={create};
