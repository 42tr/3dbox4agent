'use strict';
const {startEvaluationServer} = require('../../scripts/lib/evaluation-server');
function startFixture() {
  return startEvaluationServer({operator:'leaderboard-test-operator',password:'leaderboard-test-password'});
}
module.exports={startFixture};
