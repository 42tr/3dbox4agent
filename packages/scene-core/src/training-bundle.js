'use strict';
const {zipSync,unzipSync,strToU8,strFromU8}=require('fflate');
const Core=require('./index');
const {checkZip}=require('./bundle');
const {inspectGLB}=require('./glb');
const ALLOWED=/^(manifest\.json|draft\.json|assets\/[a-f0-9]{64}\.glb)$/;
function validateDraft(draft){if(draft?.format!=='3dbox-drone-course-draft-v2')throw Error('请选择场景训练工程包');Core.validateDocument(draft.scene);if(new TextEncoder().encode(JSON.stringify(draft)).length>512*1024)throw Error('训练工程配置超过 512 KiB')}
async function exportTrainingBundle(draft,readAsset){
 validateDraft(draft);const files={'draft.json':strToU8(JSON.stringify(draft))};let total=0;
 for(const hash of Object.keys(draft.scene.assets)){const bytes=new Uint8Array(await readAsset(hash));total+=bytes.length;if(total>100*1024*1024)throw Error('训练模型总量超过 100 MiB');if(await Core.digest(bytes)!==hash)throw Error('模型摘要不匹配');files['assets/'+hash+'.glb']=bytes}
 const hashes={};for(const [name,bytes]of Object.entries(files))hashes[name]=await Core.digest(bytes);
 files['manifest.json']=strToU8(JSON.stringify({format:'3dbox-training-bundle-v1',files:hashes}));return zipSync(files,{level:0});
}
async function importTrainingBundle(input){
 const bytes=new Uint8Array(input);checkZip(bytes,ALLOWED);const files=unzipSync(bytes);
 if(!files['manifest.json']||!files['draft.json'])throw Error('训练工程包缺少清单或课程');
 const manifest=JSON.parse(strFromU8(files['manifest.json']));if(manifest.format!=='3dbox-training-bundle-v1'||!manifest.files||typeof manifest.files!=='object')throw Error('训练工程包格式无效');
 for(const [name,data]of Object.entries(files))if(name!=='manifest.json'&&await Core.digest(data)!==manifest.files[name])throw Error('训练工程包文件摘要不匹配');
 for(const name of Object.keys(manifest.files))if(!Object.prototype.hasOwnProperty.call(files,name))throw Error('训练工程包文件缺失');
 const draft=JSON.parse(strFromU8(files['draft.json']));validateDraft(draft);const assets={};
 for(const hash of Object.keys(draft.scene.assets)){const data=files['assets/'+hash+'.glb'];if(!data||await Core.digest(data)!==hash)throw Error('训练工程包缺少模型或模型摘要不匹配');const metadata=inspectGLB(data);for(const e of draft.scene.entities)if(e.assetId===hash&&e.visual?.nodeIndex>=metadata.nodes)throw Error('训练模型节点越界');assets[hash]=data}
 return {draft,assets};
}
module.exports={exportTrainingBundle,importTrainingBundle};
