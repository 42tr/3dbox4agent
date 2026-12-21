'use strict';
// In-process reference used only by tests and the legacy benchmark.
const http=require('node:http'),{createTrainingService}=require('./drone-training-service');
const {requestOriginError}=require('../../../packages/world/server/request-origin');
if(!process.send)throw Error('drone worker requires IPC');let server,service,timer,stopping=false;
function shutdown(){if(stopping)return;stopping=true;clearInterval(timer);service?.close();if(server){server.closeAllConnections();server.close(()=>process.exit(0))}else process.exit(0)}
function status(){if(process.connected)process.send({type:'training_status',sessions:service.inspect()},error=>{if(error)shutdown()})}
process.on('message',message=>{
 if(message?.type==='initialize'&&!server){service=createTrainingService({...message.options,maxSessions:1});server=http.createServer(async(req,res)=>{if(requestOriginError(req)){res.writeHead(403,{'content-type':'application/json'});res.end(JSON.stringify({error:'invalid_host_or_origin'}));return}if(!await service.handle(req,res,new URL(req.url,'http://localhost'))){res.writeHead(404);res.end('{}')}});server.listen(0,'127.0.0.1',()=>{process.send({type:'ready',port:server.address().port});timer=setInterval(status,250);timer.unref()})}
 if(message?.type==='managed_command'){try{const result=service.manage(message.sessionId,message.command);status();process.send({type:'managed_result',requestId:message.requestId,result})}catch(e){process.send({type:'managed_result',requestId:message.requestId,error:e.message})}}
});
process.on('disconnect',shutdown);process.on('SIGTERM',shutdown);process.on('SIGINT',shutdown);
