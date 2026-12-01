'use strict';
const assert=require('node:assert/strict'),C=require('../packages/scene-core'),R=require('../packages/scene-core/src/runtime'),E=require('../src/engine'),Replay=require('../packages/world/src/replay');
(async()=>{const doc=C.createDocument(),release=await C.createRelease(doc,E),packet=await R.createRuntime(release);assert.equal((await R.verifyRuntime(packet,E)).id,release.id);
 const moved=C.clone(packet);moved.worldJSON=moved.worldJSON.replace('"x":20','"x":21');await assert.rejects(()=>R.verifyRuntime(moved,E),/摘要/);
 const unknown=C.clone(packet);unknown.requiredFeatures=['unknown'];await assert.rejects(()=>R.verifyRuntime(unknown,E),/特性/);
 const snapshot=E.snapshot(E.create(42,'nearest',release.world)),report={format:'3dbox-prototype-v1',config:{sceneId:doc.id,scene:release.world,seed:42,policy:'nearest'},frames:[snapshot]},wrapped={format:'3dbox-scene-run-report-v1',sceneRuntime:packet,sceneRelease:{releaseId:release.id,worldDigest:packet.worldDigest},report};assert.deepEqual(Replay.unwrapArchive(wrapped).archive,Replay.unwrapArchive(report).archive);
 const mismatch=C.clone(wrapped);mismatch.sceneRelease.releaseId='0'.repeat(64);assert.throws(()=>Replay.unwrapArchive(mismatch));
 console.log('Scene runtime: exact-byte release/world digests, compiler validation, feature refusal, versioned report envelope and old archive compatibility passed');
})().catch(e=>{console.error(e);process.exitCode=1});
