'use strict';

// Negative control: wait exactly seven simulated ticks after the T+50 fault.
const {referenceAdapter} = require('../../scripts/leaderboard-worker');
module.exports = context => referenceAdapter(context, {delayTicks:7});
