'use strict';
const crypto=require('node:crypto');
const modes=new Set(['manual','baseline','mixed']),fingerprint=/^[a-f0-9]{64}$/,uuid=/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const fail=(status,error)=>{throw Object.assign(Error(error),{status})};
const cents=n=>Math.round(n*100),seconds=n=>n/100;
function identity(row){
 if(!fingerprint.test(row.courseHash||'')||!fingerprint.test(row.engineHash||'')||!modes.has(row.mode))return null;
 let rule=['elapsed-v1'];
 if(row.score){const s=row.score;if(s.format!=='3dbox-drone-score-v1'||s.ruleId!=='elapsed-collision-v1'||!Number.isInteger(s.collisionPenaltySeconds)||s.collisionPenaltySeconds<0||s.collisionPenaltySeconds>60)return null;rule=['elapsed-collision-v1',s.collisionPenaltySeconds]}
 return crypto.createHash('sha256').update(JSON.stringify([row.courseHash,row.engineHash,row.mode,rule])).digest('hex');
}
function metric(row){
 if(!row.finalized||row.outcome!=='completed'||!Number.isFinite(row.elapsed)||row.elapsed<0||!Number.isSafeInteger(row.collisions)||row.collisions<0||row.passed!==row.total||row.total<1)return null;
 if(row.score){const s=row.score;if(!s.completed||s.collisions!==row.collisions||cents(s.rawSeconds)!==cents(row.elapsed)||s.penaltySeconds!==row.collisions*s.collisionPenaltySeconds||!Number.isFinite(s.adjustedSeconds)||cents(s.adjustedSeconds)!==cents(row.elapsed+s.penaltySeconds))return null;return cents(s.adjustedSeconds)}
 return cents(row.elapsed);
}
const chronological=(a,b)=>a.createdAt.localeCompare(b.createdAt)||a.id.localeCompare(b.id);
function buildLeaderboard(rows,{groupId,attemptId,offset=0,limit=20}={},readConfiguration=()=>null){
 if((groupId!==undefined&&!fingerprint.test(groupId))||(attemptId!==undefined&&!uuid.test(attemptId))||!Number.isSafeInteger(offset)||offset<0||offset>500||!Number.isSafeInteger(limit)||limit<1||limit>50)fail(400,'invalid_leaderboard_query');
 const target=attemptId?rows.find(r=>r.id===attemptId):null;if(attemptId&&!target)fail(404,'attempt_not_found');
 const buckets=new Map();
 for(const row of rows){const id=identity(row),value=metric(row);if(!id||value===null)continue;if(!buckets.has(id))buckets.set(id,[]);buckets.get(id).push({...row,value})}
 const groups=[...buckets].map(([id,entries])=>{
  const recent=[...entries].sort(chronological).at(-1),best=Math.min(...entries.map(e=>e.value));
  return {id,courseName:recent.courseName,courseHash:recent.courseHash,engineHash:recent.engineHash,courseReference:recent.courseReference||null,courseSource:recent.courseSource,mode:recent.mode,metric:recent.score?'elapsed-collision-v1':'elapsed-v1',collisionPenaltySeconds:recent.score?.collisionPenaltySeconds??null,total:entries.length,bestSeconds:seconds(best),latestAt:recent.createdAt};
 }).sort((a,b)=>b.latestAt.localeCompare(a.latestAt)||a.id.localeCompare(b.id));
 const selected=groupId?groups.find(g=>g.id===groupId):groups.find(g=>g.id===identity(target||{}))||groups.find(g=>g.mode==='manual')||groups[0];
 if(groupId&&!selected)fail(404,'leaderboard_group_not_found');
 const result={format:'3dbox-drone-leaderboard-v1',groups,selection:selected?.id||null,group:null};
 if(!selected)return result;
 const chronologicalEntries=[...buckets.get(selected.id)].sort(chronological),prior=new Map();let previous=null,bestBefore=null;
 for(const e of chronologicalEntries){prior.set(e.id,{previousAttemptId:previous?.id||null,deltaPreviousSeconds:previous?seconds(e.value-previous.value):null,deltaPreviousBestSeconds:bestBefore===null?null:seconds(e.value-bestBefore),newBest:bestBefore===null||e.value<bestBefore});previous=e;bestBefore=Math.min(bestBefore??e.value,e.value)}
 const sorted=[...chronologicalEntries].sort((a,b)=>a.value-b.value||chronological(a,b));let rank=0,last=null;
 const entries=sorted.map((e,i)=>{if(last!==e.value)rank=i+1;last=e.value;return {id:e.id,rank,createdAt:e.createdAt,seconds:seconds(e.value),rawSeconds:e.elapsed,collisions:e.collisions,penaltySeconds:e.score?.penaltySeconds||0,deltaBestSeconds:seconds(e.value-sorted[0].value),isBest:e.value===sorted[0].value,...prior.get(e.id)}});
 offset=Math.min(offset,Math.floor((entries.length-1)/limit)*limit);
 const configuration=readConfiguration(sorted[0].id);
 result.group={...selected,configuration,offset,limit,hasMore:offset+limit<entries.length,entries:entries.slice(offset,offset+limit),comparison:target?entries.find(e=>e.id===target.id)||null:null};
 return result;
}
module.exports={buildLeaderboard};
