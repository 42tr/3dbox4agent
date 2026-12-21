'use strict';
const path = require('node:path');

// The old World resolves its catalog relative to its own source directory.
// Use its supported option so each trial starts with a separate catalog.
function legacyWorld() {
  const {createSupervisor} = require(path.join(process.cwd(), 'packages/world/server/world-supervisor.js'));
  const server = createSupervisor({
    maxWorkers:Number(process.env.BOX_WORLD_WORKERS),
    worldOptions:{catalogPath:path.join(process.env.BOX_DATA_DIR,'world','experiment-catalog.sqlite3')},
  });
  server.listen(Number(process.env.WORLD_PORT),process.env.WORLD_BIND);
  const stop = () => {
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(1),5000).unref();
  };
  process.once('SIGINT',stop);
  process.once('SIGTERM',stop);
}

// The old launcher hardcodes four internal ports and /var/lib/3dbox.
// Preserve its own configure, readiness and shutdown code.
async function legacyLauncher() {
  const app = require(path.join(process.cwd(), 'scripts/standalone.js'));
  const ports = new Map([['8786', 'WORLD_PORT'], ['8789', 'CONTROL_PORT'], ['8790', 'BOX_RUNNER_PORT'], ['8791', 'SCENE_PORT']]);
  const relocate = str => str.replace(/127\.0\.0\.1:(8786|8789|8790|8791)\b/g,
    (_, port) => '127.0.0.1:' + process.env[ports.get(port)]);
  const env = app.configure(process.env, process.env.BOX_DATA_DIR);
  for (const name of ports.values()) env[name] = process.env[name];
  for (const key of ['WORLD_URL', 'BOX_WORLD_URL', 'CONTROL_BIND', 'BOX_CONTROL_URL', 'BOX_SCENE_URL']) {
    env[key] = relocate(env[key]);
  }
  const services = app.services(env).map(service => ({...service, url: relocate(service.url)}));
  services.find(service => service.name === 'world').command = [process.execPath,__filename,'--world'];
  return app.supervise(services, env);
}

if (process.argv[2] === '--world') legacyWorld();
else legacyLauncher().then(code => process.exit(code), error => {
  console.error(error);
  process.exit(1);
});
