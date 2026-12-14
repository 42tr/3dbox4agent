'use strict';
const {randomUUID}=require('./browser-crypto');
const newCourseId=()=>'custom-'+randomUUID();
const routeName=t=>t.routeName??'路线 1';
const routes=d=>d.droneTraining?[d.droneTraining,...(d.trainingRoutes||[])]:[];

function validateRoutes(d){
 if(d.trainingRoutes!==undefined&&(!d.droneTraining||!Array.isArray(d.trainingRoutes)))throw Error('训练路线列表无效');
 const ids=new Set(),names=new Set();
 for(const t of routes(d)){
  if(!t||typeof t!=='object'||Array.isArray(t)||ids.has(t.courseId))throw Error('训练路线标识无效或重复');
  const name=routeName(t);
  if(typeof name!=='string'||!name.trim()||name!==name.trim()||name.length>40||names.has(name))throw Error('路线名称须为 1–40 个字符且不能重复');
  names.add(name);ids.add(t.courseId);
 }
}
function rename(d,name){
 const next=name.trim();
 if(!next||next.length>40)throw Error('路线名称须为 1–40 个字符');
 if(d.trainingRoutes?.some(t=>routeName(t)===next))throw Error('已有同名路线');
 d.droneTraining.routeName=next;
}
function activate(d,id){
 if(d.droneTraining.courseId===id)return;
 const i=d.trainingRoutes?.findIndex(t=>t.courseId===id)??-1;
 if(i<0)throw Error('未找到指定路线');
 const previous=d.droneTraining;
 d.droneTraining=d.trainingRoutes[i];
 d.trainingRoutes[i]=previous;
}
function add(d,copy){
 const prior=d.droneTraining;
 const names=new Set(routes(d).map(routeName));
 let number=1;
 while(names.has('路线 '+number))number++;
 const next=JSON.parse(JSON.stringify(prior));
 next.courseId=newCourseId();
 next.routeName='路线 '+number;
 if(!copy)next.gates=[];
 d.trainingRoutes=[prior,...(d.trainingRoutes||[])];
 d.droneTraining=next;
}
function remove(d){
 if(!d.trainingRoutes?.length)throw Error('训练场至少保留一条路线');
 d.droneTraining=d.trainingRoutes.shift();
 if(!d.trainingRoutes.length)delete d.trainingRoutes;
}
// Fresh IDs keep imported or duplicated projects independent from the publisher.
function fork(d){
 const next=JSON.parse(JSON.stringify(d));
 next.id='scene-'+randomUUID();
 for(const t of routes(next))t.courseId=newCourseId();
 return next;
}
module.exports={routeName,routes,validateRoutes,rename,activate,add,remove,fork};
