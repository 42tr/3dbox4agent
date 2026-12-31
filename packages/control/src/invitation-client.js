'use strict';
// Single-file Node.js 20+ client. Keep credentials in the parent process.
// For JSON Lines usage, send secrets on a private pipe, never as arguments.
const {randomUUID} = require('node:crypto');
const {setTimeout:delay} = require('node:timers/promises');

const path = '/control/runs/v1/invitations/';
const fail = code => Object.assign(new Error(code),{code});
const safe = code => /^[a-z_]{1,48}$/.test(code||'') ? code : 'request_failed';

async function connect({origin,code,request_id=randomUUID()}) {
  let url;
  try { url = new URL(origin); } catch { throw fail('invalid_origin'); }
  if (url.origin!==origin || (url.protocol!=='https:' &&
    !(url.protocol==='http:' && ['localhost','127.0.0.1','[::1]'].includes(url.hostname)))) throw fail('invalid_origin');
  const root = origin+path;
  async function post(route,token,input) {
    const body = JSON.stringify(input); // Preserve the exact request on retries.
    let retryAfter = 0;
    for (let i=0;i<4;i++) {
      if (i) await delay(Math.max(retryAfter,300*2**(i-1)));
      retryAfter = 0;
      let response,data;
      try {
        response = await fetch(root+route,{method:'POST',redirect:'error',signal:AbortSignal.timeout(15000),
          headers:{authorization:'Bearer '+token,'content-type':'application/json'},body});
        const seconds = response.headers.get('retry-after');
        if (/^[0-9]{1,3}$/.test(seconds)) retryAfter = 1000*Math.min(5,Number(seconds));
        data = await response.json();
      } catch {
        if (response && !response.ok && response.status<500 && ![408,429].includes(response.status))
          throw fail('request_failed');
        continue;
      }
      if (response.ok && data && typeof data==='object') return data;
      if (![408,429,500,502,503,504].includes(response.status)) throw fail(safe(data?.code));
      if (i===3) throw fail(safe(data?.code||'outcome_unknown'));
    }
    throw fail('outcome_unknown');
  }
  const grant = await post('claim',code,{request_id});
  if (grant.tools_url!==root+'tools/' || !grant.run?.run_id || !grant.access_token) throw fail('invalid_grant');
  const {run_id} = grant.run;
  const tools = grant.tools.map(t=>t.name);
  const state = {control_epoch:grant.run.control_epoch,world_revision:grant.run.world_revision};
  async function call(name,args={}) {
    const tool = name.startsWith('box_') ? name : 'box_'+name;
    if (!tools.includes(tool)) throw fail('unknown_tool');
    if (args.run_id!==undefined && args.run_id!==run_id) throw fail('wrong_run');
    const body = {...args,run_id};
    if (!['box_get_run','box_observe'].includes(tool)) {
      body.control_epoch ??= state.control_epoch;
      if (tool!=='box_submit_action') body.expected_revision ??= state.world_revision;
      if (['box_step','box_submit_action'].includes(tool)) {
        body.action = {...args.action};
        body.action.requestId ??= randomUUID();
      } else body.request_id ??= randomUUID();
    }
    const result = await post('tools/'+tool,grant.access_token,body);
    if (result.run_id!==run_id) throw fail('wrong_run');
    state.control_epoch = Math.max(state.control_epoch,result.control_epoch);
    state.world_revision = Math.max(state.world_revision,result.world_revision);
    return result;
  }
  async function recover() {
    let run = await call('get_run');
    if (run.status==='running' && run.phase!=='paused' && run.recovery) {
      await call(run.recovery.tool,run.recovery.input);
      run = await call('get_run');
    }
    return run;
  }
  return {run:grant.run,tools,instructions:grant.instructions,call,recover};
}
module.exports = {connect};

if (require.main===module) (async()=>{
  const input = require('node:readline').createInterface({input:process.stdin,terminal:false});
  let client;
  for await (const line of input) {
    try {
      const request = JSON.parse(line);
      if (!client) {
        client = await connect(request);
        const {run,tools,instructions} = client;
        console.log(JSON.stringify({run,tools,instructions}));
      } else {
        const result = request.tool==='recover' ? await client.recover() : await client.call(request.tool,request.input);
        console.log(JSON.stringify(result));
      }
    } catch (error) {
      console.log(JSON.stringify({error:safe(error.code)}));
    }
  }
})();
