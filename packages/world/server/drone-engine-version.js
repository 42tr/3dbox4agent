'use strict';
const fs=require('node:fs'),crypto=require('node:crypto');
const hash=names=>crypto.createHash('sha256').update(names.map(name=>fs.readFileSync(require.resolve('../src/drone-training/'+name),'utf8')).join('\n')).digest('hex');
const engineHash=hash(['course','geometry','runtime','baseline','scene-course','flight-runtime','navigation','dynamics','sensors','camera-pose','../../../scene-core/src/training-gates']);
// This predecessor used the identical flight/judging implementation. Optional
// difficulty/scoring metadata is a schema extension, not a physics migration.
const LEGACY_ENGINE='a1b838c24fd48b57e66ea56452eed8d6f92accb4179229b6e61b669705978b3a';
// Per-gate mounts are opt-in. The preset hall, its procedural supports and
// unmounted scene frames retain their previous geometry and integration.
// Recheck contact geometry, flight states and events before updating this guard.
const LEGACY_PHYSICS='2c7932a18624c501ea88edc33a5a212e0b06ab840a878876ed6dbbfce655317f';
const samePhysics=hash(['geometry','runtime','legacy-baseline','../../../scene-core/src/training-gates'])===LEGACY_PHYSICS;
const PRE_SUSPENSION_ENGINES=new Set([
 '01dc714f749e256ba76cd0363f594be984d50f1541acbc69a4f0dd3a42e3caf0',
 'e2d1255c7d7a2eae17762f61878edd192cb7ef70d656c2ba0b7c8c837b297425'
]);
const PREVIOUS_ENGINE='da0babeb73533ae4e11a319f66fd2d2e0a7eccf3abf15f364c7cb5b12be7d7f4';
const PRE_POLYGON_ENGINES=new Set([
 'cfdb55a1adf75a2545e74d0134c0809ce45bac5123a91de70eca923eb73684ab',
 'b56ff4f1ac15823f53a1d03bb3418053237d0e53be73319216e1fe61357f3c4a'
]);
function compatibleEngine(value,course){
 if(value===engineHash)return true;
 if(!samePhysics||course?.gates?.some(g=>g.suspensionHeight!==undefined))return false;
 if(PRE_SUSPENSION_ENGINES.has(value))return true;
 if(course?.gates?.some(g=>!['circle','square'].includes(g.shape)))return false;
 if(PRE_POLYGON_ENGINES.has(value))return true;
 if(course?.flightModel||course?.navigation||course?.sensors)return false;
 return value===PREVIOUS_ENGINE||value===LEGACY_ENGINE&&course?.difficulty===undefined&&course?.scoring===undefined;
}
module.exports={engineHash,compatibleEngine};
