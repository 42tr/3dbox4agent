'use strict';

const fs = require('node:fs');
const {spawn} = require('node:child_process');

function readSuite(file) {
  const commands = fs.readFileSync(file,'utf8').split('\n')
    .map(line=>line.trim()).filter(line=>line && !line.startsWith('#'));
  if (!commands.length) throw Error('empty test suite');
  return commands;
}

// The public check result otherwise only names the matrix job and its exit
// code. Report the test command, without publishing any captured output.
function annotateFailure(command, env=process.env) {
  if (env.GITHUB_ACTIONS !== 'true') return;
  const message = command.replaceAll('%','%25').replaceAll('\r','%0D').replaceAll('\n','%0A');
  console.error('::error title=Failed check::'+message);
}

async function runTests(commands,{jobs=1,env=process.env,failFast=false,verbose=false}={}) {
  if (!Number.isInteger(jobs) || jobs<1 || jobs>16) throw Error('--jobs must be an integer from 1 to 16');
  if (!commands.length) throw Error('empty test suite');
  let cursor=0;
  const failures=[], started=Date.now();

  async function worker() {
    while (cursor<commands.length && !(failFast && failures.length)) {
      const index=cursor++, command=commands[index], start=Date.now();
      if (verbose) console.log('['+(index+1)+'/'+commands.length+'] '+command);
      const error = await new Promise(resolve=>{
        const child = spawn(command,{shell:true,stdio:'inherit',env});
        child.once('error',err=>resolve(err.message));
        child.once('close',(code,signal)=>resolve(code===0?null:signal || 'exit '+code));
      });
      if (error) {
        failures.push({index,command,error});
        annotateFailure(command,env);
      }
      if (verbose) console.log('  '+(error || 'passed')+' ('+((Date.now()-start)/1000).toFixed(1)+'s)');
    }
  }

  await Promise.all(Array.from({length:Math.min(jobs,commands.length)},worker));
  const seconds=((Date.now()-started)/1000).toFixed(1);
  if (!failures.length) {
    console.log(`\n${commands.length} test commands passed in ${seconds}s (${jobs} worker${jobs===1?'':'s'})`);
    return true;
  }
  console.error(`\n${failures.length} of ${cursor} test commands failed in ${seconds}s:`);
  for (const failure of failures) console.error(`  #${failure.index+1} [${failure.error}] ${failure.command}`);
  return false;
}

if (require.main===module) {
  (async()=>{
    const suite=process.argv[2];
    if (!suite) throw Error('Usage: node scripts/run-tests.js <suite-file> [--jobs N]');
    const jobsIndex=process.argv.indexOf('--jobs');
    const jobs=jobsIndex===-1?1:Number(process.argv[jobsIndex+1]);
    if (!await runTests(readSuite(suite),{jobs})) process.exitCode=1;
  })().catch(error=>{console.error(error.message);process.exitCode=2;});
}

module.exports={readSuite,runTests,annotateFailure};
