import React,{useEffect,useState} from 'react';
import styles from './drone-training-options.css';
import {applyDifficulty,defaultScoring,difficultyName,difficultyPresets} from '../../scene-core/src/training-options';
import {sensorDefaults} from '../../scene-core/src/training-extensions';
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
   <details className="dt-advanced-options"><summary>导航、飞行与传感器</summary>
    <label className="dt-toggle"><input type="checkbox" checked={!!value.navigation} onChange={e=>{const next={...value};if(e.target.checked)next.navigation='astar-3d-v1';else delete next.navigation;onChange(next)}}/>启用绕障基准航线</label><p className="dt-field-help">按机体净空规划三维路线，并通过基准飞行检查。搜索有预算，未找到路径时会说明原因。</p>
    <label className="dt-field">飞行模型<select aria-label="飞行模型" value={value.flightModel||'kinematic-3d-v1'} onChange={e=>{const next={...value};if(e.target.value==='kinematic-3d-v1')delete next.flightModel;else next.flightModel=e.target.value;onChange(next)}}><option value="kinematic-3d-v1">运动学 · 原有模型</option><option value="multirotor-dynamics-v1">简化多旋翼动力学 v1</option></select></label><p className="dt-field-help">动力学包含重力、推力滞后、倾斜响应与阻力，参数随版本固定；不等同真实机型或飞控。</p>
    <label className="dt-toggle"><input type="checkbox" checked={!!value.sensors} onChange={e=>{const next={...value};if(e.target.checked)next.sensors=sensorDefaults();else delete next.sensors;onChange(next)}}/>启用 RGB 与深度观察</label>
    {value.sensors&&<><p className="dt-field-help">对碰撞代理与器材进行光线投射，包含遮挡；不含 GLB 贴图和装饰细节。真值与带噪感知分别返回。</p>{[['seed','随机种子',0,4294967295,1],['updateEveryTicks','采样间隔 / 步',1,100,1],['latencyTicks','观察延迟 / 步',0,100,1],['dropProbability','丢帧概率',0,.95,.05],['positionNoise','位置噪声幅度 / m',0,2,.05],['depthNoise','深度噪声幅度 / m',0,1,.01],['rgbNoise','RGB 噪声幅度',0,32,1]].map(([key,label,min,max,step])=><label className="dt-field" key={String(key)}>{String(label)}<input aria-label={String(label)} type="number" min={Number(min)} max={Number(max)} step={Number(step)} value={value.sensors[String(key)]} onChange={e=>{if(Number.isFinite(e.target.valueAsNumber))onChange({...value,sensors:{...value.sensors,[String(key)]:e.target.valueAsNumber}})}}/></label>)}</>}
   </details>
  </fieldset>
 </section>;
}
