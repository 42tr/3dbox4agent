export const defaultBindings={forward:'KeyW',back:'KeyS',left:'KeyA',right:'KeyD',up:'KeyR',down:'KeyF',yawLeft:'KeyQ',yawRight:'KeyE',slow:'ShiftLeft',hover:'Space'};
export type FlightBindings=typeof defaultBindings;
export const actionNames:Record<keyof FlightBindings,string>={forward:'前进',back:'后退',left:'左移',right:'右移',up:'上升',down:'下降',yawLeft:'左转',yawRight:'右转',slow:'慢速',hover:'悬停'};
export function validBindings(value:any):value is FlightBindings{return !!value&&Object.keys(value).length===10&&Object.keys(defaultBindings).every(k=>typeof value[k]==='string'&&/^(Key[A-Z]|Digit[0-9]|Arrow(Up|Down|Left|Right)|Shift(Left|Right)|Space|Comma|Period|Bracket(Left|Right))$/.test(value[k]))&&new Set(Object.values(value)).size===10}
export function loadBindings():FlightBindings{try{const value=JSON.parse(localStorage.getItem('3dbox-drone-bindings-v1')||'null');if(validBindings(value))return value}catch{}return {...defaultBindings}}
export function keyName(code:string){return code.startsWith('Key')?code.slice(3):code.startsWith('Digit')?code.slice(5):({Space:'空格',ShiftLeft:'左 Shift',ShiftRight:'右 Shift',ArrowUp:'上方向键',ArrowDown:'下方向键',ArrowLeft:'左方向键',ArrowRight:'右方向键',Comma:',',Period:'.',BracketLeft:'[',BracketRight:']'} as Record<string,string>)[code]||code}
export function zeroInput(){return {forward:0,right:0,up:0,yaw:0,slow:false}}
export function gateKeyboardEdit(draft:any,selected:string,code:string,shift=false,alt=false){
 const step=shift?1:.1,axis=code==='ArrowLeft'||code==='ArrowRight'?0:code==='PageUp'||code==='PageDown'?1:2,sign=['ArrowRight','PageUp','ArrowDown'].includes(code)?1:-1,next=JSON.parse(JSON.stringify(draft));
 if(!['ArrowLeft','ArrowRight','ArrowUp','ArrowDown','PageUp','PageDown'].includes(code))return null;
 if(next.scene){const id=selected||next.scene.droneTraining.gates[0]?.entityId,e=next.scene.entities.find((e:any)=>e.id===id);if(!e)return null;if(alt&&axis===0)e.rotation+=sign*Math.PI/36;else e.position[axis]=Math.round((e.position[axis]+step*sign)*1000)/1000}
 else{const gate=next.gates.find((g:any)=>g.id===selected);if(!gate)return null;if(alt&&axis===0)gate.yawDegrees=Math.max(-180,Math.min(180,gate.yawDegrees+sign*5));else gate.center[axis]=Math.round((gate.center[axis]+step*sign)*1000)/1000}
 return next;
}

export function slowKeyCodes(bindings:FlightBindings){return bindings.slow==='ShiftLeft'&&!Object.values(bindings).includes('ShiftRight')?['ShiftLeft','ShiftRight']:[bindings.slow]}
export function bindingName(action:keyof FlightBindings,bindings:FlightBindings){return action==='slow'&&slowKeyCodes(bindings).length===2?'左/右 Shift':keyName(bindings[action])}
export function flightInput(keys:Set<string>,bindings:FlightBindings,touch=zeroInput()){const axis=(a:string,b:string)=>Number(keys.has(a))-Number(keys.has(b));return {forward:axis(bindings.forward,bindings.back)||touch.forward,right:axis(bindings.right,bindings.left)||touch.right,up:axis(bindings.up,bindings.down)||touch.up,yaw:axis(bindings.yawRight,bindings.yawLeft)||touch.yaw,slow:touch.slow||slowKeyCodes(bindings).some(code=>keys.has(code))}}
