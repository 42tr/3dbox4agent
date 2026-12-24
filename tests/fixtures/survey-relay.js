'use strict';
// Fault injection for local, disposable World sessions. Drop only the reply
// AFTER World has applied a command, or simulate an unavailable session.
const http=require('node:http');
const {once}=require('node:events');

async function worldRelay(origin){
  let drop,unavailable;
  const server=http.createServer((req,res)=>{
    if(unavailable&&req.url==='/sessions/'+unavailable&&req.method==='GET'){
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
      res.writeHead(upstream.statusCode,upstream.headers);
      upstream.pipe(res);
    });
    request.on('error',()=>res.destroy());
    req.pipe(request);
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  return {
    base:'http://127.0.0.1:'+server.address().port,
    loseResponse(route){drop=route},
    loseSession(id){unavailable=id},
    async close(){const done=once(server,'close');server.close();server.closeAllConnections();await done},
  };
}
module.exports={worldRelay};
