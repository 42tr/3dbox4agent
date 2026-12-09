'use strict';
const {randomUUID}=require('node:crypto');
function origin(value){const u=new URL(value);if(!['http:','https:'].includes(u.protocol)||u.username||u.password||u.pathname!=='/'||u.search||u.hash)throw Error('baseUrl must be an HTTP(S) origin');return u.origin}
class DroneClient{
 #base;#token;#sequence=-1;#queue=Promise.resolve();
 constructor({baseUrl='http://127.0.0.1:8789',sessionId,token,state,clock='manual'}){if(!/^[a-f0-9-]{36}$/.test(sessionId||'')||!/^[A-Za-z0-9_-]{43}$/.test(token||''))throw Error('invalid drone session credentials');this.#base=origin(baseUrl);this.#token=token;this.sessionId=sessionId;this.episode=state?.episode||1;this.clock=clock;this.state=state}
 static async create({baseUrl='http://127.0.0.1:8789',operatorToken,...configuration}){const base=origin(baseUrl),payload={...configuration,clock:configuration.clock||'manual',creationKey:configuration.creationKey||randomUUID().replace(/-/g,'')};const value=await send(base+'/training/v1/sessions',operatorToken,'POST',payload);return {client:new DroneClient({baseUrl:base,...value}),session:value}}
 async #call(path,method='GET',body){const value=await send(this.#base+'/training/v1/sessions/'+this.sessionId+path,this.#token,method,body);if(value.state){this.state=value.state;this.episode=value.state.episode}return value}
 #serialize(fn){const next=this.#queue.then(fn,fn);this.#queue=next.catch(()=>{});return next}
 command(type,extra={}){return this.#serialize(()=>this.#call('/commands','POST',{requestId:randomUUID(),episode:this.episode,type,...extra}))}
 reset(){return this.#serialize(async()=>{const r=await this.#call('/commands','POST',{requestId:randomUUID(),episode:this.episode,type:'reset'});this.#sequence=-1;return r})}
 start(){return this.command('start')}
 pause(){return this.command('pause')}
 resume(){return this.command('resume')}
 action(input={}){return this.#serialize(()=>this.#call('/commands','POST',{requestId:randomUUID(),episode:this.episode,type:'control',sequence:++this.#sequence,input:{forward:0,right:0,up:0,yaw:0,slow:false,...input}}))}
 step(count=1){if(!Number.isInteger(count)||count<1||count>1000)return Promise.reject(Error('step count must be 1–1000'));return this.#serialize(()=>this.#call('/steps','POST',{requestId:randomUUID(),episode:this.episode,count}))}
 observe(){return this.#serialize(()=>this.#call('/observations'))}
 report(){return this.#serialize(()=>this.#call('/report'))}
 close(){return this.#serialize(()=>this.#call('','DELETE'))}
}
async function send(url,token,method,body){const payload=body===undefined?undefined:JSON.stringify(body);for(let attempt=0;attempt<2;attempt++){try{const res=await fetch(url,{method,redirect:'error',signal:AbortSignal.timeout(15000),headers:{'content-type':'application/json',...(token?{authorization:'Bearer '+token}:{})},body:payload}),value=await res.json();if(!res.ok)throw Object.assign(Error('drone request failed: '+String(value.error||res.status)),{status:res.status,code:value.error});return value}catch(e){if(attempt||e.status)throw e}}}
module.exports={DroneClient};
