import React from 'react';

// A small isometric diagram of the same shapes used in the lesson.
// It stays available offline and when the editor has no WebGL context.
const point=(x:number,z:number,y=0)=>[168+(x-z)*2.45,37+(x+z)*.86-y].join(',');
const grass=['#82c8ab','#438980','#326568'];
const paving=['#e2efe0','#a4cfc7','#78a7a7'];
const timber=['#f9dba1','#dba674','#a77253'];
const pool=['#6adce0','#49b9ca','#30899b'];

function block(x:number,z:number,w:number,d:number,h:number,colors:string[],y=0){
  const a=point(x,z,y+h),b=point(x+w,z,y+h),c=point(x+w,z+d,y+h),e=point(x,z+d,y+h);
  const front=point(x+w,z+d,y);
  return <>
    <polygon points={[e,c,front,point(x,z+d,y)].join(' ')} fill={colors[1]}/>
    <polygon points={[b,c,front,point(x+w,z,y)].join(' ')} fill={colors[2]}/>
    <polygon points={[a,b,c,e].join(' ')} fill={colors[0]}/>
  </>;
}

function tree(x:number,z:number,scale:number){
  return <g transform={'translate('+point(x,z)+') scale('+scale+')'}>
    <ellipse cx="-5" cy="1" rx="13" ry="4.5" fill="#275c6159"/>
    <rect x="-2" y="-18" width="4" height="19" fill="#91624f"/>
    <path d="M0 -49L-13 -13Q0 -4 13 -13Z" fill="#47a98a"/>
    <path d="M0 -49L13 -13Q9 -10 0 -9Z" fill="#2f806f"/>
    <path d="M0 -55L-10 -28Q0 -21 10 -28Z" fill="#75d7a5"/>
    <path d="M0 -55L10 -28Q6 -25 0 -25Z" fill="#4fba91"/>
  </g>;
}

export function GuideIllustration(){
  return <svg className="se-guide-art" aria-hidden="true" viewBox="0 0 400 166" fill="none">
    <g stroke="#73bece" strokeOpacity=".15" strokeWidth=".8">
      {Array.from({length:19},(_,i)=><path key={i} d={`M${i*22-210} 0l470 166M${i*22+206} 0l-470 166`}/>)}
    </g>
    {block(0,0,82,53,8,['#274756','#253f50','#1c3647'],-10)}
    {block(0,0,82,53,7,grass,-7)}
    {block(46,24,33,26,2,paving)}
    {block(48,26,29,22,1,pool,2)}
    <path d={`M${point(50,38,3)}l9 3m3-6 23 8m11 4 10 3`} stroke="#ccffff" strokeLinecap="round"/>
    {block(34,1,10,51,1,paving)}
    {Array.from({length:4},(_,i)=><g key={i}>{block(3+8*i,32,6,7,1,paving)}</g>)}
    {tree(6,7,.67)}{tree(5,17,.93)}
    {block(10,6,22,21,3,timber)}
    {[[12,8],[30,8],[12,24],[30,24]].map(([x,z])=><g key={x+'-'+z}>{block(x,z,1.5,1.5,28,timber,3)}</g>)}
    {block(9,7,25,2,3,timber,30)}
    {block(9,23.5,25,2,3,timber,30)}
    {Array.from({length:7},(_,i)=><g key={i}>{block(9+i*3.9,4,2.2,25,3,timber,33)}</g>)}
    {tree(13,46,.87)}{tree(24,46,.62)}
    {tree(73,5,1.03)}{tree(77,16,.68)}
    {block(49,5,13,13,24,['#d1c8ff','#ab9df1','#776fc9'])}
    <g transform={'translate('+point(55.5,11.5,24)+')'} strokeLinecap="round" strokeWidth="1.6">
      <path d="M0 0v-31" stroke="#98ffba"/><path d="M0 -37l-4 10h8Z" fill="#98ffba"/>
      <path d="M0 0l38 13" stroke="#ff9789"/><path d="M46 16l-10 -8 -3 8Z" fill="#ff9789"/>
      <path d="M0 0l-38 13" stroke="#88caff"/><path d="M-46 16l10 -8 3 8Z" fill="#88caff"/>
      <circle r="3.5" fill="#fff"/>
    </g>
  </svg>;
}

const concrete=['#829cb4','#405876','#324867'];
const steel=['#d0e4f0','#809eb9','#5a7999'];
const panels=['#adc7e1','#4b6a91','#496987'];

// Cutaway view of the indoor hall beside the outdoor building exercise.
export function HallIllustration(){
  const bay=(z:number)=> <>
    {block(0,z,1.4,1.4,52,steel)}
    {block(47,z,1.4,1.4,52,steel)}
    {block(-.3,z,49,1.4,3,steel,52)}
  </>;
  return <svg className="se-guide-art se-hall-art" aria-hidden="true" viewBox="-42 -38 368 202" fill="none">
    {block(-3,-3,54,82,7,['#334765','#182e4b','#1d395a'],-9)}
    {block(-3,-3,54,82,3,concrete,-3)}
    {block(0,0,48,1,52,panels)}
    {block(0,0,1,76,52,panels)}
    <g stroke="#bdd9ec" strokeWidth=".9">
      {Array.from({length:8},(_,i)=><path key={i} d={'M'+point(0,i*10,0)+'L'+point(0,i*10,52)}/>)}
      {[0,1,2].map(i=><path key={i} d={'M'+point(0,0,12+i*14)+'L'+point(0,76,12+i*14)}/>)}
    </g>
    {block(7,4,34,72,.4,['#557594','#46637a','#446181'])}
    {[8,39].map(x=><path key={x} d={'M'+point(x,10,1)+'L'+point(x,76,1)} stroke="#eac18a" strokeWidth="1.5"/>)}
    {Array.from({length:6},(_,i)=><path key={i} d={'M'+point(24,21+i*9,1)+'l-11 4'} stroke="#d1e6f6" strokeWidth="2.2"/>)}
    {bay(0)}{bay(13)}{bay(26)}
    {block(-1,0,50,28,2,steel,55)}
    {Array.from({length:11},(_,i)=><path key={i} d={'M'+point(1+i*4.5,0,57)+'L'+point(1+i*4.5,28,57)} stroke="#7898b4" strokeWidth="2"/>)}
    {[0,1,2].map(i=><g key={i} transform={'translate('+point(12+i*12,23,23)+') skewY(19)'}>
      <path d="M0 -24v15" stroke="#476075" strokeWidth="2"/>
      <rect x="-8" y="-8" width="16" height="17" stroke="#b9ed75" strokeWidth="3"/>
    </g>)}
    {[34,51,68].map((z,i)=><g key={z} transform={'translate('+point(27,z,26-i*2)+') skewY(19)'}>
      <path d="M-5 -26v16M5 -26v16" stroke="#35526e" strokeWidth="1.7"/>
      <ellipse cx="1.7" cy="1" rx="10" ry="12" stroke="#39796b" strokeWidth="5.5"/>
      <ellipse rx="10" ry="12" stroke="#b9f26f" strokeWidth="4.4"/>
    </g>)}
    {bay(76)}
    {block(46.9,0,1.5,77,2,steel,52)}
    {block(-.2,0,1.5,77,2,steel,52)}
    {block(47,51,1.4,1.4,52,steel)}
  </svg>;
}
