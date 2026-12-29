import {useLayoutEffect,useRef,useState} from 'react';
import {examples,type Example} from '../evaluation/examples';
import {Robot,ArrowLeft,CopySimple,Cube,Drone,MapPin,Path,Truck,UploadSimple,X} from '@phosphor-icons/react';

type Props={
  dismiss:()=>void;
  draw:()=>void;
  inspection:()=>void;
  delivery:()=>void;
  training:()=>void;
  example:(key:Example)=>void;
  maze:()=>void;
  open:(files:FileList)=>void;
  busy:boolean;
};

export function SceneStart({dismiss,draw,inspection,delivery,training,maze,example,open,busy}:Props){
  const [templates,setTemplates]=useState(false);
  const file=useRef<HTMLInputElement>(null), first=useRef<HTMLButtonElement>(null);
  const switching=useRef(false);
  const changePage=(show:boolean)=>{switching.current=true;setTemplates(show)};
  useLayoutEffect(()=>{
    if(switching.current)first.current?.focus({preventScroll:true});
    switching.current=false;
  },[templates]);
  const choices=templates?[
    {title:'巡检任务',description:'巡检车与仓储区',icon:MapPin,action:inspection},
    {title:'园区运输',description:'调整备件和维修点',icon:Truck,action:delivery},
    {title:'无人机训练',description:'布置航线和穿越环',icon:Drone,action:training},
    {title:'花园迷宫',description:'256 × 256 米 · 穿越绿篱',icon:Path,action:maze},
    ...Object.entries(examples).map(([key,{title,description}])=>({title,description,icon:Robot,action:()=>example(key as Example)})),
  ]:[
    {title:'从模板创建',description:'从示例开始修改',icon:CopySimple,action:()=>changePage(true)},
    {title:'自由搭建',description:'添加形状或仿真对象',icon:Cube,action:draw},
    {title:'导入已有场景',description:'工程包、GLB 或配置文件',icon:UploadSimple,action:()=>file.current?.click()},
  ];
  return <section className="se-start" aria-label="场景起点"
    onKeyDown={e=>{
      if(e.key==='Escape'){e.stopPropagation();templates?changePage(false):dismiss()}
    }}>
    <div className="se-start-title">
      {templates&&<button type="button" aria-label="返回创建选项" onClick={()=>changePage(false)}><ArrowLeft size={17}/></button>}
      <h2>{templates?'选择场景模板':'创建场景'}</h2>
      <button type="button" aria-label="收起创建选项" onClick={dismiss}><X size={16}/></button>
    </div>
    <div className="se-start-choices" data-templates={templates}>
      {choices.map(({title,description,icon:Icon,action},i)=>
        <button key={title} type="button" ref={i===0?first:undefined} disabled={busy} onClick={action} aria-label={title}>
          <Icon size={21} aria-hidden="true"/><strong>{title}</strong><small>{description}</small>
        </button>)}
    </div>
    <input ref={file} type="file" hidden accept=".3dbox,.3dtraining,.glb,.json,.yaml,.yml" onChange={event=>{
      const input=event.currentTarget;
      if(input.files?.length)open(input.files);
      input.value='';
    }}/>
  </section>;
}
