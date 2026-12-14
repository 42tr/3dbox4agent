import React,{useRef,useState} from 'react';
import type {CourseDraft,CourseReference,CourseRecord} from './drone-course-types';
import {trainingRequest,TrainingRequestError} from './drone-training-client';
import {uploadAsset} from './scene-editor/storage';
import {randomUUID} from '../../scene-core/src/browser-crypto';
import Core from '../../scene-core/src/index';
import {compileDraft} from '../../world/src/drone-training/course';

// Reuse the same request ID after an uncertain response. The server records
// immutable versions and checks expectedRevision inside its write transaction.
export async function saveCourseVersion(draft:CourseDraft,expectedRevision:number,signal?:AbortSignal):Promise<CourseRecord>{
 if(draft.scene)for(const [hash,asset] of Object.entries(draft.scene.assets)){
  await uploadAsset(hash,(asset as any).name,signal);
 }
 const body=JSON.stringify({requestId:randomUUID(),draft,expectedRevision});
 const send=()=>{
  signal?.throwIfAborted();
  return trainingRequest('courses/'+draft.id,{method:'PUT',body},undefined,true);
 };
 try{return await send()}catch(e){
  if(e instanceof TrainingRequestError&&e.status<500)throw e;
  return send();
 }
}

// After reopening a local project, reuse its newest version when unchanged.
// A competing save between the read and PUT still fails the revision check.
export async function publishRoute(draft:CourseDraft,expected:number|undefined,signal:AbortSignal):Promise<CourseReference>{
 const {courses}=await trainingRequest('courses',{},undefined,true);
 const row=courses.find((r:any)=>r.id===draft.id);
 const revision=row?.revision??0;
 if(row&&await Core.digest(compileDraft(draft,revision))===row.courseHash)return {id:draft.id,version:revision};
 const {id,version}=await saveCourseVersion(draft,expected??revision,signal);
 return {id,version};
}

export function parseCourseCode(code:string):CourseReference|null{
 const match=/^3dbox:(custom-[a-f0-9-]{32,40}):v([1-9][0-9]*)$/.exec(code.trim());
 return match&&Number.isSafeInteger(Number(match[2]))?{id:match[1],version:Number(match[2])}:null;
}
export function ShareCode({reference}:{reference:CourseReference}){
 const input=useRef<HTMLInputElement>(null),[message,setMessage]=useState('');
 const code='3dbox:'+reference.id+':v'+reference.version;
 async function copy(){
  try{await navigator.clipboard.writeText(code);setMessage('分享码已复制')}
  catch{input.current?.focus();input.current?.select();setMessage('已选中分享码，请手动复制')}
 }
 return <div className="training-share">
  <label>课程分享码 · v{reference.version}<input ref={input} aria-label="课程分享码" value={code} readOnly onFocus={e=>e.target.select()}/></label>
  <button type="button" onClick={copy}>复制分享码</button>
  {message&&<p role="status">{message}</p>}
  <p>同一服务器的登录用户可在「场景编辑器 → 训练 → 我的训练场」打开此版本。分享码不含登录凭据。</p>
 </div>;
}
