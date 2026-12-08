'use strict';
const fs=require('node:fs');
const path=require('node:path');
const crypto=require('node:crypto');
const {DatabaseSync}=require('node:sqlite');
const Courses=require('../src/drone-training/course');
const digest=value=>crypto.createHash('sha256').update(JSON.stringify(Courses.canonical(value))).digest('hex');
const fail=(status,error)=>{throw Object.assign(Error(error),{status})};
function createCourseStore(directory){
 fs.mkdirSync(directory,{recursive:true});
 const db=new DatabaseSync(path.join(directory,'courses.sqlite3'));
 db.exec(`PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;
 CREATE TABLE IF NOT EXISTS courses(id TEXT PRIMARY KEY,name TEXT NOT NULL,revision INTEGER NOT NULL,updated_at TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS course_versions(course_id TEXT NOT NULL,version INTEGER NOT NULL,draft TEXT NOT NULL,course TEXT NOT NULL,hash TEXT NOT NULL,created_at TEXT NOT NULL,PRIMARY KEY(course_id,version),FOREIGN KEY(course_id) REFERENCES courses(id) ON DELETE CASCADE);
 CREATE TABLE IF NOT EXISTS course_requests(id TEXT PRIMARY KEY,fingerprint TEXT NOT NULL,response TEXT NOT NULL);
 `);
 function list(){return db.prepare('SELECT c.*,v.hash FROM courses c JOIN course_versions v ON v.course_id=c.id AND v.version=c.revision ORDER BY c.updated_at DESC,c.id').all().map(r=>({id:r.id,name:r.name,revision:r.revision,updatedAt:r.updated_at,courseHash:r.hash}))}
 function get(id,version){
  const current=db.prepare('SELECT revision FROM courses WHERE id=?').get(id);if(!current)fail(404,'course_not_found');
  const row=db.prepare('SELECT * FROM course_versions WHERE course_id=? AND version=?').get(id,version===undefined?current.revision:version);if(!row)fail(404,'course_version_not_found');
  return {id,version:row.version,revision:current.revision,courseHash:row.hash,createdAt:row.created_at,draft:JSON.parse(row.draft),course:JSON.parse(row.course)};
 }
 function save({requestId,draft,expectedRevision}){
  if(!/^[a-zA-Z0-9_-]{16,64}$/.test(requestId||'')||!Number.isSafeInteger(expectedRevision)||expectedRevision<0||!/^custom-[a-f0-9-]{32,40}$/.test(draft?.id||''))fail(400,'invalid_course_save');
  const fingerprint=digest({draft,expectedRevision});
  db.exec('BEGIN IMMEDIATE');
  try{
   const previous=db.prepare('SELECT * FROM course_requests WHERE id=?').get(requestId);
   if(previous){if(previous.fingerprint!==fingerprint)fail(409,'request_id_conflict');db.exec('COMMIT');return JSON.parse(previous.response)}
   const current=db.prepare('SELECT revision FROM courses WHERE id=?').get(draft.id);
   if((current?.revision||0)!==expectedRevision)fail(412,'course_revision_conflict');
   if(!current&&db.prepare('SELECT COUNT(*) AS n FROM courses').get().n>=64)fail(409,'course_limit');
   if(db.prepare('SELECT COUNT(*) AS n FROM course_versions').get().n>=512)fail(409,'course_version_limit');
   let course;try{course=Courses.compileDraft(draft,expectedRevision+1)}catch(e){fail(422,e.message)}
   const normalized=Courses.draftFromCourse(course),createdAt=new Date().toISOString(),courseHash=digest(course);
   db.prepare('INSERT INTO courses VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET name=excluded.name,revision=excluded.revision,updated_at=excluded.updated_at').run(course.id,course.name,course.version,createdAt);
   db.prepare('INSERT INTO course_versions VALUES(?,?,?,?,?,?)').run(course.id,course.version,JSON.stringify(normalized),JSON.stringify(course),courseHash,createdAt);
   const result={id:course.id,version:course.version,revision:course.version,courseHash,createdAt,draft:normalized,course};
   db.prepare('INSERT INTO course_requests VALUES(?,?,?)').run(requestId,fingerprint,JSON.stringify(result));
   db.exec('DELETE FROM course_requests WHERE rowid NOT IN (SELECT rowid FROM course_requests ORDER BY rowid DESC LIMIT 2048)');
   db.exec('COMMIT');return result;
  }catch(e){db.exec('ROLLBACK');throw e}
 }
 return {list,get,save,close(){db.close()}};
}
module.exports={createCourseStore};
