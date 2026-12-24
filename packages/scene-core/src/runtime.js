'use strict';
const C=require('./index');
const encode=value=>new TextEncoder().encode(value),json=value=>JSON.stringify(C.canonical(value));
async function createRuntime(release){
 const content={compiler:release.compiler,document:release.document,world:release.world,presentation:release.presentation,mapping:release.mapping},releaseJSON=json(content),worldJSON=json(release.world);
 if(await C.digest(encode(releaseJSON))!==release.id||await C.digest(encode(worldJSON))!==release.manifest.worldDigest)throw Error('场景发布版本摘要不匹配');
 return {format:'3dbox-scene-runtime-v1',sceneId:release.document.id,releaseId:release.id,worldDigest:release.manifest.worldDigest,compiler:release.compiler,requiredFeatures:release.manifest.requiredFeatures,viewerFeatures:release.manifest.viewerFeatures??[],releaseJSON,worldJSON};
}
async function verifyRuntime(input,engine,options){
 C.validateData(input);if(!input||input.format!=='3dbox-scene-runtime-v1'||!C.token(input.sceneId)||!/^([a-f0-9]{64})$/.test(input.releaseId)||!/^([a-f0-9]{64})$/.test(input.worldDigest)||input.compiler!==C.COMPILER||typeof input.releaseJSON!=='string'||input.releaseJSON.length>6*1024*1024||typeof input.worldJSON!=='string'||encode(input.worldJSON).length>60000)throw Error('场景运行版本格式不支持');
 if(await C.digest(encode(input.releaseJSON))!==input.releaseId||await C.digest(encode(input.worldJSON))!==input.worldDigest)throw Error('场景运行版本摘要不匹配');
 const content=JSON.parse(input.releaseJSON),world=JSON.parse(input.worldJSON);C.validateDocument(content.document);
 if(content.compiler!==input.compiler||content.document.id!==input.sceneId||json(content.world)!==json(world)||!Array.isArray(input.requiredFeatures)||input.requiredFeatures.some(f=>!['explicit-agent-spawns','task-flow-v1'].includes(f))||!!world.taskFlow!==input.requiredFeatures.includes('task-flow-v1')||world.agents.some(a=>a.spawns)&&!input.requiredFeatures.includes('explicit-agent-spawns')||!Array.isArray(input.viewerFeatures)||input.viewerFeatures.some(f=>!['gltf-node-visuals-v1','scene-hierarchy-v1'].includes(f)))throw Error('场景运行版本内容或特性不匹配');
 if(engine){const expected=await C.createRelease(content.document,engine,options);if(expected.id!==input.releaseId||json(expected.world)!==json(world))throw Error('场景版本与当前编译器不兼容')}
 return {...content,id:input.releaseId,manifest:{format:'3dbox-scene-release-v1',compiler:input.compiler,worldDigest:input.worldDigest,releaseDigest:input.releaseId,requiredFeatures:input.requiredFeatures,viewerFeatures:input.viewerFeatures,assetDigests:Object.keys(content.document.assets)}};
}
module.exports={createRuntime,verifyRuntime};
