'use strict';

const validSeed = n => Number.isInteger(n) && n>=0 && n<=0xffffffff;
const trialKey = row => JSON.stringify([row.courseIndex ?? row.courseHash,row.seed,row.repeat]);

// The producer and reader enforce the same bounds before expanding an input file.
function plannedFlights(plan) {
  const {courseCount,seeds,repeats} = plan || {};
  if (!Number.isInteger(courseCount) || courseCount<1 || courseCount>32 ||
      !Array.isArray(seeds) || seeds.length<1 || seeds.length>32 ||
      !seeds.every(validSeed) || new Set(seeds).size!==seeds.length ||
      !Number.isInteger(repeats) || repeats<1 || repeats>10 ||
      courseCount*seeds.length*repeats>256) throw Error('invalid_drone_plan');
  const trials = [];
  for (let courseIndex=0; courseIndex<courseCount; courseIndex++)
    for (const seed of seeds)
      for (let repeat=0; repeat<repeats; repeat++) trials.push({courseIndex,seed,repeat});
  return trials;
}

function flightIndex(report) {
  if (report?.format!=='3dbox-drone-evaluation-v1' || !Array.isArray(report.results) ||
      report.results.length>256) throw Error('invalid_drone_report');
  const rows = new Map(), expected = new Map(), issues = [];
  const hasPlan = report.plan!==undefined;
  if (hasPlan) for (const item of plannedFlights(report.plan)) expected.set(trialKey(item),item);
  const courses = new Set(), seeds = new Set();
  let repeats = 0;
  for (const row of report.results) {
    if (!row || !validSeed(row.seed) || !Number.isInteger(row.repeat) || row.repeat<0 || row.repeat>9 ||
        !(Number.isInteger(row.courseIndex) && row.courseIndex>=0 && row.courseIndex<32 ||
          !hasPlan && row.courseIndex===undefined && typeof row.courseHash==='string' && row.courseHash))
      throw Error('invalid_drone_trial');
    const key = trialKey(row);
    if (rows.has(key)) throw Error('duplicate_drone_trial');
    rows.set(key,row);
    courses.add(row.courseIndex ?? row.courseHash);
    seeds.add(row.seed);
    repeats = Math.max(repeats,row.repeat+1);
  }
  // Legacy files cannot reveal a completely absent seed. Check the observed grid
  // for holes and use the independently recorded count if one is available.
  if (!hasPlan) {
    const indices = [...courses].filter(Number.isInteger);
    if (courses.size>32 || seeds.size>32 || courses.size*seeds.size*repeats!==rows.size ||
        (indices.length && (indices.length!==courses.size || Math.max(...indices)+1!==indices.length)))
      issues.push('invalid_trial_grid');
  }
  const {summary} = report;
  if ((hasPlan || summary!==undefined) && summary?.attempts!==(hasPlan?expected.size:rows.size))
    issues.push('attempts_mismatch');
  if (summary?.completed!==undefined && summary.completed!==report.results.filter(r=>r.completed===true).length)
    issues.push('completion_mismatch');
  return {hasPlan,rows,expected,issues};
}

module.exports = {plannedFlights,flightIndex};
