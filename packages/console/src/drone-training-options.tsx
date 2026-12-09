import React,{useEffect,useState} from 'react';
import styles from './drone-training-options.css';
import {applyDifficulty,defaultScoring,difficultyName,difficultyPresets} from '../../scene-core/src/training-options';
type Settings={difficulty?:string;scoring?:{format:string;id:string;collisionPenaltySeconds:number};drone:{radius:number;maxSpeed:number;maxAcceleration:number;maxYawRate:number};timeLimitSeconds:number;[key:string]:any};
export function DroneTrainingOptions({value,onChange,disabled=false}:{value:Settings;onChange:(next:any)=>void;disabled?:boolean}){
 const presets=difficultyPresets(),[choice,setChoice]=useState(value.difficulty&&presets.some((p:any)=>p.id===value.difficulty)?value.difficulty:'standard-v1');
 useEffect(()=>{if(presets.some((p:any)=>p.id===value.difficulty))setChoice(value.difficulty!)},[value.difficulty]);
 return <section className="dt-training-options" aria-label="难度与计分">
  <style>{styles}</style>
  <h3>难度与计分</h3>
  <fieldset disabled={disabled}>
   <label className="dt-field">难度预设<select aria-label="难度预设" value={choice} onChange={e=>setChoice(e.target.value)}>{presets.map((p:any)=><option key={p.id} value={p.id}>{p.name} · {p.timeLimitSeconds} 秒</option>)}</select></label>
   <button onClick={()=>onChange(applyDifficulty(value,choice))}>应用难度预设</button>
   <p className="dt-field-help" role="status">当前：{difficultyName(value.difficulty)} · 限速 {value.drone.maxSpeed} m/s · 加速度 {value.drone.maxAcceleration} m/s² · 偏航 {value.drone.maxYawRate} rad/s · 时限 {value.timeLimitSeconds} 秒</p>
   <p className="dt-field-help">预设保留场景、路线和机体尺寸。手动调整上述参数后改为自定义。</p>
   <label className="dt-toggle"><input type="checkbox" checked={!!value.scoring} onChange={e=>{const next={...value};if(e.target.checked)next.scoring=defaultScoring();else delete next.scoring;onChange(next)}}/>启用碰撞加时计分</label>
   {value.scoring?<>
    <label className="dt-field">每次碰撞加时 / 秒<input aria-label="每次碰撞加时 / 秒" type="number" min={0} max={60} step={1} value={value.scoring.collisionPenaltySeconds} onChange={e=>{if(Number.isFinite(e.target.valueAsNumber))onChange({...value,scoring:{...value.scoring,collisionPenaltySeconds:e.target.valueAsNumber}})}}/></label>
    <p className="dt-field-help">计时＋碰撞加时 v1：计分用时＝原用时＋碰撞次数×{value.scoring.collisionPenaltySeconds} 秒。按原时限飞行，完成后才形成成绩。</p>
   </>:<p className="dt-field-help">当前只记录原用时与碰撞数，不生成加时成绩。</p>}
   <p className="dt-field-help">规则随课程版本保存，只比较同课程版本、飞行内核和操控方式的成绩。</p>
  </fieldset>
 </section>;
}
