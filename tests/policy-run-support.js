'use strict';
const assert = require('node:assert/strict');

// Reports may contain large archives and private model output. Only log counters
// and reason codes so that a missed deadline is visible in the test failure.
function describeRun(run) {
  const {status, reason, elapsedSeconds, config, metrics, decisionSummary, policySummary} = run;
  return JSON.stringify({
    status, reason, elapsedSeconds, timeoutSeconds: config.wallTimeoutSeconds,
    ticks: metrics.ticks, tickLimit: config.maxTicks, completed: metrics.completed, total: metrics.total,
    calls: policySummary?.calls, errors: policySummary?.errors,
    accepted: decisionSummary.accepted, stale: decisionSummary.stale,
    maxSubmissionAgeTicks: decisionSummary.maxSubmissionAgeTicks,
    decisionMaxAge: run.scene.communication.decisionMaxAge,
    proposalRejection: run.proposals.find(p => p.status === 'rejected')?.reason,
    worldFailure: run.events.find(e => e.kind === 'run_failed')?.reason,
  });
}

function assertCompleted(run, label) {
  assert.equal(run.status, 'completed', label + ' ' + describeRun(run));
}

module.exports = {describeRun, assertCompleted};
