'use strict';

// A disposable authoring and MCP exercise. It never uses the current
// deployment or sends its operator token to either controller.
const {parseArgs}=require('node:util');
const {createHash,randomUUID}=require('node:crypto');
const fs=require('node:fs/promises');
const path=require('node:path');
const {startEvaluationServer}=require('./lib/evaluation-server');
const {executeAgent}=require('./lib/local-comparison');
const {protocol,prepare,publish,batch,register}=require('./lib/survey-examples');
const {policies}=require('../packages/control/src/survey-agent');
const {compareSurvey,firstDifference,surveyMarkdown}=require('../packages/control/src/survey-report');

function parse(args){
  const string={type:'string'};
  const {values:v}=parseArgs({args,options:{example:string,scene:string,draft:string,baseline:string,candidate:string,
    repetitions:string,timeout:string,out:string,summary:{type:'boolean'},help:{type:'boolean'}}});
  if(v.help)return v;
  if(Object.values(v).some(x=>typeof x==='string'&&!x.trim()))throw Error('参数不能为空。');
  if(v.example&&!['courtyard','warehouse','routes'].includes(v.example))throw Error('未知样题。');
  if(!!v.scene!==!!v.draft||(v.scene&&v.example))throw Error('选择一个 --example，或同时指定 --scene 和 --draft。');
  const project=v.scene?{scene:v.scene,draft:v.draft}:v.example||'courtyard';
  const repetitions=Number(v.repetitions??1),timeout=Number(v.timeout??600);
  if(!Number.isInteger(repetitions)||repetitions<1||repetitions>5||!Number.isInteger(timeout)||timeout<1||timeout>3600)
    throw Error('重复次数为 1 至 5 次，总时限为 1 至 3600 秒。');
  const out=path.resolve(v.out||'.3dbox/survey/'+Date.now());
  return {project,baseline:v.baseline,candidate:v.candidate||'adaptive',repetitions,timeout,out,summary:v.summary};
}

async function controller(f,input,name,signal){
  const builtin=policies.includes(input);
  const file=builtin?require.resolve('../packages/control/src/survey-agent'):require.resolve(path.resolve(input));
  const digest=createHash('sha256').update(await fs.readFile(file,{signal})).digest('hex');
  const settings={evaluation_protocol:protocol,adapter_sha256:digest,...(builtin?{policy:input}:{})};
  const version=(builtin?input:'local')+'-'+digest.slice(0,10);
  const agent=await register(f,name,settings,version,!builtin);
  return {...agent,file:builtin?undefined:file,digest};
}

async function practice({project,baseline,candidate,repetitions,out,summary},signal) {
  signal.throwIfAborted();
  const server=await startEvaluationServer({includeScene:true,signal});
  const save=async(relative,body)=>{
    const target=path.join(out,relative);
    await fs.mkdir(path.dirname(target),{recursive:true,mode:0o700});
    const temp=target+'.'+randomUUID()+'.tmp';
    try {
      await fs.writeFile(temp,typeof body==='string'?body:JSON.stringify(body,null,2)+'\n',
        {signal,mode:0o600,flag:'wx'});
      await fs.rename(temp,target);
    }finally{await fs.rm(temp,{force:true})}
  };
  try{
    const f={...server,signal};
    await f.request('/evaluations/v1/access',f.operator,{publish:true,claim:true,reports:true});
    const {draft}=await prepare(f,project);
    const {published,check,result}=await publish(f,draft);
    const reference=baseline||(draft.goals?.overlap_pair?.length?'immediate':'first');
    const agents=[await controller(f,reference,'基线',signal),await controller(f,candidate,'待测',signal)];
    const scheduled=await batch(f,published,agents,repetitions);
    const env=Object.fromEntries(Object.entries(process.env).filter(([k])=>!/^(BOX_|WORLD_|CONTROL_|SCENE_|CONSOLE_)/.test(k)));
    for(const {file,candidate,owner} of agents){
      await executeAgent({file,token:owner.token,endpoint:f.controlBase+'/mcp/control',candidateId:candidate.id,
        batchId:scheduled.id,usageDir:path.join(f.dir,'usage'),quietProgress:summary},signal,env);
    }
    const board=await f.request('/leaderboard/v1/batches/'+scheduled.id);
    const report=compareSurvey(board,...agents.map(a=>a.candidate.id));
    report.practice=true;
    report.baseline.adapter_sha256=agents[0].digest;
    report.candidate.adapter_sha256=agents[1].digest;
    report.calibration='calibration.private.json';
    await save(report.calibration,{draft,changes:check.changes,objective:check.objective,digest:check.digest,
      evaluator_sha256:check.evaluator_sha256,runtime_digest:result.runtime_digest,results:result.results});
    for(const pair of report.cases){
      const records=[];
      for(const row of [pair.baseline,pair.candidate]){
        if(!row?.run_id){records.push(null);continue;}
        const id=row.run_id;
        if(!/^[a-f0-9-]{36}$/.test(id))throw Error('invalid_run_id');
        const proof=await f.request('/evaluations/v1/runs/'+id+'/evidence');
        records.push(proof);
        row.evidence='evidence/'+id+'.private.json';
        await save(row.evidence,proof);
        if(row.archive_status==='ready'){
          const archive=await f.request('/runs/v1/runs/'+id+'/report');
          row.href='replays/'+id+'.json';
          await save(row.href,archive);
        }else row.href=null;
      }
      pair.first_difference=firstDifference(...records);
    }
    await save('comparison.json',report);
    await save('comparison.md',surveyMarkdown(report));
    return report;
  }finally{await server.close()}
}

function summaryText(report,out){
  const lines=['','3DBox · '+report.suite_name, ''];
  for(const pair of report.cases){
    lines.push(pair.case_id+' · repeat '+pair.repeat);
    if(pair.issues.length){
      lines.push('  Incomplete: '+pair.issues.join(', '));
      continue;
    }
    for(const side of ['baseline','candidate']){
      const row=pair[side];
      const name=report[side].agent_version.replace(/-[0-9a-f]{10}$/,'');
      const overlap=row.conditions.find(condition=>condition.code==='overlap');
      const values=[side+' ('+name+')', row.verdict, 'end tick '+(row.tick??'—')];
      if(overlap)values.push('overlap '+(overlap.actual??'—')+' ticks (minimum '+(overlap.expected??'—')+')');
      lines.push('  '+values.join('  ·  '));
    }
  }
  lines.push('', 'Report: '+path.join(out,'comparison.md'), 'Replays: '+path.join(out,'replays'));
  return lines.join('\n');
}

async function main(args){
  const options=parse(args);
  if(options.help){
    console.log('npm run eval:survey -- [--example courtyard|warehouse|routes | --scene FILE.3dbox --draft FILE.draft.json] [--baseline POLICY_OR_FILE] [--candidate POLICY_OR_FILE] [--repetitions 1..5] [--timeout 1..3600] [--out DIR] [--summary]');
    console.log('参考策略有 '+policies.join('、')+'。仅加载可信的本地适配器。');
    return 0;
  }
  const stop=new AbortController();
  const interrupt=()=>stop.abort(Error('练习已停止。'));
  process.once('SIGINT',interrupt);process.once('SIGTERM',interrupt);
  try {
    if(options.summary)console.error('Running two policies on temporary local services…');
    const report=await practice(options,AbortSignal.any([stop.signal,AbortSignal.timeout(options.timeout*1000)]));
    if(options.summary)console.log(summaryText(report,options.out));
    else console.log(JSON.stringify({practice:true,status:report.status,summary:report.summary,
      metrics:report.metrics,out:options.out}));
    return report.status==='incomplete'?2:0;
  }finally{
    process.off('SIGINT',interrupt);process.off('SIGTERM',interrupt);
  }
}
if(require.main===module)main(process.argv.slice(2)).then(v=>{process.exitCode=v})
  .catch(error=>{console.error(error.message);process.exitCode=2;});
module.exports={parse,practice,summaryText};
