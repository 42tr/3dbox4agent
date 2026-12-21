'use strict';
// In-process reference used only by tests and the legacy benchmark.
const {parentPort,workerData}=require('node:worker_threads');
const {createHash}=require('node:crypto');
const {inspectGLB}=require('@42tr/3dbox4agent-scene-core/glb');
try{const data=new Uint8Array(workerData);parentPort.postMessage({digest:createHash('sha256').update(data).digest('hex'),metadata:inspectGLB(data)})}catch(error){parentPort.postMessage({error:error.message})}
