'use strict';
// Fault injection for local, disposable World sessions. Drop only the reply
// AFTER World has applied a command, or simulate an unavailable session.
const http=require('node:http');
const {once}=require('node:events');

async function worldRelay(origin){
  let drop,unavailable,hold,rejection;
  const server=http.createServer((req,res)=>{
    if(rejection&&req.method===rejection.method&&req.url.split('?')[0].endsWith(rejection.route)&&rejection.remaining>0){
      req.resume();
      rejection.remaining--;
      res.writeHead(rejection.status,{'content-type':'application/json'});
      res.end(JSON.stringify({error:rejection.code}));
      return;
    }
    if(unavailable&&req.url.split('?')[0]==='/sessions/'+unavailable&&req.method==='GET'){
      res.writeHead(404,{'content-type':'application/json'});
      res.end(JSON.stringify({error:'session_not_found'}));
      return;
    }
    const request=http.request(origin+req.url,{method:req.method,headers:{...req.headers,host:new URL(origin).host}},upstream=>{
      if(drop&&req.method==='POST'&&req.url.endsWith(drop)&&upstream.statusCode<300){
        drop=null;
        upstream.resume();
        upstream.once('end',()=>res.destroy());
        return;
      }
      const send=()=>{
        if(res.destroyed){upstream.resume();return}
        res.writeHead(upstream.statusCode,upstream.headers);
        upstream.pipe(res);
      };
      if(hold&&req.method==='POST'&&req.url.endsWith(hold.route)&&upstream.statusCode<300){
        const pending=hold;
        hold=null;
        pending.arrive();
        pending.wait.then(send);
      }else send();
    });
    request.on('error',()=>res.destroy());
    req.pipe(request);
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  return {
    base:'http://127.0.0.1:'+server.address().port,
    holdResponse(route){
      let arrive,release;
      const received=new Promise(resolve=>{arrive=resolve});
      const wait=new Promise(resolve=>{release=resolve});
      hold={route,arrive,wait};
      return {received,release};
    },
    reject(route,status,code,remaining=1,method='POST'){
      rejection={route,status,code,remaining,method};
      return rejection;
    },
    loseResponse(route){drop=route},
    loseSession(id){unavailable=id},
    async close(){const done=once(server,'close');server.close();server.closeAllConnections();await done},
  };
}
module.exports={worldRelay};
