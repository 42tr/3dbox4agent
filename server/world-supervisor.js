'use strict';
// The executable is Rust. Preserve the reference factory for module-level tests.
if (require.main === module) require('../scripts/lib/backend').execBackend('world');
else module.exports = require('../packages/world/server/world-supervisor');
