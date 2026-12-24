'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const {parseArgs} = require('node:util');
const {FORMAT,compareBoard,compareFlights,markdown:originalMarkdown} = require('../packages/control/src/evaluation-report');
const {compareSurvey,surveyMarkdown} = require('../packages/control/src/survey-report');
const markdown=report=>report.domain==='survey'?surveyMarkdown(report):originalMarkdown(report);
const {demoComparison} = require('./lib/demo-comparison');

function parse(args) {
  const flag = {type:'boolean'}, string = {type:'string'};
  const {values} = parseArgs({args,options:{local:flag,demo:flag,batch:string,flights:flag,
    baseline:string,candidate:string,suite:string,manifest:string,repetitions:string,
    out:string,timeout:string,gate:flag,help:flag,survey:flag}});
  if (values.help) return values;
  if (values.survey && !values.batch) throw Error('--survey requires --batch');
  for (const [name,value] of Object.entries(values)) {
    if (typeof value === 'string' && !value.trim()) throw Error('--'+name+' cannot be blank');
  }
  if ([values.local,values.demo,values.batch,values.flights].filter(Boolean).length !== 1)
    throw Error('Choose one of --local, --demo, --batch ID or --flights');
  if ((values.flights || values.batch) && (!values.baseline || !values.candidate))
    throw Error('Set --baseline and --candidate');
  if (!values.local && (values.manifest || values.suite || values.repetitions)) throw Error('Local suite options require --local');
  if (values.suite && values.manifest) throw Error('Choose --suite or --manifest');
  if (values.demo && (values.gate || values.baseline || values.candidate)) throw Error('Demo controllers are fixed and unranked');
  if (values.batch && !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(values.batch)) throw Error('Invalid batch ID');
  const repetitions = Number(values.repetitions ?? 1), timeout = Number(values.timeout ?? 600);
  if (!Number.isInteger(repetitions) || repetitions<1 || repetitions>5 ||
      !Number.isInteger(timeout) || timeout<1 || timeout>3600) throw Error('Invalid repetitions (1–5) or timeout (1–3600s)');
  return {...values, repetitions, timeout, suite:values.suite || 'transport-interruption-v2',
    out:path.resolve(values.out || '.3dbox/comparison')};
}

function http(value) {
  const url = new URL(value);
  if (!['http:','https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash)
    throw Error('Invalid HTTP endpoint');
  return url.href.replace(/\/$/,'');
}

async function evaluate(options,signal) {
  if (options.local) return require('./lib/local-comparison').localComparison({...options,signal});
  if (options.flights) {
    const read = async file => JSON.parse(await fs.readFile(file,{encoding:'utf8',signal}));
    return compareFlights(await read(options.baseline),await read(options.candidate));
  }
  const control = http(process.env.BOX_CONTROL_URL || 'http://127.0.0.1:8789');
  const endpoint = options.demo ? http(process.env.BOX_MCP_URL || control+'/mcp/control') : control;
  const api = new URL(endpoint);
  const proxy = api.pathname === (options.demo ? '/control/mcp/control' : '/control');
  const consoleBase = http(process.env.BOX_CONSOLE_URL || (proxy ? api.origin : 'http://127.0.0.1:8780'))+'/';
  if (options.demo) {
    const token = process.env.BOX_CONTROL_TOKEN;
    if (!token) throw Object.assign(Error('Set BOX_CONTROL_TOKEN to an Agent integration token'),{code:'missing_integration_token'});
    return demoComparison({endpoint,token,consoleBase,signal});
  }
  if (options.survey) {
    const token=process.env.BOX_RUNNER_OPERATOR_TOKEN;
    if (!token || proxy || (api.protocol!=='https:' && !['127.0.0.1','localhost','[::1]'].includes(api.hostname)))
      throw Error('Private comparison requires a direct local or HTTPS Control URL and BOX_RUNNER_OPERATOR_TOKEN');
    const response=await fetch(control+'/leaderboard/v1/batches/'+options.batch,
      {signal,redirect:'error',headers:{authorization:'Bearer '+token}});
    if (!response.ok) throw Object.assign(Error('Board HTTP '+response.status),{status:response.status});
    return compareSurvey(await response.json(),options.baseline,options.candidate,consoleBase);
  }
  const response = await fetch(control+'/leaderboard/v1/public/batches/'+options.batch,{signal,redirect:'error'});
  if (!response.ok) throw Object.assign(Error('Board HTTP '+response.status),{status:response.status});
  return compareBoard(await response.json(),options.baseline,options.candidate,consoleBase);
}

function exitCode(report, gate) {
  if (report.status==='error' || report.status==='incomplete') return 2;
  // Model measurements are descriptive, even when a caller requests gating.
  const model = [report.baseline,report.candidate].some(c=>c.provider && (c.provider!=='builtin'||c.model!=='none'));
  return gate && !model && report.status==='regression' ? 1 : 0;
}
function errorCode(error, signal) {
  if (signal.aborted) return 'comparison_timeout';
  if (error.status===401 || error.status===403) return 'permission_denied';
  if (error instanceof SyntaxError) return 'invalid_json';
  if (Number.isInteger(error.status) && error.status>=500) return 'control_http_'+error.status;
  const code = error.cause?.code || error.code || error.message;
  if (/^[a-z][a-z0-9]*(_[a-z0-9]+)+$/i.test(code) || ['ENOENT','ECONNREFUSED','ENOTFOUND','ETIMEDOUT'].includes(code)) return code;
  return Number.isInteger(error.status) ? 'control_http_'+error.status : 'evaluation_unavailable';
}
async function main(args) {
  const options = parse(args);
  if (options.help) {
    console.log('npm run eval:compare -- (--local [--suite ID | --manifest FILE] [--repetitions 1..5] | --demo | --batch ID [--survey] | --flights) [--baseline PATH_OR_ID --candidate PATH_OR_ID] [--out DIR] [--timeout 1..3600] [--gate]');
    return 0;
  }
  await fs.mkdir(options.out,{recursive:true});
  const stop = new AbortController();
  const interrupt = ()=>stop.abort(Error('comparison_interrupted'));
  const signal = AbortSignal.any([stop.signal,AbortSignal.timeout(options.timeout*1000)]);
  if (options.demo) {
    process.once('SIGINT',interrupt);
    process.once('SIGTERM',interrupt);
  }
  let report;
  try { report = await evaluate(options,signal); }
  catch (error) {
    console.error(error.message);
    report = {format:FORMAT,status:'error',error:stop.signal.aborted?'comparison_interrupted':errorCode(error,signal)};
    if (error.cleanup) report.cleanup = error.cleanup;
  } finally {
    process.off('SIGINT',interrupt);
    process.off('SIGTERM',interrupt);
  }
  const code = exitCode(report,options.gate);
  report.timeout_seconds = options.timeout;
  report.exit_code = code;
  const save = (name,body)=>fs.writeFile(path.join(options.out,name),body,{mode:0o600});
  await save('comparison.json',JSON.stringify(report,null,2)+'\n');
  await save('comparison.md',markdown(report));
  console.log(JSON.stringify({status:report.status,summary:report.summary,error:report.error,out:options.out,exit_code:code}));
  return code;
}
if (require.main === module) main(process.argv.slice(2)).then(code=>{process.exitCode=code;})
  .catch(e=>{console.error(e.message);process.exitCode=2;});
module.exports = {main,parse,exitCode,markdown};
