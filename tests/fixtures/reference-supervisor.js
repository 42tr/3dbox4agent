'use strict';
// Baseline used exclusively by the local benchmark.
const {createSupervisor} = require('../../packages/world/server/world-supervisor');
const server = createSupervisor({maxWorkers:Number(process.env.BOX_WORLD_WORKERS || 4)});
server.listen(Number(process.env.WORLD_PORT || 0),'127.0.0.1', () => {
  process.stderr.write('World listening addr=127.0.0.1:' + server.address().port + '\n');
});
let stopping = false;
function stop() {
  if (stopping) return;
  stopping = true;
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(1),7000).unref();
}
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
