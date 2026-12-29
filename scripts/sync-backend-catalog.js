'use strict';

// Snapshot historical editor presets for Cargo builds on machines without
// a JS installation. Standalone scene files are included directly by Rust.
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const engine = require('../packages/world/src/world-core');
const domain = require('../packages/world/src/industrial-park-domain');
const dir = path.resolve(__dirname, '../packages/world/scenes');
const published = ['garden-maze', 'industrial-park-v2', 'industrial-park-contention-v1', 'shore-rescue',
  'shore-echelons', 'shore-sea-state', 'shore-surface'].map(name => {
  const scene = JSON.parse(fs.readFileSync(path.join(dir, name + '.json'), 'utf8'));
  assert.deepEqual(engine.getScene(scene.id), scene);
  return scene.id;
});

function sync(name, content) {
  const file = path.join(dir, name);
  if (process.argv.includes('--write')) fs.writeFileSync(file, content);
  else assert(fs.readFileSync(file, 'utf8') === content,
    name + ' is out of sync. Regenerate with node scripts/sync-backend-catalog.js --write');
}
const ids = engine.sceneIds.filter(id => !published.includes(id));
assert.equal(new Set([...ids,...published]).size,engine.sceneIds.length);
sync('builtins.json', '[\n' + ids.map(id => JSON.stringify(engine.getScene(id))).join(',\n') + '\n]\n');
const catalogs = {};
for (const id of domain.SCENE_IDS) {
  const scene = engine.getScene(id);
  const catalog = domain.createCatalog(scene);
  const tasks = {version:1,sceneId:id,templates:domain.createIndustrialParkDomain(scene).listTaskTemplates()};
  catalogs[id] = {catalog,tasks};
}
sync('industrial-catalog.json', JSON.stringify(catalogs,null,2) + '\n');
console.log('Verified ' + engine.sceneIds.length + ' built-in scenes and ' + domain.SCENE_IDS.length + ' industrial catalogs.');
