'use strict';
const {sha256}=require('@noble/hashes/sha256');

// getRandomValues remains available on ordinary HTTP origins, unlike randomUUID.
function randomUUID(crypto=globalThis.crypto){
 if(typeof crypto?.randomUUID==='function')return crypto.randomUUID();
 if(typeof crypto?.getRandomValues!=='function')throw Error('当前浏览器无法生成安全随机标识，请更新浏览器后重试');
 const bytes=crypto.getRandomValues(new Uint8Array(16));bytes[6]=(bytes[6]&15)|64;bytes[8]=(bytes[8]&63)|128;
 const hex=Array.from(bytes,b=>b.toString(16).padStart(2,'0')).join('');
 return [hex.slice(0,8),hex.slice(8,12),hex.slice(12,16),hex.slice(16,20),hex.slice(20)].join('-');
}

// Hash the same bytes on HTTP and HTTPS so asset and immutable release IDs agree.
async function sha256Hex(bytes,crypto=globalThis.crypto){
 const digest=typeof crypto?.subtle?.digest==='function'?new Uint8Array(await crypto.subtle.digest('SHA-256',bytes)):sha256(bytes);
 return Array.from(digest,b=>b.toString(16).padStart(2,'0')).join('');
}
function sha256HexSync(bytes){return Array.from(sha256(bytes),b=>b.toString(16).padStart(2,'0')).join('')}
module.exports={randomUUID,sha256Hex,sha256HexSync};
