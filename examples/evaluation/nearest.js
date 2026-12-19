'use strict';

// A worker receives a trial already created by Control. Replace selectAgent
// with your own function (sync or async) and register the new version separately.
const {referenceAdapter} = require('../../scripts/leaderboard-worker');
module.exports = async function nearest(context) {
  return referenceAdapter(context, {
    selectAgent(task) {
      const [x, y] = task.target;
      const distance = a => (a.x - x) ** 2 + (a.y - y) ** 2;
      return task.candidates.slice().sort((a,b) => distance(a)-distance(b) || a.id.localeCompare(b.id,'en'))[0]?.id;
    },
  });
};
