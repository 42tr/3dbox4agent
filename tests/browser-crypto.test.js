'use strict';
const assert=require('node:assert/strict'),{createHash,webcrypto}=require('node:crypto');
const {randomUUID,sha256Hex}=require('../packages/scene-core/src/browser-crypto'),C=require('../packages/scene-core'),E=require('../src/engine');
(async()=>{
 const uuid=/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
 assert.match(randomUUID(webcrypto),uuid);
 assert.equal(randomUUID({getRandomValues:bytes=>bytes.fill(0)}),'00000000-0000-4000-8000-000000000000');
 assert.equal(randomUUID({getRandomValues:bytes=>bytes.fill(255)}),'ffffffff-ffff-4fff-bfff-ffffffffffff');
 assert.throws(()=>randomUUID({}),/安全随机标识/);
 const fallback={getRandomValues:bytes=>webcrypto.getRandomValues(bytes)},seen=new Set();for(let i=0;i<1000;i++){const id=randomUUID(fallback);assert.match(id,uuid);assert(!seen.has(id));seen.add(id)}
 assert.equal(await sha256Hex(new Uint8Array(),{}),'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
 assert.equal(await sha256Hex(new TextEncoder().encode('abc'),{}),'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
 for(const length of [0,1,55,56,63,64,65,127,128,129,1000,65536,1024*1024]){const all=new Uint8Array(length+64);for(let n=0;n<all.length;n++)all[n]=(n*29+11)&255;const data=all.subarray(32,32+length),expected=createHash('sha256').update(data).digest('hex');assert.equal(await sha256Hex(data,{}),expected,'fallback length '+length);assert.equal(await sha256Hex(data,webcrypto),expected,'native length '+length)}
 const document=C.createDocument(),native=await C.createRelease(document,E),descriptor=Object.getOwnPropertyDescriptor(globalThis,'crypto');try{Object.defineProperty(globalThis,'crypto',{value:fallback,configurable:true});assert.equal((await C.createRelease(document,E)).id,native.id,'HTTP fallback must retain immutable release identity')}finally{if(descriptor)Object.defineProperty(globalThis,'crypto',descriptor);else delete globalThis.crypto}
 console.log('Browser crypto: RFC 4122 v4 bits, secure randomness without randomUUID, SHA-256 known vectors/block boundaries/offset views/large payloads and unchanged release IDs passed');
})().catch(error=>{console.error(error);process.exitCode=1});
