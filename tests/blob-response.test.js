'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const http=require('node:http');
const {createBlobResponder}=require('../packages/scene-service/src/blob-response');
const waitFor=async predicate=>{for(let i=0;i<200;i++){if(predicate())return;await new Promise(r=>setTimeout(r,10));}throw Error('condition timed out');};

test('HEAD uses metadata; GET streams; budget rejects and abort releases slot',async()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'blob-response-'));
 const file=path.join(dir,'asset.glb');fs.writeFileSync(file,Buffer.alloc(16*1024*1024,17));
 const responder=createBlobResponder({maxConcurrent:1});
 const failures=[];
 const server=http.createServer((req,res)=>responder.serve(req,res,file,'abc').catch(e=>{if(!res.destroyed)failures.push(e);res.destroy();}));
 await new Promise(r=>server.listen(0,'127.0.0.1',r));
 const url='http://127.0.0.1:'+server.address().port;
 let client;
 try {
  const original=fs.createReadStream;
  fs.createReadStream=()=>{throw Error('HEAD must not open body');};
  try {const head=await fetch(url,{method:'HEAD'});assert.equal(head.status,200);assert.equal(head.headers.get('content-length'),String(16*1024*1024));assert.equal((await head.arrayBuffer()).byteLength,0);}finally{fs.createReadStream=original;}
  const response=await new Promise((resolve,reject)=>{client=http.get(url,resolve);client.on('error',reject);});
  response.pause();
  await waitFor(()=>responder.activeDownloads===1);
  const busy=await fetch(url);assert.equal(busy.status,503);assert.equal(busy.headers.get('retry-after'),'1');assert.deepEqual(await busy.json(),{error:'asset_download_busy'});
  const head=await fetch(url,{method:'HEAD'});assert.equal(head.status,200);
  response.destroy();client.destroy();
  await waitFor(()=>responder.activeDownloads===0);
  const next=await fetch(url);assert.equal(next.status,200);const data=Buffer.from(await next.arrayBuffer());assert.equal(data.length,16*1024*1024);assert.equal(data[0],17);
  await waitFor(()=>responder.activeDownloads===0);assert.deepEqual(failures,[]);
 } finally {if(client)client.destroy();server.closeAllConnections();await new Promise(r=>server.close(r));fs.rmSync(dir,{recursive:true,force:true});}
});

test('file errors release admission and invalid budgets fail early',async()=>{
 assert.throws(()=>createBlobResponder({maxConcurrent:0}),RangeError);
 const responder=createBlobResponder({maxConcurrent:1});
 await assert.rejects(responder.serve({method:'GET'}, {}, '/nonexistent/blob.glb','hash'),{code:'ENOENT'});
 assert.equal(responder.activeDownloads,0);
});
