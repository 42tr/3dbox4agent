'use strict';
const fs=require('node:fs'),crypto=require('node:crypto');
const hash=names=>crypto.createHash('sha256').update(names.map(name=>fs.readFileSync(require.resolve('../src/drone-training/'+name),'utf8')).join('\n')).digest('hex');
const engineHash=hash(['course','geometry','runtime','baseline','scene-course','flight-runtime','navigation','dynamics','sensors','camera-pose']);
// This predecessor used the identical flight/judging implementation. Optional
// difficulty/scoring metadata is a schema extension, not a physics migration.
const LEGACY_ENGINE='a1b838c24fd48b57e66ea56452eed8d6f92accb4179229b6e61b669705978b3a';
const LEGACY_PHYSICS='f5a01dc608e5bf367cb33b68cdb606a4f689e8cce38dd84168a6f1845e51a0b6';
const samePhysics=hash(['geometry','runtime','legacy-baseline'])===LEGACY_PHYSICS;
const PREVIOUS_ENGINE='da0babeb73533ae4e11a319f66fd2d2e0a7eccf3abf15f364c7cb5b12be7d7f4';
function compatibleEngine(value,course){return value===engineHash||(samePhysics&&value===PREVIOUS_ENGINE&&!course?.flightModel&&!course?.navigation&&!course?.sensors)||(samePhysics&&value===LEGACY_ENGINE&&(!course||course.difficulty===undefined&&course.scoring===undefined&&!course.navigation&&!course.flightModel&&!course.sensors))}
module.exports={engineHash,compatibleEngine};
