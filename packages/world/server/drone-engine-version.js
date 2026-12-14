'use strict';
const fs=require('node:fs'),crypto=require('node:crypto');
const hash=names=>crypto.createHash('sha256').update(names.map(name=>fs.readFileSync(require.resolve('../src/drone-training/'+name),'utf8')).join('\n')).digest('hex');
const engineHash=hash(['course','geometry','runtime','baseline','scene-course','flight-runtime','navigation','dynamics','sensors','camera-pose','../../../scene-core/src/training-gates']);
// This predecessor used the identical flight/judging implementation. Optional
// difficulty/scoring metadata is a schema extension, not a physics migration.
const LEGACY_ENGINE='a1b838c24fd48b57e66ea56452eed8d6f92accb4179229b6e61b669705978b3a';
// Polygon frames add a separate collision path. Legacy circles/rectangles retain
// their original integration and contact tests. Recheck these on any physics edit.
const LEGACY_PHYSICS='faa804776771afce9a63a62fb8b7d2685000781dcbb6f9edb9aa5d5e737250b5';
const samePhysics=hash(['geometry','runtime','legacy-baseline','../../../scene-core/src/training-gates'])===LEGACY_PHYSICS;
const PREVIOUS_ENGINE='da0babeb73533ae4e11a319f66fd2d2e0a7eccf3abf15f364c7cb5b12be7d7f4';
const PRE_POLYGON_ENGINES=new Set([
 'cfdb55a1adf75a2545e74d0134c0809ce45bac5123a91de70eca923eb73684ab',
 'b56ff4f1ac15823f53a1d03bb3418053237d0e53be73319216e1fe61357f3c4a'
]);
function compatibleEngine(value,course){
 if(value===engineHash)return true;
 if(!samePhysics||course?.gates?.some(g=>!['circle','square'].includes(g.shape)))return false;
 if(PRE_POLYGON_ENGINES.has(value))return true;
 if(course?.flightModel||course?.navigation||course?.sensors)return false;
 return value===PREVIOUS_ENGINE||value===LEGACY_ENGINE&&course?.difficulty===undefined&&course?.scoring===undefined;
}
module.exports={engineHash,compatibleEngine};
