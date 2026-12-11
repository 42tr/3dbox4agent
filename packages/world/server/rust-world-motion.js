'use strict';
const {checkpoints, guard} = require('./native-components');
const {WorldMotion}=require('../native/physics/target/release/box_physics.node');
const fields=Object.freeze(['x','y','battery','initialBattery','distance']);
const guarded = guard('worldMotionFailure');
function create(world){
 const agents=world.agents.map(a=>Object.fromEntries(['id',...fields].map(key=>[key,a[key]])));
 const native=new WorldMotion(JSON.stringify(world.worldSize===undefined?agents:{worldSize:world.worldSize,agents}));
 return Object.freeze({
  ...checkpoints(native, guarded),
  read(index,field){return guarded(()=>native.read(index,field))},
  apply(index,patch){return guarded(()=>{
   if(!patch||Object.keys(patch).some(key=>!['x','y','battery','distance'].includes(key)))throw Error('invalid motion update');
   const value=key=>Object.hasOwn(patch,key)?patch[key]:native.read(index,key);
   native.commit(index,value('x'),value('y'),value('battery'),value('distance'));
  })},
  snapshot(){return guarded(()=>JSON.parse(native.snapshot()))},free(){native.free()},
  execution(world){return require('./rust-world-execution').create(native,world)}
 });
}
module.exports={create,fields};
