import Core from '../../../scene-core/src/index.js';
import Templates from '../../../scene-core/src/templates.js';
let opening:Promise<IDBDatabase>|undefined;
export function database(){
 return opening??=new Promise<IDBDatabase>((resolve,reject)=>{
  const request=indexedDB.open('3dbox-scene-builder',3);
  let blocked=false;
  request.onupgradeneeded=()=>{
   const db=request.result;
   for(const [name,keyPath] of [['documents','id'],['assets','digest'],['templates','id']]){
    if(!db.objectStoreNames.contains(name))db.createObjectStore(name,{keyPath});
   }
   if(!db.objectStoreNames.contains('taskScenes')){
    const scenes=db.createObjectStore('taskScenes',{keyPath:'name'});
    scenes.createIndex('id','id',{unique:true});
    scenes.createIndex('catalog',['updatedAt','kind','id']);
   }
  };
  request.onblocked=()=>{blocked=true;opening=undefined;reject(Error('请关闭其他旧版场景编辑标签页，再重试本地存储'))};
  request.onsuccess=()=>{
   const db=request.result;
   if(blocked){db.close();return}
   db.onversionchange=()=>{db.close();opening=undefined};
   resolve(db);
  };
  request.onerror=()=>{opening=undefined;reject(Error('无法打开本地场景存储，请检查浏览器存储权限'))};
 });
}
async function operation(store:string,mode:IDBTransactionMode,run:(s:IDBObjectStore)=>IDBRequest):Promise<any>{const db=await database();return new Promise((resolve,reject)=>{const transaction=db.transaction(store,mode),request=run(transaction.objectStore(store));let result:any;request.onsuccess=()=>{result=request.result};transaction.oncomplete=()=>resolve(result);transaction.onerror=()=>reject(transaction.error||Error('浏览器存储失败'));transaction.onabort=()=>reject(transaction.error||Error('浏览器存储空间不足'))})}
export const localScenes={
 save(document:any,serverRevision?:number){return operation('documents','readwrite',s=>s.put({id:document.id,document,serverRevision,updatedAt:new Date().toISOString()}))},
 async list(){const rows=await operation('documents','readonly',s=>s.getAll());return rows.sort((a:any,b:any)=>b.updatedAt.localeCompare(a.updatedAt))},
 read(id:string){return operation('documents','readonly',s=>s.get(id))},
 putAsset(digest:string,bytes:Uint8Array,name:string,metadata:any){return operation('assets','readwrite',s=>s.put({digest,bytes,name,metadata}))},
 getAsset(digest:string){return operation('assets','readonly',s=>s.get(digest))},
 async saveTemplate(template:any){const record=await Templates.templateRecord(template);await operation('templates','readwrite',s=>s.put({...record,updatedAt:new Date().toISOString()}));return record},
 async templates(){const rows=await operation('templates','readonly',s=>s.getAll());return rows.sort((a:any,b:any)=>b.updatedAt.localeCompare(a.updatedAt))},
 template(id:string){return operation('templates','readonly',s=>s.get(id))},
 removeTemplate(id:string){return operation('templates','readwrite',s=>s.delete(id))},
};
export async function assetBytes(hash:string):Promise<Uint8Array>{
 const local=await localScenes.getAsset(hash);if(local)return new Uint8Array(local.bytes);
 const response=await fetch('/scene-api/v1/blobs/'+hash,{credentials:'same-origin'});if(!response.ok)throw Error('模型资源不可用，请导入完整工程包或登录后重试');const bytes=new Uint8Array(await response.arrayBuffer());if(await Core.digest(bytes)!==hash)throw Error('模型文件摘要不匹配，请重新上传资源');await localScenes.putAsset(hash,bytes,hash+'.glb',{});return bytes;
}
export async function sceneRequest(route:string,options:RequestInit={}){
 const response=await fetch('/scene-api/v1'+route,{...options,credentials:'same-origin',headers:{'content-type':'application/json',...options.headers}});let value:any;try{value=await response.json()}catch{throw Error('场景服务暂不可用，可先使用本地保存和工程包')}
 if(!response.ok)throw Object.assign(Error(response.status===401?'请先登录 Console，再使用服务器场景库':value.error||'场景服务请求失败'),{status:response.status});return value;
}
export async function uploadAsset(hash:string,name:string,signal?:AbortSignal){
 try{await sceneRequest('/assets/'+hash,{signal});return}catch(e:any){if(e.status!==404)throw e}
 const bytes=await assetBytes(hash),job=await sceneRequest('/assets?name='+encodeURIComponent(name),{method:'POST',headers:{'content-type':'model/gltf-binary'},body:bytes as any,signal});
 for(let n=0;n<65;n++){signal?.throwIfAborted();const result=await sceneRequest('/asset-jobs/'+job.id,{signal});if(result.state==='failed')throw Error(result.error);if(result.state==='ready'){if(result.digest!==hash)throw Error('服务器模型摘要不匹配');return}await new Promise(r=>setTimeout(r,500))}throw Error('模型处理尚未结束，请稍后再保存');
}

// Compare and update inside one transaction so a stale library tab cannot
// overwrite an editor's more recent save or delete a different revision.
export async function manageLocalTraining(id:string,updatedAt:string,action:'rename'|'delete',name?:string){
 const db=await database();
 await new Promise<void>((resolve,reject)=>{
  const tx=db.transaction('documents','readwrite'),store=tx.objectStore('documents');
  const req=store.get(id);
  tx.oncomplete=()=>resolve();
  tx.onabort=()=>reject(tx.error||Error('训练场已更改，请刷新列表后重试'));
  req.onsuccess=()=>{
   const row=req.result;
   if(!row?.document?.droneTraining||row.updatedAt!==updatedAt){tx.abort();return}
   if(action==='delete'){store.delete(id);return}
   const label=name?.trim();
   if(!label||label.length>100){tx.abort();return}
   row.document.name=label;
   row.updatedAt=new Date().toISOString();
   store.put(row);
  };
 });
}
