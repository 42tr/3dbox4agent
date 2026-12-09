'use strict';
const fs=require('node:fs'),path=require('node:path'),{DatabaseSync}=require('node:sqlite');
function createManagedRunStore(directory){
 fs.mkdirSync(directory,{recursive:true});const db=new DatabaseSync(path.join(directory,'managed-runs.sqlite3'));db.exec("PRAGMA journal_mode=WAL;PRAGMA busy_timeout=5000;CREATE TABLE IF NOT EXISTS managed_runs(id TEXT PRIMARY KEY,kind TEXT NOT NULL,status TEXT NOT NULL,updated_at TEXT NOT NULL,body TEXT NOT NULL)");
 const live=new Set(['ready','running','countdown','paused','active','starting']);
 for(const row of db.prepare('SELECT body FROM managed_runs').all()){const value=JSON.parse(row.body);if(live.has(value.status))save({...value,status:'suspended',reason:'supervisor_restart'})}
 function save(value){const prior=db.prepare('SELECT body FROM managed_runs WHERE id=?').get(value.id),old=prior?JSON.parse(prior.body):{},now=new Date().toISOString(),record={...old,...value,createdAt:old.createdAt||now,updatedAt:now};db.prepare('INSERT INTO managed_runs VALUES(?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET status=excluded.status,updated_at=excluded.updated_at,body=excluded.body').run(record.id,record.kind,record.status,now,JSON.stringify(record));return record}
 return {save,get(id){const row=db.prepare('SELECT body FROM managed_runs WHERE id=?').get(id);return row?JSON.parse(row.body):null},list(){return db.prepare('SELECT body FROM managed_runs ORDER BY updated_at DESC,id DESC LIMIT 500').all().map(row=>JSON.parse(row.body))},close(){db.close()}};
}
module.exports={createManagedRunStore};
