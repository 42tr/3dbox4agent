'use strict';
const {zipSync,unzipSync,strToU8,strFromU8}=require('fflate');
const {digest,validateDocument}=require('./index');
const MAX_BUNDLE=100*1024*1024;
// A project needs only the editable document and its models. Compiled files
// and a release manifest are optional caches for runnable projects.
async function pack(document,readAsset,release){
 const files={'document.json':strToU8(JSON.stringify(document))};
 if(release)for(const key of ['world','presentation','mapping'])files['compiled/'+key+'.json']=strToU8(JSON.stringify(release[key]));
 let total=0;for(const hash of Object.keys(document.assets).sort()){const data=new Uint8Array(await readAsset(hash));if(await digest(data)!==hash)throw Error('资产内容摘要不匹配');total+=data.length;if(total>MAX_BUNDLE)throw Error('工程资源总量超过 100 MiB');files['assets/'+hash+'.glb']=data}
 const hashes={};for(const [name,data]of Object.entries(files))hashes[name]=await digest(data);
 files['manifest.json']=strToU8(JSON.stringify({format:'3dbox-scene-bundle-v2',release:release?.manifest,files:hashes}));return zipSync(files,{level:0});
}
function exportBundle(release,readAsset){
 return pack(release.document,readAsset,release);
}
async function exportDraftBundle(document,readAsset){
 return pack(validateDocument(document),readAsset);
}
function checkZip(data,allowed=/^(manifest\.json|document\.json|compiled\/(world|presentation|mapping)\.json|assets\/[a-f0-9]{64}\.glb)$/){
 if(data.length>MAX_BUNDLE+4*1024*1024||data.length<22)throw Error('工程包大小无效');const v=new DataView(data.buffer,data.byteOffset,data.byteLength);let end=-1;for(let p=data.length-22;p>=Math.max(0,data.length-65557);p--)if(v.getUint32(p,true)===0x06054b50){end=p;break}
 if(end<0||v.getUint16(end+4,true)||v.getUint16(end+6,true)||v.getUint16(end+8,true)!==v.getUint16(end+10,true)||end+22+v.getUint16(end+20,true)!==data.length)throw Error('工程包 ZIP 目录无效');
 const count=v.getUint16(end+10,true);if(count>1024)throw Error('工程包文件过多');const directory=v.getUint32(end+16,true);let p=directory,total=0;const names=new Set(),ranges=[];for(let i=0;i<count;i++){
  if(p+46>end||v.getUint32(p,true)!==0x02014b50)throw Error('工程包目录截断');const size=v.getUint32(p+24,true),n=v.getUint16(p+28,true),extra=v.getUint16(p+30,true),comment=v.getUint16(p+32,true);if(p+46+n+extra+comment>end)throw Error('工程包目录越界');
  const name=strFromU8(data.subarray(p+46,p+46+n));if(!allowed.test(name)||names.has(name))throw Error('工程包包含无效或重复路径');names.add(name);
  const compressed=v.getUint32(p+20,true),method=v.getUint16(p+10,true),flags=v.getUint16(p+8,true),offset=v.getUint32(p+42,true);
  if(![0,8].includes(method)||flags&9||method===0&&compressed!==size||offset+30>directory||v.getUint32(offset,true)!==0x04034b50)throw Error('工程包文件头或压缩方式无效');
  const localNameSize=v.getUint16(offset+26,true),localExtra=v.getUint16(offset+28,true),start=offset+30+localNameSize+localExtra;
  if(start+compressed>directory||v.getUint16(offset+8,true)!==method||strFromU8(data.subarray(offset+30,offset+30+localNameSize))!==name)throw Error('工程包文件数据越界或路径不匹配');
  ranges.push([offset,start+compressed]);total+=size;if(total>MAX_BUNDLE+4*1024*1024)throw Error('工程包解压资源超过 100 MiB');p+=46+n+extra+comment;
 }if(p!==end)throw Error('工程包目录长度不匹配');ranges.sort((a,b)=>a[0]-b[0]);for(let i=1;i<ranges.length;i++)if(ranges[i][0]<ranges[i-1][1])throw Error('工程包文件数据重叠');
}
async function importBundle(input){
 const data=input instanceof Uint8Array?input:new Uint8Array(input);checkZip(data);const files=unzipSync(data);if(!files['manifest.json']||!files['document.json'])throw Error('工程包缺少清单或工程');
 const manifest=JSON.parse(strFromU8(files['manifest.json']));if(manifest.format!=='3dbox-scene-bundle-v2'||!manifest.files||typeof manifest.files!=='object')throw Error('不支持的工程包格式');
 for(const [name,bytes]of Object.entries(files))if(name!=='manifest.json'&&await digest(bytes)!==manifest.files[name])throw Error('工程包文件摘要不匹配：'+name);
 for(const name of Object.keys(manifest.files))if(!Object.prototype.hasOwnProperty.call(files,name))throw Error('工程包缺少文件：'+name);
 const document=validateDocument(JSON.parse(strFromU8(files['document.json']))),assets={};for(const hash of Object.keys(document.assets)){const data=files['assets/'+hash+'.glb'];if(!data||await digest(data)!==hash)throw Error('工程包缺少模型或模型摘要无效');assets[hash]=data}
 return {document,assets};
}
module.exports={exportBundle,exportDraftBundle,importBundle,checkZip};
