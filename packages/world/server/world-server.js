'use strict';
// Backward-compatible CLI. In-process factories are test fixtures only.
if (require.main === module) require('../../../scripts/lib/backend').execBackend('world');
else module.exports = {createServer: require('../../../tests/reference/world/world-server').createServer};
