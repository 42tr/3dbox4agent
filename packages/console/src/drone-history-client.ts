const POINTER_KEY='3dbox-drone-active-v1';
export type TrainingPointer={id:string;mode:'session'|'replay';open:boolean;frame?:number};
export function readTrainingPointer():TrainingPointer|null{
 try{const value=JSON.parse(sessionStorage.getItem(POINTER_KEY)||'null');return value&&/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value.id)&&['session','replay'].includes(value.mode)&&typeof value.open==='boolean'?{id:value.id,mode:value.mode,open:value.open,...(Number.isInteger(value.frame)&&value.frame>=0&&value.frame<6000?{frame:value.frame}:{})}:null}catch{return null}
}
export function writeTrainingPointer(value:TrainingPointer|null){try{if(value)sessionStorage.setItem(POINTER_KEY,JSON.stringify({id:value.id,mode:value.mode,open:value.open,...(value.frame!==undefined?{frame:value.frame}:{})}));else sessionStorage.removeItem(POINTER_KEY);return true}catch{return false}}
export function trainingWasOpen(){return readTrainingPointer()?.open===true}
