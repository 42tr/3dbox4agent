import templates from '../../control/schemas/quick-tests.v1.json';
import {configuredScene, settingsOptions, type SceneRelease, type SettingsContext, type WorldSettings} from './world-settings';

type Template=typeof templates[keyof typeof templates];
export type TestScene={
  id:string; name:string; seed:number; physics:string; differences:string[]; next:boolean;
  template?:Template; release?:SceneRelease; custom:boolean; blocked?:string;
};
export type Park=TestScene & {template:Template};
const standard=(id:string)=>Object.prototype.hasOwnProperty.call(templates,id)
  ?templates[id as keyof typeof templates]:undefined;

const fields=[
  ['linkProfile','通信延迟'],['radioVisibility','无线遮挡'],['bandwidthProfile','带宽'],
  ['routePolicy','导航策略'],['riskPolicy','风险策略'],
] as const;

function overrides(v:WorldSettings){
  return fields.filter(([key])=>v[key]!=='default').map(([,label])=>label);
}

function customSource(id:string,scene:any,release:SceneRelease|null|undefined,differences:string[],v:WorldSettings){
  const engine=(window as any).SandboxEngine;
  const actual=JSON.stringify(scene);
  if(release&&release.world.id===id){
    // A restored project might have changed independently of the running world.
    if(JSON.stringify(engine.normalizeScene(release.world))===actual)return {custom:true,release};
    return {custom:true,blocked:'当前世界与场景版本不一致。请应用已保存的场景后再测试。'};
  }
  if(standard(id)){
    // Use the same labels for the applied and pending settings when their
    // effective worlds match. User-supplied JSON with the same ID is not enough.
    const labels=overrides(v);
    if(v.scenario===id&&labels.length&&JSON.stringify(configuredScene(engine,v,null))===actual){
      differences.push(...labels);
      return {custom:false};
    }
    const base=engine.normalizeScene(engine.getScene(id));
    const copy={...scene};
    for(const [key,label] of [['navigation','导航策略'],['riskNavigation','风险策略'],['communication','通信设置']]){
      if(JSON.stringify(base[key])===JSON.stringify(scene[key]))continue;
      differences.push(label);
      if(key in base)copy[key]=base[key];else delete copy[key];
    }
    // Importing arbitrary JSON with a built-in ID must not silently select that template.
    if(JSON.stringify(copy)===JSON.stringify(base)&&differences.length)return {custom:false};
  }
  return {custom:true};
}

export function testScene(sceneId:string,c:SettingsContext,next:boolean):TestScene {
  const v=c.values, current=next?null:c.current, differences:string[]=[];
  const readOnly=c.observer||c.imported||(!c.latest&&!!c.current);
  let id:string, name:string, seed:number, physics:string, source:{custom:boolean;release?:SceneRelease;blocked?:string};
  if(current){
    id=sceneId;name=current.name;seed=current.seed;physics=current.physicsMode;
    source=!readOnly&&current.customScene?customSource(id,current.customScene,current.release,differences,v):{custom:false};
    if(current.geometryEdited)differences.push('本轮几何编辑');
    if(current.sensorMode==='rapier')differences.push('射线传感器');
    if(current.dispatchMode?.startsWith('networked'))differences.push('通信指挥');
  }else{
    next=true;
    const custom=v.scenario==='_custom', release=custom?c.draftRelease??undefined:undefined;
    id=release?.world.id||v.scenario;
    name=custom?release?.world.name||c.customLabel||'自建场景':settingsOptions.scenario.find(([key])=>key===id)?.[1]||id;
    seed=/^\d+$/.test(v.seed)?Number(v.seed):NaN;
    physics=v.physicsMode;
    differences.push(...overrides(v));
    if(v.sensorMode==='rapier')differences.push('射线传感器');
    if(v.dispatchMode?.startsWith('networked'))differences.push('通信指挥');
    source={custom,release};
  }
  let blocked=source.blocked;
  if(readOnly)blocked='当前是只读观察或历史画面。请返回实时工作台，选择要独立测试的场景。';
  else if(!Number.isSafeInteger(seed)||seed<0||seed>4294967295)blocked='请先在场景设置里填写有效的随机种子。';
  else if(!['kinematic','rapier'].includes(physics))blocked='任务接口暂不支持当前物理模式。';
  const template=readOnly||source.custom?undefined:standard(id);
  return {id,name:template?.name||name,seed,physics,differences,next,...source,template,blocked};
}

export function sceneKey(scene:TestScene){
  return JSON.stringify([scene.id,scene.release?.id,scene.seed,scene.physics,scene.custom,scene.differences,scene.blocked]);
}

const runSteps='先把 console_url 发给我。用 box_observe 读取 coordinator 视角，按任务依赖从 candidates 中选择设备，调用 box_assign_task 派工，再用 box_submit_action 提交 execute_task，targetTick 为当前步加 1，expiresTick 为当前步加 80。用 box_advance 分段推进，每次至多 100 步，until 为 ["task_finished","failure"]，每段后重新观察。使用最新的 control_epoch，expected_revision 取最新 world_revision。每条新命令用新请求 ID，响应不明确时用相同参数和 ID 重试。';
const finish='用 box_get_run 确认终态，报告 result.success、原因和仿真步数。遇到权限或连接问题就停下并说明，不换场景，不索取长期令牌。';

export function parameters(scene:Park){
  return {scene_id:scene.id,seed:scene.seed,physics_mode:scene.physics};
}

export function prompt(scene:Park,mode:'invite'|'mcp',requestId:string,code?:string){
  // Only trusted template text, structured IDs, numeric seeds and the current origin enter a prompt.
  const {name,objective}=scene.template;
  const lead='请在 3DBox「'+name+'」做一次独立测试，'+objective.instruction+'。';
  if(mode==='mcp'){
    const input={request_id:requestId,scene_id:scene.id,objective,config:{seed:scene.seed,
      physics_mode:scene.physics,dispatch_mode:'external',execution_mode:'agent'}};
    return [lead+'使用已配置的 3DBox MCP，从第 0 步开始，先发回观察链接，再报告验收结果。',
      '先调用 box_get_capabilities('+JSON.stringify({scene_id:scene.id})+')，核对授权和场景后调用 box_create_run，参数如下。\n'+
      JSON.stringify(input)+'\n'+runSteps+'\n'+finish];
  }
  return [lead+'用一次性邀请领取任务，先发回观察链接，再自行派工并推进仿真。最后报告验收结果和步数。',
    'POST '+location.origin+'/control/runs/v1/invitations/claim\nAuthorization: Bearer '+(code||'〈复制时自动填入〉')+
    '\nContent-Type: application/json\n\n请在本机生成随机 UUID v4 作为 request_id，POST 仅含该字段的 JSON 对象，重试沿用同一个 ID。不要回显、记录或转发任何凭据，不跟随重定向。'+
    '\n只向领取地址的同一来源发送请求。核对返回的 run.scene_id 为 '+scene.id+'，种子为 '+scene.seed+'，物理模式为 '+scene.physics+'。'+
    '先发回 run.console_url，再使用返回的 access_token 和 tools_url，按 instructions 和 tools 的参数说明操作 run.run_id。不要另建运行。'+finish];
}
