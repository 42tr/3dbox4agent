'use strict';
const {zipSync,unzipSync,strToU8,strFromU8}=require('fflate');
const C=require('./index'),T=require('./templates'),{inspectGLB}=require('./glb'),{checkZip}=require('./bundle');
async function exportTemplateBundle(input,readAsset){
 const {id,template}=await T.templateRecord(input),files={'template.json':strToU8(JSON.stringify(template))};let total=0;
 for(const hash of Object.keys(template.assets)){const data=new Uint8Array(await readAsset(hash));if(await C.digest(data)!==hash)throw Error('模板模型摘要不匹配');total+=data.length;if(total>100*1024*1024)throw Error('模板模型总量超过 100 MiB');files['assets/'+hash+'.glb']=data}
 const hashes={};for(const [name,data]of Object.entries(files))hashes[name]=await C.digest(data);files['manifest.json']=strToU8(JSON.stringify({format:'3dbox-object-bundle-v1',id,files:hashes}));return zipSync(files,{level:0});
}
async function importTemplateBundle(input){
 const bytes=input instanceof Uint8Array?input:new Uint8Array(input);checkZip(bytes,/^(manifest\.json|template\.json|assets\/[a-f0-9]{64}\.glb)$/);const files=unzipSync(bytes);
 if(!files['manifest.json']||!files['template.json'])throw Error('对象模板包缺少清单或模板');const manifest=JSON.parse(strFromU8(files['manifest.json']));C.validateData(manifest);if(manifest.format!=='3dbox-object-bundle-v1'||!manifest.files||Array.isArray(manifest.files)||typeof manifest.files!=='object')throw Error('对象模板包格式无效');
 for(const [name,data]of Object.entries(files))if(name!=='manifest.json'&&await C.digest(data)!==manifest.files[name])throw Error('对象模板包文件摘要不匹配');for(const name of Object.keys(manifest.files))if(!Object.hasOwn(files,name))throw Error('对象模板包缺少文件');
 const record=await T.templateRecord(JSON.parse(strFromU8(files['template.json'])));if(record.id!==manifest.id)throw Error('对象模板版本摘要不匹配');const assets={};
 for(const hash of Object.keys(record.template.assets)){const data=files['assets/'+hash+'.glb'];if(!data||await C.digest(data)!==hash)throw Error('对象模板包缺少模型');const metadata=inspectGLB(data);for(const e of record.template.entities)if(e.assetId===hash&&e.visual?.nodeIndex>=metadata.nodes)throw Error('对象模板模型节点越界');assets[hash]=data}
 return {...record,assets};
}
module.exports={exportTemplateBundle,importTemplateBundle};
