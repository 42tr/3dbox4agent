'use strict';
const {isDeepStrictEqual}=require('node:util');
// Optional local append-only journal. Hashes detect accidental corruption,
// not a malicious writer with access to the journal directory.
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto'),zlib=require('node:zlib');
const Delta=require('../src/delta');
const MAX_SEGMENT_INDEX=99999999,MAX_BYTES=64*1024*1024,MAX_STATE_BYTES=16*1024*1024,MAX_PAGE_BYTES=8*1024*1024;
const ID=/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,ZERO='0'.repeat(64);
function hash(previous,payload){return crypto.createHash('sha256').update(previous+'\n'+JSON.stringify(payload)).digest('hex')}
function canonical(value){if(Array.isArray(value))return value.map(canonical);if(value&&typeof value==='object'){const result=Object.create(null);for(const key of Object.keys(value).sort())result[key]=canonical(value[key]);return result}return value}
function worldDigest(world){return crypto.createHash('sha256').update(JSON.stringify(canonical(world))).digest('hex')}
function pathname(directory,id){if(!ID.test(id))throw Object.assign(Error('invalid_journal_id'),{status:400});return path.join(directory,id+'.jsonl')}
function journalError(code,status,cause){return Object.assign(Error(code,{cause}),{code,status})}
function ioError(cause){return ['ENOSPC','EDQUOT'].includes(cause.code)?journalError('journal_storage_full',507,cause):journalError('journal_io_error',503,cause)}
function io(fn){try{return fn()}catch(cause){throw ioError(cause)}}
function segmentPath(file,index){return file+'.'+String(index).padStart(8,'0')}
function syncDirectory(directory){
 const fd=fs.openSync(directory,'r');
 try{fs.fsyncSync(fd)}finally{fs.closeSync(fd)}
}
function writeAll(fd,buffer,position){
 let offset=0;
 while(offset<buffer.length){
  const n=fs.writeSync(fd,buffer,offset,buffer.length-offset,position+offset);
  if(n<=0)throw Error('short journal write');
  offset+=n;
 }
 fs.fsyncSync(fd);
}
// Publish a new segment only after its first complete record is durable.
// link (unlike rename) must not replace an existing segment.
function publish(directory,file,buffer){
 const temporary=file+'.tmp-'+crypto.randomUUID();
 const fd=fs.openSync(temporary,'wx',0o600);
 let linked=false;
 try{
  writeAll(fd,buffer,0);
  fs.linkSync(temporary,file);linked=true;
  fs.unlinkSync(temporary);
  syncDirectory(directory);
  return fd;
 }catch(error){
  if(linked)try{fs.unlinkSync(file);syncDirectory(directory)}catch{}
  try{fs.unlinkSync(temporary)}catch{}
  try{fs.closeSync(fd)}catch{}
  throw error;
 }
}
function encodeFrame(world,previous,revision,events){
 const full=Buffer.from(JSON.stringify(world));if(full.length>MAX_STATE_BYTES)throw journalError('snapshot_too_large',413);
 let encoding='full',raw=full,compressed=zlib.deflateRawSync(full,{level:1});
 if(previous&&revision%64!==0){const candidate=Buffer.from(JSON.stringify(Delta.diff(previous,world)));if(candidate.length<=MAX_STATE_BYTES){const packed=zlib.deflateRawSync(candidate,{level:1});if(packed.length<compressed.length){encoding='delta';raw=candidate;compressed=packed}}}
 return {type:'frame',revision,events,encoding,rawBytes:raw.length,worldHash:worldDigest(world),data:compressed.toString('base64')};
}
function create(directory,id,adminHash,metadata,initialEvents=[],options={}){
 const file=pathname(directory,id),snapshots=options.initialWorld!==undefined,segmentBytes=options.segmentBytes??MAX_BYTES;
 if(!Number.isSafeInteger(segmentBytes)||segmentBytes<1||segmentBytes>MAX_BYTES)throw journalError('invalid_journal_segment_size',400);
 io(()=>fs.mkdirSync(directory,{recursive:true,mode:0o700}));
 let fd=null,index=0,head=ZERO,bytes=0,eventCount=0,lastRevision=-1,lastWorld=null,closed=false,failure=null;
 function closeFd(){if(fd!==null){const old=fd;fd=null;io(()=>fs.closeSync(old))}}
 function write(payload){
  const next=hash(head,payload),buffer=Buffer.from(JSON.stringify({previous:head,payload,hash:next})+'\n');
  if(buffer.length>segmentBytes)throw journalError('journal_record_too_large',413);
  if(fd===null||bytes+buffer.length>segmentBytes){
   if(fd!==null){
    if(index===MAX_SEGMENT_INDEX)throw journalError('journal_segment_limit',507);
    closeFd();index++;
   }
   fd=io(()=>publish(directory,index===0?file:segmentPath(file,index),buffer));bytes=0;
  }else{
   try{io(()=>writeAll(fd,buffer,bytes))}catch(error){
    // Keep a failed append out of the readable prefix if storage permits.
    try{fs.ftruncateSync(fd,bytes);fs.fsyncSync(fd)}catch{}
    throw error;
   }
  }
  bytes+=buffer.length;head=next;
 }
 function append(revision,events,world){
  if(closed||failure)throw journalError('journal_unavailable',503,failure);
  if(!Number.isSafeInteger(revision)||revision<0||revision<lastRevision||events.some((e,i)=>e.seq!==eventCount+i+1))throw Error('journal_event_sequence');
  if(snapshots&&(!world||revision!==lastRevision+1))throw Error('journal_revision_sequence');
  if(!snapshots&&!events.length)return;
  try{write(snapshots?encodeFrame(world,lastWorld,revision,events):{type:'events',revision,events});eventCount+=events.length;lastRevision=revision;if(snapshots)lastWorld=world}catch(error){failure=error;try{closeFd()}catch{};throw error}
 }
 try{write({type:'header',version:snapshots?2:1,sessionId:id,adminHash,metadata});append(0,initialEvents,options.initialWorld)}catch(error){try{closeFd()}catch{};throw error}
 return {append,info(){return {enabled:true,healthy:!failure,eventCount,snapshots,...(failure?{error:failure.code||'journal_unavailable'}:{})}},invalidate(){failure??=journalError('journal_unavailable',503);try{closeFd()}catch{}},
  close(revision,reason){if(closed)return;try{if(!failure)write({type:'closed',revision,eventCount,reason})}catch(error){failure=error}finally{closed=true;try{closeFd()}catch(error){failure??=error}}}};
}
function readSegment(file,index){
 let fd;
 try{fd=fs.openSync(file,fs.constants.O_RDONLY|(fs.constants.O_NOFOLLOW||0)|(fs.constants.O_NONBLOCK||0))}
 catch(error){if(error.code==='ENOENT'){if(index===0)throw journalError('journal_not_found',404);throw Error('journal_corrupt')}throw ioError(error)}
 try{
  const stat=io(()=>fs.fstatSync(fd));
  if(!stat.isFile())throw Error('journal_corrupt');
  if(stat.size>MAX_BYTES)throw journalError('journal_segment_too_large',500);
  const raw=Buffer.allocUnsafe(stat.size);
  for(let offset=0;offset<raw.length;){
   const n=io(()=>fs.readSync(fd,raw,offset,raw.length-offset,offset));
   if(!n)throw Error('journal_corrupt');
   offset+=n;
  }
  return raw;
 }finally{io(()=>fs.closeSync(fd))}
}
function parse(directory,id,tokenHash,visit){
 const file=pathname(directory,id),prefix=path.basename(file)+'.';
 let names;
 try{names=fs.readdirSync(directory)}catch(error){if(error.code==='ENOENT')throw journalError('journal_not_found',404);throw ioError(error)}
 // Once a continuation is published, the preceding segment never changes.
 // Read the listed prefix, even if the writer rolls over again mid-read.
 const segments=names.filter(name=>name.startsWith(prefix)&&/^[0-9]{8}$/.test(name.slice(prefix.length))).sort();
 let head=ZERO,header=null,eventCount=0,revision=0,lastFrame=-1,footer=null,partialTail=false;
 const decoder=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true});
 for(let i=0;i<=segments.length;i++){
  if(i&&segments[i-1]!==path.basename(segmentPath(file,i)))throw Error('journal_corrupt');
  const raw=readSegment(i?segmentPath(file,i):file,i),lastNewline=raw.lastIndexOf(10);
  partialTail=lastNewline!==raw.length-1;
  if(i===0&&lastNewline<0)throw Error('journal_incomplete_header');
  if((i>0&&lastNewline<0)||((partialTail||footer)&&i<segments.length))throw Error('journal_corrupt');
  for(let start=0;start<=lastNewline;){
   const end=raw.indexOf(10,start);
   let row;try{row=JSON.parse(decoder.decode(raw.subarray(start,end)))}catch{throw Error('journal_corrupt')}
   start=end+1;
   if(!row||row.previous!==head||!row.payload||row.hash!==hash(head,row.payload))throw Error('journal_corrupt');head=row.hash;const p=row.payload;
   if(!header){
    if(p.type!=='header'||![1,2].includes(p.version)||p.sessionId!==id||typeof p.adminHash!=='string'||!/^[0-9a-f]{64}$/.test(p.adminHash))throw Error('journal_corrupt');
    const expected=Buffer.from(p.adminHash,'hex'),actual=typeof tokenHash==='string'?Buffer.from(tokenHash,'hex'):Buffer.alloc(0);
    if(typeof tokenHash!=='string'||!/^[0-9a-f]{64}$/i.test(tokenHash)||actual.length!==expected.length||!crypto.timingSafeEqual(actual,expected))throw journalError('unauthorized',401);
    header=p;continue;
   }
   if(footer)throw Error('journal_corrupt');
   if(p.type==='events'||p.type==='frame'){
    if(!Number.isSafeInteger(p.revision)||p.revision<revision||!Array.isArray(p.events)||(p.type==='events'&&!p.events.length)||(p.type==='events'&&header.version!==1)||(p.type==='frame'&&(header.version!==2||p.revision!==lastFrame+1)))throw Error('journal_corrupt');
    revision=p.revision;if(p.type==='frame')lastFrame=p.revision;
    for(const event of p.events)if(!event||event.seq!==++eventCount)throw Error('journal_corrupt');
    visit(p);
   }else if(p.type==='closed'){
    if(!Number.isSafeInteger(p.revision)||p.revision<revision||(header.version===2&&p.revision!==lastFrame)||p.eventCount!==eventCount||!['deleted','expired','server_shutdown'].includes(p.reason))throw Error('journal_corrupt');revision=p.revision;footer=p;
   }else throw Error('journal_corrupt');
  }
 }
 return {header,partialTail,eventCount,revision,lastFrame,footer};
}
function summary(id,p){return {version:p.header.version,sessionId:id,metadata:p.header.metadata,eventCount:p.eventCount,lastRecordedRevision:p.revision,closed:!!p.footer,closeReason:p.footer?.reason??null,partialTail:p.partialTail,snapshots:p.header.version===2};}
function read(directory,id,tokenHash,after,limit){
 const events=[],p=parse(directory,id,tokenHash,record=>{if(events.length<limit)for(const event of record.events)if(event.seq>after&&events.length<limit)events.push({revision:record.revision,event})});
 return {...summary(id,p),events,nextAfter:events.length&&events.at(-1).event.seq<p.eventCount?events.at(-1).event.seq:null};
}
function decodeFrame(record,previous){
 if((record.revision===0&&record.encoding!=='full')||!['full','delta'].includes(record.encoding)||!Number.isSafeInteger(record.rawBytes)||record.rawBytes<1||record.rawBytes>MAX_STATE_BYTES||typeof record.data!=='string'||record.data.length%4!==0||!/^[A-Za-z0-9+/]*={0,2}$/.test(record.data)||!/^[0-9a-f]{64}$/.test(record.worldHash))throw Error('journal_corrupt');
 let raw,value;try{raw=zlib.inflateRawSync(Buffer.from(record.data,'base64'),{maxOutputLength:MAX_STATE_BYTES});if(raw.length!==record.rawBytes)throw Error();value=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(raw));}catch{throw Error('journal_corrupt')}
 let world;try{world=record.encoding==='full'?value:Delta.apply(previous,value)}catch{throw Error('journal_corrupt')}
 if(!world||typeof world!=='object'||Array.isArray(world)||!Array.isArray(world.events)||worldDigest(world)!==record.worldHash)throw Error('journal_corrupt');
 const prior=previous?.events||[];if(world.events.length!==prior.length+record.events.length||!isDeepStrictEqual(world.events.slice(0,prior.length),prior)||!isDeepStrictEqual(world.events.slice(prior.length),record.events))throw Error('journal_corrupt');
 return world;
}
function replay(directory,id,tokenHash,after,limit,through){
 let world=null,bytes=0,pageDone=false,pageError;
 const frames=[],p=parse(directory,id,tokenHash,record=>{
  if(record.type!=='frame'||pageDone||frames.length>=limit||(through!==null&&record.revision>through))return;
  try{
   world=decodeFrame(record,world);
   if(record.revision<=after)return;
   const size=Buffer.byteLength(JSON.stringify(world));
   if(size>MAX_PAGE_BYTES)throw journalError('snapshot_page_too_large',413);
   if(frames.length&&bytes+size>MAX_PAGE_BYTES){pageDone=true;return}
   frames.push({revision:record.revision,world});bytes+=size;
  }catch(error){pageError=error;pageDone=true}
 });
 if(p.header.version!==2)throw Object.assign(Error('snapshots_not_recorded'),{status:409});
 if(p.lastFrame<0)throw Object.assign(Error('snapshot_not_available'),{status:409});
 const end=through===null?p.lastFrame:through;if(end>p.lastFrame||after>end)throw Object.assign(Error('invalid_replay_revision'),{status:400});
 if(pageError)throw pageError;
 const last=frames.length?frames.at(-1).revision:after;
 return {...summary(id,p),frames,through:end,nextAfter:last<end?last:null};
}
// Retain a segmented journal as one unit. Use its newest segment's mtime so
// a recently appended continuation cannot be removed with an old first segment.
function sweep(directory,cutoff,active=new Set()){
 const groups=new Map();
 for(const name of fs.readdirSync(directory)){
  const match=/^([0-9a-f-]{36})\.jsonl(?:\.[0-9]{8})?$/.exec(name);
  if(!match||!ID.test(match[1])||active.has(match[1]))continue;
  const files=groups.get(match[1])||[];files.push(path.join(directory,name));groups.set(match[1],files);
 }
 for(const files of groups.values()){
  try{if(files.every(file=>fs.statSync(file).mtimeMs<cutoff))for(const file of files)fs.unlinkSync(file)}catch{}
 }
}
module.exports={create,read,replay,sweep,MAX_BYTES,MAX_STATE_BYTES,MAX_PAGE_BYTES};
