import Core from '../../../scene-core/src/index.js';
import {randomUUID} from '../../../scene-core/src/browser-crypto.js';
import Routes from '../../../scene-core/src/training-routes.js';
import {activeDraft} from '../../../world/src/drone-training/scene-course.js';
import {compileDraft} from '../../../world/src/drone-training/course.js';
import {assetBytes,database} from './storage';

export type TaskSceneKind='world'|'training';
export type TaskSceneInfo={id:string;name:string;kind:TaskSceneKind;updatedAt:string};
export type TaskScene=TaskSceneInfo & {document:any};
const stale='任务场景已被更新或移除，请重新选择。';
const storeName='taskScenes';

// Read names and revision IDs only. A large library need not load every project to show the menu.
export async function listTaskScenes():Promise<TaskSceneInfo[]>{
 const db=await database();
 return new Promise((resolve,reject)=>{
  const rows:TaskSceneInfo[]=[];
  const tx=db.transaction(storeName);
  const request=tx.objectStore(storeName).index('catalog').openKeyCursor(null,'prev');
  request.onsuccess=()=>{
   const cursor=request.result;
   if(!cursor)return;
   const [updatedAt,kind,id]=cursor.key as string[];
   rows.push({id,kind:kind as TaskSceneKind,updatedAt,name:String(cursor.primaryKey)});
   cursor.continue();
  };
  tx.oncomplete=()=>resolve(rows);
  tx.onabort=()=>reject(Error('无法读取本机任务场景'));
 });
}

// A replacement gets a fresh ID. An active world can never pick up a newer
// layout merely because another tab saved a different version under its name.
async function change(name:string,expected:string|undefined,next?:TaskScene){
 const db=await database();
 await new Promise<void>((resolve,reject)=>{
  const tx=db.transaction(storeName,'readwrite'),store=tx.objectStore(storeName);
  let conflict=false;
  const read=store.get(name);
  read.onsuccess=()=>{
   if(read.result?.id!==expected){conflict=true;tx.abort();return}
   try{
    if(next)store.put(next);
    else store.delete(name);
   }catch{tx.abort()}
  };
  tx.oncomplete=()=>resolve();
  tx.onabort=()=>reject(Error(conflict?stale:'未能写入任务场景，请检查存储空间和浏览器权限。'));
 });
}

export function removeTaskScene(scene:TaskSceneInfo){
 return change(scene.name,scene.id);
}

export function trainingSelection(doc:any,courseId:string){
 const copy=Core.clone(doc);
 Routes.activate(copy,courseId);
 const draft=activeDraft(copy);
 return {draft,course:compileDraft(draft)};
}

export function worldRelease(doc:any){
 if(!doc.entities.some((e:any)=>e.kind==='agent')||!doc.tasks.length){
  throw Error('世界任务需要至少一台移动设备和一项任务。请在「任务编排」中补充。');
 }
 return Core.createRelease(doc,(window as any).SandboxEngine,{staticOnly:true});
}

async function checkAssets(doc:any){
 for(const [hash,asset] of Object.entries<any>(doc.assets)){
  // Also caches assets from server projects, so switching can work offline.
  const bytes=await assetBytes(hash);
  if(await Core.digest(bytes)!==hash)throw Error('模型文件已损坏，请重新导入 '+asset.name);
 }
}

export async function saveTaskScene(source:any,kind:TaskSceneKind,label:string,replaceId?:string){
 const name=label.trim();
 if(!name||name.length>100)throw Error('请输入 1 到 100 个字符的任务场景名称');
 const id='task-'+randomUUID();
 const document=Core.validateDocument({...Core.clone(source),id,name});
 if(kind==='world')await worldRelease(document);
 else{
  if(!document.droneTraining)throw Error('请先在「训练」中设置路线');
  trainingSelection(document,document.droneTraining.courseId);
 }
 await checkAssets(document);
 const info={id,name,kind,updatedAt:new Date().toISOString()};
 await change(name,replaceId,{...info,document});
 return info;
}

export async function readTaskScene(id:string):Promise<TaskScene>{
 const db=await database();
 const row=await new Promise<TaskScene|undefined>((resolve,reject)=>{
  const request=db.transaction(storeName).objectStore(storeName).index('id').get(id);
  request.onsuccess=()=>resolve(request.result);
  request.onerror=()=>reject(Error('无法读取本机任务场景'));
 });
 if(!row||row.document?.id!==id||row.document.name!==row.name)throw Error(stale);
 Core.validateDocument(row.document);
 await checkAssets(row.document);
 return row;
}

export async function loadTaskRelease(id:string){
 const row=await readTaskScene(id);
 if(row.kind!=='world')throw Error('请在无人机训练中打开该场景');
 return worldRelease(row.document);
}
