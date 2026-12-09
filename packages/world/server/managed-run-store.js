'use strict';
const fs=require('node:fs'),path=require('node:path'),{DatabaseSync}=require('node:sqlite');
const {sqliteBytes}=require('./storage-files');
const fail=(status,error)=>{throw Object.assign(Error(error),{status})};
const live=new Set(['ready','running','countdown','paused','active','starting']);
function createManagedRunStore(directory){
 fs.mkdirSync(directory,{recursive:true});const file=path.join(directory,'managed-runs.sqlite3'),db=new DatabaseSync(file);db.exec("PRAGMA journal_mode=WAL;PRAGMA busy_timeout=5000;CREATE TABLE IF NOT EXISTS managed_runs(id TEXT PRIMARY KEY,kind TEXT NOT NULL,status TEXT NOT NULL,updated_at TEXT NOT NULL,body TEXT NOT NULL);CREATE INDEX IF NOT EXISTS managed_runs_updated ON managed_runs(updated_at DESC,id DESC)");
 for(const row of db.prepare('SELECT body FROM managed_runs').all()){const value=JSON.parse(row.body);if(live.has(value.status))save({...value,status:'suspended',reason:'supervisor_restart'})}
 function save(value){const prior=db.prepare('SELECT body FROM managed_runs WHERE id=?').get(value.id),old=prior?JSON.parse(prior.body):{},now=new Date(Math.max(Date.now(),Date.parse(old.updatedAt||'')+1||0)).toISOString(),record={...old,...value,createdAt:old.createdAt||now,updatedAt:now};db.prepare('INSERT INTO managed_runs VALUES(?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET status=excluded.status,updated_at=excluded.updated_at,body=excluded.body').run(record.id,record.kind,record.status,now,JSON.stringify(record));return record}
 function page({kind='all',limit=20,before=null}={}){
  if(!['all','world','drone-training'].includes(kind)||!Number.isInteger(limit)||limit<1||limit>50)fail(400,'invalid_run_page');
  const filters=[],params=[];if(kind!=='all'){filters.push('kind=?');params.push(kind)}
  const count=db.prepare('SELECT COUNT(*) AS n FROM managed_runs'+(filters.length?' WHERE '+filters.join(' AND '):'')).get(...params).n;
  if(before!==null){let c;try{if(typeof before!=='string'||before.length>256||!/^[A-Za-z0-9_-]+$/.test(before))throw Error();c=JSON.parse(Buffer.from(before,'base64url').toString());if(Object.keys(c).length!==2||typeof c.id!=='string'||!/^[a-f0-9-]{36}$/.test(c.id)||typeof c.updatedAt!=='string'||new Date(c.updatedAt).toISOString()!==c.updatedAt)throw Error()}catch{fail(400,'invalid_run_cursor')}filters.push('(updated_at < ? OR (updated_at = ? AND id < ?))');params.push(c.updatedAt,c.updatedAt,c.id)}
  const rows=db.prepare('SELECT body FROM managed_runs'+(filters.length?' WHERE '+filters.join(' AND '):'')+' ORDER BY updated_at DESC,id DESC LIMIT ?').all(...params,limit+1).map(r=>JSON.parse(r.body)),runs=rows.slice(0,limit),last=runs.at(-1);
  return {runs,total:count,next:rows.length>limit?Buffer.from(JSON.stringify({id:last.id,updatedAt:last.updatedAt})).toString('base64url'):null,usage:{count:db.prepare('SELECT COUNT(*) AS n FROM managed_runs').get().n,diskBytes:sqliteBytes(file)}};
 }
 function prune(data,activeIds=new Set()){
  if(!data||Array.isArray(data)||Object.keys(data).some(k=>k!=='records')||!Array.isArray(data.records)||!data.records.length||data.records.length>50)fail(400,'invalid_run_cleanup');
  const ids=new Set();for(const r of data.records){if(!r||Object.keys(r).some(k=>!['id','updatedAt'].includes(k))||!/^[a-f0-9-]{36}$/.test(r.id||'')||typeof r.updatedAt!=='string'||ids.has(r.id))fail(400,'invalid_run_cleanup');ids.add(r.id)}
  db.exec('BEGIN IMMEDIATE');try{
   for(const r of data.records){const row=db.prepare('SELECT status,updated_at FROM managed_runs WHERE id=?').get(r.id);if(!row)fail(404,'managed_run_not_found');if(activeIds.has(r.id)||live.has(row.status))fail(409,'managed_run_in_use');if(row.updated_at!==r.updatedAt)fail(412,'managed_run_changed')}
   for(const r of data.records)db.prepare('DELETE FROM managed_runs WHERE id=?').run(r.id);db.exec('COMMIT');return {deleted:[...ids]};
  }catch(e){db.exec('ROLLBACK');throw e}
 }
 return {save,page,prune,get(id){const row=db.prepare('SELECT body FROM managed_runs WHERE id=?').get(id);return row?JSON.parse(row.body):null},list(){return db.prepare('SELECT body FROM managed_runs ORDER BY updated_at DESC,id DESC LIMIT 500').all().map(row=>JSON.parse(row.body))},close(){db.close()}};
}
module.exports={createManagedRunStore};
