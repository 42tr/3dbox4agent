'use strict';
// The original kinematic integrator stays byte-identical for old checkpoints.
const R=require('./runtime'),N=require('./navigation'),D=require('./dynamics');
function step(run){
 if(run.state.status!=='running')return R.step(run);
 if(run.config.flightModel){const input=run.state.baseline?(run.config.navigation?N.plannedInput(run):N.waypointInput(run)):(run.state.tick+1-run.controlAt<=8?run.input:D.zero());return D.stepDynamics(run,input)}
 if(run.state.baseline&&run.config.navigation){const input=N.plannedInput(run);run.state.baseline=false;run.input=input;run.controlAt=run.state.tick;try{const value=R.step(run);value.baseline=true;return value}finally{run.state.baseline=true;if(run.frames.length)run.frames.at(-1).baseline=true}}
 return R.step(run);
}
function command(run,cmd,now){const result=R.command(run,cmd,now);if(cmd.type==='reset'){delete run.route;delete run.sensorCache;run.observationStats=null}return result}
function snapshot(run){const value=R.snapshot(run);if(value.attitude)value.attitude={...value.attitude};return value}
function report(run,hash){return {...R.report(run,hash),result:snapshot(run),observationCost:run.observationStats||null,physics:run.config.flightModel||'kinematic-3d-v1',...(run.config.flightModel?{dynamicsProfile:D.PROFILE}:{})}}
function checkpointReport(saved,hash){return {...R.checkpointReport(saved,hash),observationCost:saved.observationStats||null,physics:saved.config.flightModel||'kinematic-3d-v1',...(saved.config.flightModel?{dynamicsProfile:D.PROFILE}:{})}}
function validateReport(value){if(value?.physics==='multirotor-dynamics-v1'){if(value.course?.flightModel!==value.physics)throw Error('invalid_training_report');R.validateReport({...value,physics:'kinematic-3d-v1'});return value}return R.validateReport(value)}
function recover(saved){if(saved?.state?.attitude){const a=saved.state.attitude;if(Object.values(a).some(n=>typeof n!=='number'||!Number.isFinite(n)||Math.abs(n)>100))throw Error('invalid_training_checkpoint')}if(saved?.state?.navigationIndex!==undefined&&(!Number.isInteger(saved.state.navigationIndex)||saved.state.navigationIndex<0||saved.state.navigationIndex>10000))throw Error('invalid_training_checkpoint');const run=R.recover(saved);run.observationStats=saved.observationStats||null;return run}
module.exports={...R,command,snapshot,step,report,checkpointReport,validateReport,recover,checkpoint(run){return {...R.checkpoint(run),observationStats:run.observationStats||null}}};
