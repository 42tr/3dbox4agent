'use strict';
// Backward-compatible CLI. In-process factories are test fixtures only.
if (require.main === module) require('../../../scripts/lib/backend').execBackend('console');
else module.exports = require('../../../tests/reference/console/console-server');
