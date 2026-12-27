'use strict';
require('./native-lifecycle-http')().catch(e=>{console.error(e);process.exitCode=1});
