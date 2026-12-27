'use strict';
require('./native-lifecycle-http')({events:true}).catch(e=>{console.error(e);process.exitCode=1});
