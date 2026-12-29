'use strict';

// A single decision to change: how long should the nearer rover wait?
// Use with --example warehouse. Only the public coordinator view is needed.
const {driveSurvey, protocol, selectSurvey} = require('../../packages/control/src/survey-agent');

function choose({objective, view}, delay) {
  // The west scan is the longer trip. Once it has been dispatched, hold
  // the east scan until the requested time, even if the worker reconnects.
  const west = view.active.find(job => job.id === 'scan-w');
  if (west && view.tasks.some(job => job.id === 'scan-e')) {
    const remaining = west.assigned_tick + delay - view.tick;
    if (remaining > 0) return {wait: remaining};
  }
  // The reference policy picks the nearest rover and waits for both scans
  // to finish before dispatching the final check at the loading dock.
  return selectSurvey({objective, view}, 'immediate');
}

async function warehouse({call, run, candidate}) {
  const delay = candidate?.settings?.delay ?? 6;
  if (!Number.isInteger(delay) || delay < 0 || delay > 12) throw Error('Expected a delay of 0–12 ticks.');
  await driveSurvey(call, run, state => choose(state, delay));
  return {input_tokens: 0, output_tokens: 0, cost_usd: 0};
}

warehouse.supportedProtocols = [protocol];
module.exports = warehouse;
