'use strict';
const fs=require('node:fs');
function sqliteBytes(file){const size=p=>{try{return fs.statSync(p).size}catch(e){if(e.code==='ENOENT')return 0;throw e}};return size(file)+size(file+'-wal')+size(file+'-shm')}
module.exports={sqliteBytes};
