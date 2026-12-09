'use strict';
const {validateExtensions}=require('./training-extensions');
const PRESETS=[
 {id:'relaxed-v1',name:'舒缓练习',maxSpeed:2,maxAcceleration:4,maxYawRate:1.2,timeLimitSeconds:240},
 {id:'standard-v1',name:'标准练习',maxSpeed:4,maxAcceleration:6,maxYawRate:1.8,timeLimitSeconds:180},
 {id:'challenge-v1',name:'限时挑战',maxSpeed:6,maxAcceleration:10,maxYawRate:2.4,timeLimitSeconds:120}
];
const clone=value=>JSON.parse(JSON.stringify(value));
const matches=(settings,preset)=>settings.timeLimitSeconds===preset.timeLimitSeconds&&['maxSpeed','maxAcceleration','maxYawRate'].every(key=>settings.drone?.[key]===preset[key]);
function difficultyPresets(){return clone(PRESETS)}
function difficultyName(id){return PRESETS.find(p=>p.id===id)?.name||'自定义参数'}
function normalizeOptions(settings){const next={...settings};const preset=PRESETS.find(p=>p.id===next.difficulty);if(preset&&!matches(next,preset))next.difficulty='custom';return next}
function applyDifficulty(settings,id){const p=PRESETS.find(p=>p.id===id);if(!p)throw Error('未知难度预设');return {...settings,difficulty:p.id,drone:{...settings.drone,maxSpeed:p.maxSpeed,maxAcceleration:p.maxAcceleration,maxYawRate:p.maxYawRate},timeLimitSeconds:p.timeLimitSeconds}}
function defaultScoring(){return {format:'3dbox-drone-scoring-v1',id:'elapsed-collision-v1',collisionPenaltySeconds:5}}
function validateOptions(settings){
 const result=validateExtensions(settings);
 if(settings.difficulty!==undefined){const p=PRESETS.find(p=>p.id===settings.difficulty);if(settings.difficulty!=='custom'&&(!p||!matches(settings,p)))throw Error('难度标签与飞行参数不匹配，请重新选择难度或改为自定义参数');result.difficulty=settings.difficulty}
 if(settings.scoring!==undefined){const rule=settings.scoring;if(!rule||Array.isArray(rule)||Object.keys(rule).some(key=>!['format','id','collisionPenaltySeconds'].includes(key))||rule.format!=='3dbox-drone-scoring-v1'||rule.id!=='elapsed-collision-v1'||!Number.isInteger(rule.collisionPenaltySeconds)||rule.collisionPenaltySeconds<0||rule.collisionPenaltySeconds>60)throw Error('计分规则无效：每次碰撞加时须为 0–60 秒的整数');result.scoring=clone(rule)}
 return result;
}
function score(course,state){
 if(!course.scoring)return null;const rule=validateOptions(course).scoring;
 if(!state||!Number.isFinite(state.elapsed)||state.elapsed<0||!Number.isSafeInteger(state.collisions)||state.collisions<0)throw Error('无效训练成绩');
 const penaltySeconds=state.collisions*rule.collisionPenaltySeconds;
 return {format:'3dbox-drone-score-v1',ruleId:rule.id,collisionPenaltySeconds:rule.collisionPenaltySeconds,rawSeconds:state.elapsed,collisions:state.collisions,penaltySeconds,adjustedSeconds:Math.round((state.elapsed+penaltySeconds)*100)/100,completed:state.status==='completed'};
}
module.exports={difficultyPresets,difficultyName,normalizeOptions,applyDifficulty,defaultScoring,validateOptions,score};
