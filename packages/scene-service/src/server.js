'use strict';
const http=require('node:http');
const path=require('node:path');
const fs=require('node:fs/promises');
const {mkdirSync}=require('node:fs');
const {DatabaseSync}=require('node:sqlite');
const {randomUUID,timingSafeEqual}=require('node:crypto');
const {Worker}=require('node:worker_threads');
const Core=require('@42tr/3dbox4agent-scene-core');
const {MAX_ASSET_BYTES}=require('@42tr/3dbox4agent-scene-core/glb');
const {exportBundle}=require('@42tr/3dbox4agent-scene-core/bundle');
const Templates=require('@42tr/3dbox4agent-scene-core/templates');
const {exportTemplateBundle}=require('@42tr/3dbox4agent-scene-core/template-bundle');
const {createRuntime}=require('@42tr/3dbox4agent-scene-core/runtime');
const E=require('../../world/src/world-core');

const json=(res,status,data,headers={})=>{const body=JSON.stringify(data);res.writeHead(status,{'content-type':'application/json; charset=utf-8','cache-control':'no-store','x-content-type-options':'nosniff',...headers});res.end(body)};
const error=(status,message)=>Object.assign(Error(message),{status});
function secretEqual(a,b){const aa=Buffer.from(a),bb=Buffer.from(b);return aa.length===bb.length&&timingSafeEqual(aa,bb)}
async function body(req,limit){
 if(Number(req.headers['content-length'])>limit)throw error(413,'文件或请求超过大小上限');let size=0,chunks=[];
 for await(const part of req){size+=part.length;if(size>limit)throw error(413,'文件或请求超过大小上限');chunks.push(part)}return Buffer.concat(chunks);
}
function createSceneServer({dataDir=process.env.BOX_SCENE_DATA_DIR||path.resolve(__dirname,'../../../.3dbox/scenes'),token=process.env.BOX_SCENE_TOKEN||process.env.BOX_RUNNER_OPERATOR_TOKEN||''}={}){
 mkdirSync(path.join(dataDir,'blobs'),{recursive:true});const db=new DatabaseSync(path.join(dataDir,'scenes.sqlite3'));db.exec(`
 PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;
 CREATE TABLE IF NOT EXISTS scenes(id TEXT PRIMARY KEY,name TEXT NOT NULL,revision INTEGER NOT NULL,document TEXT NOT NULL,updated_at TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS assets(digest TEXT PRIMARY KEY,name TEXT NOT NULL,metadata TEXT NOT NULL,created_at TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS jobs(id TEXT PRIMARY KEY,state TEXT NOT NULL,result TEXT,error TEXT);
 CREATE TABLE IF NOT EXISTS releases(id TEXT PRIMARY KEY,scene_id TEXT NOT NULL,revision INTEGER NOT NULL,body TEXT NOT NULL,created_at TEXT NOT NULL,FOREIGN KEY(scene_id) REFERENCES scenes(id));
 CREATE TABLE IF NOT EXISTS templates(id TEXT PRIMARY KEY,name TEXT NOT NULL,body TEXT NOT NULL,created_at TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS release_pins(run_id TEXT PRIMARY KEY,release_id TEXT NOT NULL,created_at TEXT NOT NULL,FOREIGN KEY(release_id) REFERENCES releases(id));
 UPDATE jobs SET state='failed',error='服务重启，请重新上传' WHERE state='processing';
 `);
 const workers=new Set();let closed=false,uploads=0;
 const getScene=id=>{const row=db.prepare('SELECT * FROM scenes WHERE id=?').get(id);if(!row)throw error(404,'场景不存在');return row};
 const checkAssets=d=>{const metadata=new Map();for(const hash of Object.keys(d.assets)){const row=db.prepare('SELECT metadata FROM assets WHERE digest=?').get(hash);if(!row)throw error(422,'场景引用的资产尚未上传：'+d.assets[hash].name);metadata.set(hash,JSON.parse(row.metadata))}for(const entity of d.entities)if(entity.visual&&entity.visual.nodeIndex>=metadata.get(entity.assetId).nodes)throw error(422,'模型节点引用超出资产范围：'+entity.name)};
 function inspect(data){return new Promise((resolve,reject)=>{
  const worker=new Worker(path.join(__dirname,'asset-worker.js'),{workerData:new Uint8Array(data),resourceLimits:{maxOldGenerationSizeMb:128}});workers.add(worker);
  const timer=setTimeout(()=>{worker.terminate();reject(error(422,'模型处理超时，请简化后重新上传'))},30000);timer.unref();
  worker.once('message',result=>{result.error?reject(error(422,result.error)):resolve(result);worker.terminate()});worker.once('error',()=>reject(error(422,'模型处理失败，请检查文件')));worker.once('exit',code=>{clearTimeout(timer);workers.delete(worker);if(code&&!closed)reject(error(422,'模型处理已停止'))});
 })}
 async function processAsset(data,name,id){try{
  const result=await inspect(data);if(closed)return;const file=path.join(dataDir,'blobs',result.digest+'.glb'),temp=file+'.'+randomUUID()+'.tmp';await fs.writeFile(temp,data,{mode:0o600});await fs.rename(temp,file);if(closed)return;
  db.prepare('INSERT OR IGNORE INTO assets VALUES(?,?,?,?)').run(result.digest,name,JSON.stringify(result.metadata),new Date().toISOString());db.prepare("UPDATE jobs SET state='ready',result=? WHERE id=?").run(JSON.stringify({...result,name}),id);
 }catch(e){if(!closed)db.prepare("UPDATE jobs SET state='failed',error=? WHERE id=?").run(e.message,id)}finally{uploads--}}
 const server=http.createServer(async(req,res)=>{
  try{
   const url=new URL(req.url,'http://scene.local'),parts=url.pathname.split('/').filter(Boolean),method=req.method;
   if(url.pathname==='/health'&&method==='GET')return json(res,200,{ok:true,service:'scene',features:['scene-document-v1','glb-upload','scene-bundle-v2','explicit-agent-spawns']});
   if(!token||!secretEqual(req.headers.authorization||'','Bearer '+token))return json(res,401,{error:'scene_service_unauthorized'});
   if(parts[0]!=='v1')return json(res,404,{error:'not_found'});
   if(parts[1]==='capabilities'&&method==='GET')return json(res,200,{format:Core.FORMAT,formats:Core.DOCUMENT_FORMATS,compiler:Core.COMPILER,project:'default',limits:{assetBytes:MAX_ASSET_BYTES,documentBytes:2*1024*1024,obstacles:64,agents:50,tasks:100},features:['explicit-agent-spawns','object-templates-v1','scene-runtime-v1'],identityMode:'single-admin'});
   if(parts[1]==='assets'&&parts.length===2&&method==='POST'){
    if(!/^model\/gltf-binary(?:;|$)/i.test(req.headers['content-type']||''))throw error(415,'请上传 GLB 文件');if(uploads>=2)throw error(429,'同时最多处理两个模型，请稍后重试');uploads++;
    let data;try{data=await body(req,MAX_ASSET_BYTES)}catch(e){uploads--;throw e}const name=(url.searchParams.get('name')||'model.glb').slice(0,200),id=randomUUID();db.prepare("INSERT INTO jobs(id,state) VALUES(?,'processing')").run(id);processAsset(data,name,id);return json(res,202,{id,state:'processing'});
   }
   if(parts[1]==='asset-jobs'&&parts.length===3&&method==='GET'){
    const row=db.prepare('SELECT * FROM jobs WHERE id=?').get(parts[2]);if(!row)throw error(404,'导入任务不存在');return json(res,200,{id:row.id,state:row.state,...(row.result?JSON.parse(row.result):{}),...(row.error?{error:row.error}:{})});
   }
   if(parts[1]==='assets'&&method==='GET'){
    if(parts.length===2)return json(res,200,{assets:db.prepare('SELECT * FROM assets ORDER BY created_at DESC LIMIT 500').all().map(a=>({...a,metadata:JSON.parse(a.metadata)}))});
    const a=db.prepare('SELECT * FROM assets WHERE digest=?').get(parts[2]);if(!a)throw error(404,'资产不存在');return json(res,200,{...a,metadata:JSON.parse(a.metadata)});
   }
   if(parts[1]==='blobs'&&parts.length===3&&['GET','HEAD'].includes(method)){
    const hash=parts[2];if(!/^[a-f0-9]{64}$/.test(hash)||!db.prepare('SELECT digest FROM assets WHERE digest=?').get(hash))throw error(404,'资产不存在');
    const data=await fs.readFile(path.join(dataDir,'blobs',hash+'.glb'));res.writeHead(200,{'content-type':'model/gltf-binary','content-length':data.length,'cache-control':'private, max-age=31536000, immutable','etag':'"'+hash+'"','x-content-type-options':'nosniff'});return res.end(method==='HEAD'?undefined:data);
   }
   if(parts[1]==='templates'&&parts.length===2&&method==='GET')return json(res,200,{templates:db.prepare('SELECT * FROM templates ORDER BY created_at DESC,id LIMIT 500').all().map(row=>{const template=JSON.parse(row.body);return {id:row.id,name:row.name,entityCount:template.entities.length,taskCount:template.tasks.length,createdAt:row.created_at}})});
   if(parts[1]==='templates'&&parts.length===2&&method==='POST'){
    const record=await Templates.templateRecord(JSON.parse((await body(req,2*1024*1024)).toString('utf8')));checkAssets(record.template);const createdAt=new Date().toISOString(),result=db.prepare('INSERT OR IGNORE INTO templates VALUES(?,?,?,?)').run(record.id,record.template.name,JSON.stringify(record.template),createdAt);return json(res,result.changes?201:200,{...record,createdAt},{etag:'"'+record.id+'"'});
   }
   if(parts[1]==='templates'&&parts.length>=3&&method==='GET'){
    const row=db.prepare('SELECT * FROM templates WHERE id=?').get(parts[2]);if(!row)throw error(404,'对象模板不存在');const template=JSON.parse(row.body);
    if(parts.length===3)return json(res,200,{id:row.id,template,createdAt:row.created_at},{etag:'"'+row.id+'"'});
    if(parts.length===4&&parts[3]==='export'){const data=await exportTemplateBundle(template,hash=>fs.readFile(path.join(dataDir,'blobs',hash+'.glb')));res.writeHead(200,{'content-type':'application/zip','content-length':data.length,'cache-control':'no-store','content-disposition':'attachment; filename="object.3dobject"'});return res.end(data)}
   }
   if(parts[1]==='releases'&&parts.length>=3){
    const row=db.prepare('SELECT body FROM releases WHERE id=?').get(parts[2]);if(!row)throw error(404,'场景发布版本不存在');
    if(parts.length===4&&parts[3]==='runtime'&&method==='GET')return json(res,200,await createRuntime(JSON.parse(row.body)));
    if(parts[3]==='pins'){
     if(parts.length===4&&method==='GET')return json(res,200,{pins:db.prepare('SELECT run_id,created_at FROM release_pins WHERE release_id=?').all(parts[2])});
     const runId=parts[4];if(parts.length!==5||!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(runId??''))throw error(422,'运行引用 ID 无效');
     if(method==='PUT'){const current=db.prepare('SELECT release_id FROM release_pins WHERE run_id=?').get(runId);if(current&&current.release_id!==parts[2])throw error(409,'运行已引用另一场景版本');db.prepare('INSERT OR IGNORE INTO release_pins VALUES(?,?,?)').run(runId,parts[2],new Date().toISOString());return json(res,200,{runId,releaseId:parts[2]})}
     if(method==='DELETE'){db.prepare('DELETE FROM release_pins WHERE run_id=? AND release_id=?').run(runId,parts[2]);return json(res,200,{ok:true})}
    }
   }
   if(parts[1]==='scenes'&&parts.length===2&&method==='GET')return json(res,200,{scenes:db.prepare('SELECT id,name,revision,updated_at FROM scenes ORDER BY updated_at DESC LIMIT 500').all()});
   if(parts[1]==='scenes'&&parts.length===2&&method==='POST'){
    const d=Core.validateDocument(JSON.parse((await body(req,2*1024*1024)).toString('utf8')));checkAssets(d);if(db.prepare('SELECT id FROM scenes WHERE id=?').get(d.id))throw error(409,'场景 ID 已存在，请打开已有场景或另存副本');
    db.prepare('INSERT INTO scenes VALUES(?,?,1,?,?)').run(d.id,d.name,JSON.stringify(d),new Date().toISOString());return json(res,201,{id:d.id,revision:1,document:d},{etag:'"1"'});
   }
   if(parts[1]==='scenes'&&parts.length>=3){
    const row=getScene(parts[2]);
    if(parts.length===3&&method==='GET')return json(res,200,{id:row.id,revision:row.revision,document:JSON.parse(row.document)},{etag:'"'+row.revision+'"'});
    if(parts[3]==='draft'&&method==='PUT'){
     if(req.headers['if-match']!=='"'+row.revision+'"')throw error(412,'服务端草稿已变化，请另存副本或重新打开');const d=Core.validateDocument(JSON.parse((await body(req,2*1024*1024)).toString('utf8')));if(d.id!==row.id)throw error(422,'不能修改工程 ID');checkAssets(d);
     const result=db.prepare('UPDATE scenes SET name=?,document=?,revision=revision+1,updated_at=? WHERE id=? AND revision=?').run(d.name,JSON.stringify(d),new Date().toISOString(),d.id,row.revision);if(!result.changes)throw error(412,'草稿版本冲突');return json(res,200,{revision:row.revision+1},{etag:'"'+(row.revision+1)+'"'});
    }
    if(parts[3]==='validate'&&method==='POST')return json(res,200,{revision:row.revision,issues:Core.compileDocument(JSON.parse(row.document),E).issues});
    if(parts[3]==='releases'&&parts.length===4&&method==='POST'){
     const request=JSON.parse((await body(req,4096)).toString('utf8')||'{}');if(request.revision!==row.revision)throw error(412,'草稿版本变化，请先保存再发布');const d=JSON.parse(row.document);checkAssets(d);const release=await Core.createRelease(d,E);
     db.prepare('INSERT OR IGNORE INTO releases VALUES(?,?,?,?,?)').run(release.id,row.id,row.revision,JSON.stringify(release),new Date().toISOString());return json(res,201,{release,revision:row.revision});
    }
    if(parts[3]==='releases'&&method==='GET'){
     if(parts.length===4)return json(res,200,{releases:db.prepare('SELECT id,revision,created_at FROM releases WHERE scene_id=? ORDER BY created_at DESC').all(row.id)});
     const release=db.prepare('SELECT body FROM releases WHERE id=? AND scene_id=?').get(parts[4],row.id);if(!release)throw error(404,'场景版本不存在');return json(res,200,JSON.parse(release.body));
    }
    if(parts[3]==='export'&&method==='GET'){
     const release=db.prepare('SELECT body FROM releases WHERE id=? AND scene_id=?').get(url.searchParams.get('release'),row.id);if(!release)throw error(404,'请先保存可运行版本');const bundle=await exportBundle(JSON.parse(release.body),hash=>fs.readFile(path.join(dataDir,'blobs',hash+'.glb')));res.writeHead(200,{'content-type':'application/zip','content-length':bundle.length,'cache-control':'no-store','content-disposition':'attachment; filename="scene.3dbox"'});return res.end(bundle);
    }
   }
   json(res,404,{error:'not_found'});
  }catch(e){if(!res.headersSent){const status=e.status||(e instanceof SyntaxError?400:0)||(/JSON|工程|场景|对象|设备|资产|任务|模板|模型|world|spawn/.test(e.message)?422:500);json(res,status,{error:status<500?e.message:'请求处理失败',...(e.issues?{issues:e.issues}:{})})}else res.destroy()}
 });
 server.requestTimeout=60000;server.headersTimeout=15000;server.on('close',()=>{closed=true;for(const w of workers)w.terminate();db.close()});return server;
}
if(require.main===module){const server=createSceneServer();server.listen(Number(process.env.SCENE_PORT||8791),process.env.SCENE_BIND||'127.0.0.1',()=>console.log('Scene service listening on '+server.address().port));}
module.exports={createSceneServer};
