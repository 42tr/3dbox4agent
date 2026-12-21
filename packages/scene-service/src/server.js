'use strict';
// Backward-compatible CLI. In-process factories are test fixtures only.
if (require.main === module) require('../../../scripts/lib/backend').execBackend('scene');
else module.exports = require('../../../tests/reference/scene/server');
