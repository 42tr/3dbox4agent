'use strict';
const fs=require('node:fs'),path=require('node:path'),zlib=require('node:zlib'),{DatabaseSync}=require('node:sqlite');
const Runtime=require('../src/drone-training/flight-runtime');
const {historyFilters,matchesHistory}=require('./drone-history-query');
const {buildLeaderboard}=require('./drone-leaderboard');
const {score}=require('../../scene-core/src/training-options');
const {sqliteBytes}=require('./storage-files');
const fail=(status,error)=>{throw Object.assign(Error(error),{status})};
const UUID=/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const RAW_LIMIT=12*1024*1024;
function createHistoryStore(directory,{maxAttempts=500,maxBytes=256*1024*1024}={}){
 fs.mkdirSync(directory,{recursive:true});const db=new DatabaseSync(path.join(directory,'history.sqlite3'));
 db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;
 CREATE TABLE IF NOT EXISTS training_attempts(id TEXT PRIMARY KEY,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,revision INTEGER NOT NULL,finalized INTEGER NOT NULL,summary TEXT NOT NULL,body BLOB NOT NULL);
 CREATE INDEX IF NOT EXISTS training_attempts_created ON training_attempts(created_at DESC,id DESC);`);
 function decode(row){try{return JSON.parse(zlib.gunzipSync(row.body,{maxOutputLength:RAW_LIMIT}).toString('utf8'))}catch{fail(422,'history_record_invalid')}}
 const describe=row=>({...JSON.parse(row.summary),id:row.id,createdAt:row.created_at,updatedAt:row.updated_at,revision:row.revision,finalized:!!row.finalized});
 function get(id){if(!UUID.test(id))fail(400,'invalid_attempt_id');const row=db.prepare('SELECT * FROM training_attempts WHERE id=?').get(id);if(!row)fail(404,'attempt_not_found');return {summary:describe(row),checkpoint:decode(row)}}
 function save({id,createdAt,checkpoint,finalized=false,reason='checkpoint'}){
  if(!UUID.test(id)||checkpoint.format!=='3dbox-drone-checkpoint-v1')fail(400,'invalid_history_record');
  const text=JSON.stringify(checkpoint);if(Buffer.byteLength(text)>RAW_LIMIT)fail(413,'history_record_too_large');const bytes=zlib.gzipSync(text,{level:1});
  const run=checkpoint.runtime,state=Runtime.snapshot(run),mode=run.commands.some(c=>c.type==='baseline'&&c.enabled)?run.commands.some(c=>c.type==='control')?'mixed':'baseline':'manual';
  const outcome=['completed','failed'].includes(state.status)?state.status:finalized?(reason==='cancelled'?'cancelled':'interrupted'):'paused';
  const summary={courseName:run.config.name,courseId:run.config.id,courseVersion:run.config.version,courseHash:checkpoint.courseHash,courseReference:checkpoint.courseReference,courseSource:checkpoint.courseSource,
   elapsed:state.elapsed,passed:state.next,total:state.progress,collisions:state.collisions,misses:state.misses,wrongDirection:state.wrongDirection,wrongOrder:state.wrongOrder,mode,outcome,reason,engineHash:checkpoint.engineHash,...(run.config.difficulty?{difficulty:run.config.difficulty}:{}),...(run.config.scoring?{score:score(run.config,state)}:{})};
  db.exec('BEGIN IMMEDIATE');
  try{
   const old=db.prepare('SELECT revision,finalized FROM training_attempts WHERE id=?').get(id);if(old?.finalized){db.exec('COMMIT');return get(id).summary}
   const totals=db.prepare('SELECT COUNT(*) AS count,COALESCE(SUM(length(body)),0) AS bytes FROM training_attempts WHERE id!=?').get(id);
   if(totals.count>=maxAttempts||totals.bytes+bytes.length>maxBytes)fail(507,'history_full');
   const now=new Date().toISOString();
   db.prepare('INSERT INTO training_attempts VALUES(?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET updated_at=excluded.updated_at,revision=excluded.revision,finalized=excluded.finalized,summary=excluded.summary,body=excluded.body').run(id,createdAt,now,(old?.revision||0)+1,Number(finalized),JSON.stringify(summary),bytes);
   db.exec('COMMIT');return get(id).summary;
  }catch(e){db.exec('ROLLBACK');throw e}
 }
 function list({before=null,limit=20,...selection}={}){
  const filters=historyFilters(selection);
  if(!Number.isInteger(limit)||limit<1||limit>50||(before!==null&&!UUID.test(before)))fail(400,'invalid_history_page');
  let cursor;if(before){cursor=db.prepare('SELECT created_at,id FROM training_attempts WHERE id=?').get(before);if(!cursor)fail(409,'history_cursor_changed')}
  // At most 500 summaries; never decompress a checkpoint just to filter a list.
  const all=db.prepare('SELECT id,created_at,updated_at,revision,finalized,summary FROM training_attempts ORDER BY created_at DESC,id DESC').all().map(describe),filtered=all.filter(row=>matchesHistory(row,filters));
  const rows=cursor?filtered.filter(r=>r.createdAt<cursor.created_at||r.createdAt===cursor.created_at&&r.id<cursor.id):filtered;
  const hasMore=rows.length>limit,items=rows.slice(0,limit);return {attempts:items,next:hasMore?items.at(-1).id:null,total:filtered.length,totalAll:all.length};
 }
 function leaderboard(options){
  const rows=db.prepare('SELECT id,created_at,updated_at,revision,finalized,summary FROM training_attempts').all().map(describe);
  return buildLeaderboard(rows,options,id=>{const c=get(id).checkpoint.runtime.config;return {drone:c.drone,timeLimitSeconds:c.timeLimitSeconds,difficulty:c.difficulty||null,scoring:c.scoring||null}});
 }
 function remove(id,revision){
  if(!UUID.test(id)||!Number.isInteger(revision)||revision<1)fail(400,'invalid_history_delete');
  const row=db.prepare('SELECT revision FROM training_attempts WHERE id=?').get(id);if(!row)return {deleted:true};
  if(row.revision!==revision)fail(412,'history_revision_conflict');const result=db.prepare('DELETE FROM training_attempts WHERE id=? AND revision=?').run(id,revision);if(!result.changes)fail(412,'history_revision_conflict');return {deleted:true};
 }
 function report(id){const value=get(id),c=value.checkpoint;return {...Runtime.checkpointReport(c.runtime,c.courseHash),engineHash:c.engineHash,courseReference:c.courseReference,courseSource:c.courseSource,...(c.runtime.config.scoring?{score:score(c.runtime.config,Runtime.snapshot(c.runtime))}:{}),history:{id,createdAt:value.summary.createdAt,outcome:value.summary.outcome,reason:value.summary.reason}}}
 function batch(records,operation){
  db.exec('BEGIN IMMEDIATE');try{
   for(const r of records){const row=db.prepare('SELECT revision FROM training_attempts WHERE id=?').get(r.id);if(!row)fail(404,'attempt_not_found');if(row.revision!==r.revision)fail(412,'history_revision_conflict')}
   const result=operation(records);db.exec('COMMIT');return result;
  }catch(e){db.exec('ROLLBACK');throw e}
 }
 function removeBatch(records){return batch(records,rows=>{for(const r of rows)db.prepare('DELETE FROM training_attempts WHERE id=?').run(r.id);return {deleted:rows.map(r=>r.id)}})}
 function exportBatch(records){return batch(records,rows=>{let size=0;const reports=rows.map(r=>{const value=report(r.id);size+=Buffer.byteLength(JSON.stringify(value));if(size>32*1024*1024)fail(413,'history_export_too_large');return value});return {format:'3dbox-drone-history-bundle-v1',exportedAt:new Date().toISOString(),reports}})}
 function usage(){const totals=db.prepare('SELECT COUNT(*) AS count,COALESCE(SUM(length(body)),0) AS bytes FROM training_attempts').get();return {...totals,maxAttempts,maxBytes,diskBytes:sqliteBytes(path.join(directory,'history.sqlite3'))}}
 return {get,save,list,leaderboard,remove,report,removeBatch,exportBatch,usage,close(){db.close()}};
}
module.exports={createHistoryStore};
