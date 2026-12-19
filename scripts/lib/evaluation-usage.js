'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const {createHash,randomUUID} = require('node:crypto');
const {setTimeout: delay} = require('node:timers/promises');

const digest = value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const fileName = data=>digest([data.trial_id,data.attempt,data.run_id])+'.json';

async function finalStatus(call,run_id) {
  let run = await call('get_run',{run_id});
  while (run.status==='stopping') {
    await delay(500);
    run = await call('get_run',{run_id});
  }
  return run.status;
}

// Only these counters belong on disk. Never persist the adapter context or credentials.
function counters(usage) {
  const {input_tokens,output_tokens,cost_usd} = usage;
  if (![input_tokens,output_tokens].every(n=>Number.isInteger(n) && n>=0 && n<=1e9) ||
      (cost_usd!=null && !(Number.isFinite(cost_usd) && cost_usd>=0 && cost_usd<=1e6)))
    throw Error('invalid_evaluation_usage');
  return {input_tokens,output_tokens,...(cost_usd==null?{}:{cost_usd})};
}

async function usageQueue({call,candidateId,batchId,usageDir,log}) {
  const dir = path.resolve(usageDir || process.env.BOX_EVALUATION_USAGE_DIR || '.3dbox/worker-usage',digest(candidateId));
  const pending = new Map();
  let files;
  try { files = await fs.readdir(dir); }
  catch (error) { if (error.code!=='ENOENT') throw error; files = []; }
  for (const file of files) {
    if (!/^[a-f0-9]{64}\.json$/.test(file)) continue;
    const record = JSON.parse(await fs.readFile(path.join(dir,file),'utf8'));
    if (record.candidate_id!==candidateId || fileName(record)!==file) throw Error('invalid_pending_usage');
    if (batchId && record.batch_id!==batchId) continue;
    const entries = pending.get(record.trial_id) || [];
    entries.push(record);
    pending.set(record.trial_id,entries);
  }

  async function save(trial,run,usage) {
    const record = {candidate_id:candidateId,batch_id:trial.batch_id,trial_id:trial.id,
      attempt:trial.attempt,run_id:run.run_id,...counters(usage)};
    await fs.mkdir(dir,{recursive:true,mode:0o700});
    const tmp = path.join(dir,randomUUID()+'.tmp');
    const file = path.join(dir,fileName(record));
    try {
      await fs.writeFile(tmp,JSON.stringify(record)+'\n',{mode:0o600,flag:'wx',flush:true});
      // Publish only a fully written record. Never replace a concurrent sender's counters.
      try { await fs.link(tmp,file); }
      catch (error) {
        if (error.code!=='EEXIST') throw error;
        const existing = JSON.parse(await fs.readFile(file,'utf8'));
        if (JSON.stringify(existing)!==JSON.stringify(record)) throw Error('pending_usage_conflict');
      }
    } finally { await fs.rm(tmp,{force:true}); }
    return record;
  }

  async function send(record) {
    const {trial_id,attempt,run_id} = record, usage = counters(record);
    const ack = await call('report_evaluation_usage',{trial_id,attempt,run_id,...usage});
    if (ack?.attempt!==attempt || ack.input_tokens!==usage.input_tokens || ack.output_tokens!==usage.output_tokens ||
        (ack.cost_usd??null)!==(usage.cost_usd??null)) throw Error('usage_not_acknowledged');
    await fs.rm(path.join(dir,fileName(record)),{force:true});
  }

  async function retire(record,reason) {
    const file = path.join(dir,fileName(record));
    await fs.rename(file,file+'.'+reason);
    log(JSON.stringify({trial_id:record.trial_id,run_id:record.run_id,usage:reason}));
  }

  async function replay(trial) {
    let finished = false;
    for (const record of pending.get(trial.id) || []) {
      if (record.batch_id!==trial.batch_id || record.attempt!==trial.attempt || record.run_id!==trial.run_id) {
        await retire(record,'superseded');
      } else if (trial.status==='running') {
        // A dropped final status read may have left a run archiving.
        const status = await finalStatus(call,trial.run_id);
        if (['starting','running'].includes(status)) await retire(record,'unfinished');
        else { await send(record); finished = true; }
      } else await send(record);
    }
    pending.delete(trial.id);
    return finished;
  }

  return {save,send,replay,retire};
}

module.exports = {usageQueue,finalStatus};
