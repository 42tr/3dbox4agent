'use strict';

// Reference MCP client. No access to release data, case keys, admin endpoints
// or replay logs. The same code can run in another process on another machine.
const protocol = 'survey-evaluation-v1';
const policies = ['adaptive', 'first', 'always_true', 'always_false', 'immediate', 'serial', 'serial_reverse', 'early'];

function distanceTicks(task, device) {
  return Math.ceil(Math.hypot(device.x - task.target[0], device.y - task.target[1]) / device.speed);
}
function nearest(task) {
  if (!task) return null;
  const device = task.candidates.reduce((a, b) => distanceTicks(task, a) <= distanceTicks(task, b) ? a : b);
  return {task_id:task.id, agent_id:device.id};
}

function chooseBranch(view, rule, policy) {
  if (view.decision?.state !== 'open' || policy === 'first') return nearest(view.tasks[0]);
  const actual = view.decision.sample.battery_milli_percent;
  const match = {gt:actual > rule.value, gte:actual >= rule.value, lt:actual < rule.value, lte:actual <= rule.value};
  if (!(rule.operator in match)) throw Error('Unknown comparison');
  const yes = policy === 'always_true' || (policy !== 'always_false' && match[rule.operator]);
  const task = view.tasks.find(t => t.name === (yes ? rule.if_true_name : rule.if_false_name));
  if (!task) throw Error('Required decision option is unavailable');
  return nearest(task);
}

// Match two devices to two jobs by estimated time of arrival. Delay the
// shorter trip to align work at the destinations, even after reconnecting.
function synchronized(view, pair) {
  const [a, b] = pair.map(name => view.tasks.find(t => t.name === name));
  if (a && b) {
    const options = [];
    for (const x of a.candidates) for (const y of b.candidates) {
      if (x.id === y.id) continue;
      const tx = distanceTicks(a,x), ty = distanceTicks(b,y);
      options.push({span:Math.max(tx,ty), total:tx+ty, task_id:tx >= ty ? a.id : b.id, agent_id:tx >= ty ? x.id : y.id});
    }
    options.sort((x,y) => x.span - y.span || x.total - y.total);
    if (!options.length) return null;
    const {task_id,agent_id} = options[0];
    return {task_id,agent_id};
  }
  const next = a || b;
  const moving = view.active.find(t => pair.includes(t.name));
  if (!next || !moving) return null;
  const pick = nearest(next);
  const eta = moving.assigned_tick + distanceTicks(moving, moving.origin);
  const wait = eta - view.tick - distanceTicks(next, next.candidates.find(c => c.id === pick.agent_id));
  return wait > 0 ? {wait} : pick;
}

function chooseGoal(view, rules, policy) {
  if (['serial','serial_reverse'].includes(policy) && view.active.length) return null;
  const last = view.tasks.find(t => t.name === rules.last_task_name);
  const pair = rules.overlap_names;
  const paired = pair.every(name => view.completed.some(t => t.name === name));
  if (last && (policy === 'early' || (paired && view.completed.length >= rules.min_completed - 1))) return nearest(last);
  if (policy === 'adaptive' && !paired) {
    const plan = synchronized(view, pair);
    if (plan || view.active.some(t => pair.includes(t.name))) return plan;
  }
  const held = [...view.completed,...view.active];
  const reserve = rules.last_task_name && !held.some(t => t.name === rules.last_task_name) ? 1 : 0;
  if (held.length + reserve >= rules.min_completed && pair.every(name=>held.some(t=>t.name===name))) return null;
  const zone = rules.exclusion;
  const allowed = view.tasks.filter(t => t !== last && (!zone || policy === 'first' ||
    Math.hypot(t.target[0]-zone.center[0],t.target[1]-zone.center[1]) > zone.radius));
  if (policy === 'serial_reverse') allowed.reverse();
  return nearest(allowed.find(t => pair.includes(t.name)) || allowed[0]);
}

function selectSurvey({objective,view},policy='adaptive') {
  return objective.mode === 'decision' ? chooseBranch(view,objective.rule,policy)
    : chooseGoal(view,objective.requirements,policy);
}

async function driveSurvey(call, run, policy = 'adaptive', randomUUID = () => String(globalThis.crypto.randomUUID())) {
  const custom=typeof policy==='function';
  if (run.protocol !== protocol || (!custom&&!policies.includes(policy))) throw Error('Unsupported survey protocol or policy');
  if (run.phase==='paused') run=await call('resume_run',{
    run_id:run.run_id,control_epoch:run.control_epoch,request_id:randomUUID(),
  });
  const objective = run.objective;
  while (run.status === 'running') {
    const {observation:view,world_revision,control_epoch} = await call('observe', {run_id:run.run_id,view:'coordinator'});
    const auth = {run_id:run.run_id,control_epoch};
    const required = view.active.find(t => t.action_required);
    if (required) {
      await call('submit_action', {...auth,agent_id:required.assignee,action:{
        requestId:randomUUID(),type:'execute_task',taskId:required.id,targetTick:view.tick+1,expiresTick:view.tick+100,
      }});
      continue;
    }
    const command = {...auth, request_id:randomUUID(), expected_revision:world_revision};
    const choice = custom ? await policy({objective,view}) : selectSurvey({objective,view},policy);
    if (choice?.task_id) {
      const {agent_id,task_id}=choice;
      if(!view.tasks.some(t=>t.id===task_id&&t.candidates.some(a=>a.id===agent_id)))throw Error('Invalid assignment');
      await call('assign_task',{...command,task_id,agent_id});
      continue;
    }
    if (choice!=null&&(!Number.isSafeInteger(choice.wait)||choice.wait<1)) throw Error('Expected a task or a positive wait');
    const next = await call('advance',{...command,max_ticks:Math.min(choice?.wait || 100,100)});
    if (!next.executed && next.run.status === 'running' && next.stop_reason !== 'work_available') {
      throw Error('Controller cannot resolve stop ' + next.stop_reason);
    }
    run = next.run;
  }
  return run;
}
module.exports = {protocol,policies,selectSurvey,driveSurvey};
