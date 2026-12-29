'use strict';
const assert=require('node:assert/strict');
const path=require('node:path');
const {buildSync}=require('esbuild');
const {chromium}=require(process.env.BOX_PLAYWRIGHT_MODULE||'playwright');
const Core=require('../packages/scene-core');

// Render both real viewports with a fixed camera. Disable the grid, tools and
// survey markings so this compares the pixels of the scene, not UI overlays.
(async()=>{
 const script=buildSync({
  stdin:{resolveDir:path.resolve(__dirname,'../packages/console/src'),contents:`
   import {createEditorViewport} from './scene-editor/viewport.js';
   import {createSurveyLayer} from './evaluation/survey-layer.js';
   window.openView=survey=>{
    const canvas=document.querySelector('canvas');
    return createEditorViewport(canvas,()=>{},()=>{},message=>{throw Error(message)},survey?createSurveyLayer:undefined);
   };
  `},
  bundle:true,write:false,loader:{'.glb':'dataurl','.png':'dataurl'},format:'iife',
 }).outputFiles[0].text;
 const doc=Core.createDocument('models','模型对照',true);
 const add=(id,kind,x,z,size,config)=>doc.entities.push(Core.entity(id,kind,id,[x,0,z],size,config));
 add('rover','agent',50,50,[4,2.6,3],{role:'rover',mobility:'ground'});
 add('large','obstacle',42,45,[9,6,6]);
 add('small','obstacle',52,41,[4,2,3]);
 add('west','warehouse',45,56,[5,.5,5]);
 add('east','site',58,49,[5,.5,5]);
 add('anchor','waypoint',55,55,[3,.5,3]);
 add('sensor','sensor',49,56,[1,3,1]);
 add('robot','agent',55,45,[2,3,2],{role:'robot',mobility:'ground'});
 add('truck','agent',60,43,[5,2,3],{role:'vehicle',mobility:'ground'});
 add('risk','risk',42,52,[4,.15,4]);
 add('mud','terrain',51,46,[4,.15,4]);
 add('post','decoration',59,54,[1,2,1]);
 const browser=await chromium.launch({executablePath:process.env.BOX_CHROME_EXECUTABLE||undefined,
  args:['--use-angle=swiftshader','--enable-unsafe-swiftshader']});
 try{
  const page=await browser.newPage({viewport:{width:800,height:520}});
  const errors=[];
  page.on('pageerror',e=>errors.push(e.message));
  await page.setContent('<style>body{margin:0}canvas{display:block;width:800px;height:520px}</style><div class="scene-editor"><canvas></canvas></div>');
  await page.addScriptTag({content:script});
  await page.evaluate(doc=>{window.layout=doc;window.view=openView(false)},doc);
  const canvas=page.locator('canvas');
  async function draw(options={}){
   await page.evaluate(({survey,preview=false,trial=false,collision=false,mobility='ground',omit=false,stale=false,effect=false})=>{
    if(survey){view.dispose();window.view=openView(true)}
    const doc=structuredClone(layout);
    if(omit)doc.entities.forEach(e=>{e.hidden=true});
    if(stale){
     const boat=structuredClone(doc);
     boat.entities[0].config.mobility='water';
     view.update(boat,null);
    }
    if(!omit)doc.entities[0].config.mobility=mobility;
    const world={tick:0,agents:[{id:'rover',x:50,y:50,mobility:'ground'}]};
    if(effect)world.terrainEffects=[{zoneId:'mud'}];
    view.update(doc,null,trial?world:null,{},true,false,[],{grid:false,preview,showCollision:collision});
    if(survey)view.present(world);
    view.focus('rover');
   },options);
   await page.waitForFunction(()=>document.querySelector('canvas').dataset.sceneAssets!=='loading');
   assert.equal(await canvas.getAttribute('data-scene-assets'),'ready');
   await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
   const name=options.mobility||Object.keys(options)[0]||'editor';
   return canvas.screenshot({path:process.env.BOX_SURVEY_SCREENSHOTS&&path.join(process.env.BOX_SURVEY_SCREENSHOTS,'models-'+name+'.png')});
  }
  const editor=await draw();
  async function difference(image){
   return page.evaluate(async urls=>{
    const [a,b]=await Promise.all(urls.map(async url=>{
     const image=new Image();image.src=url;await image.decode();
     const canvas=document.createElement('canvas');
     canvas.width=image.width;canvas.height=image.height;
     const ctx=canvas.getContext('2d');
     ctx.drawImage(image,0,0);
     return ctx.getImageData(0,0,canvas.width,canvas.height).data;
    }));
    let changed=0;
    for(let i=0;i<a.length;i+=4){
     if(a[i]!==b[i]||a[i+1]!==b[i+1]||a[i+2]!==b[i+2])changed++;
    }
    return changed;
   },[editor,image].map(data=>'data:image/png;base64,'+data.toString('base64')));
  }
  assert(await difference(await draw({omit:true}))>20000,'objects render on the floor');
  assert(await difference(await draw({collision:true}))>100,'collision overlay is opt-in');
  assert(await difference(await draw({effect:true,trial:true}))>100,'trial draws the live terrain effect');
  assert.equal(await difference(await draw()),0,'returning to the editor clears the effect');
  const air=await draw({mobility:'air'}),water=await draw({mobility:'water'});
  assert(await difference(air)>1000&&await difference(water)>1000&&!air.equals(water),'mobility changes replace the vehicle');
  const diff={};
  for(const key of ['stale','preview','trial','survey']){
   diff[key]=await difference(await draw({[key]:true}));
   assert.equal(diff[key],0,key+' at the same camera');
  }
  await page.evaluate(()=>view.dispose());
  assert.deepEqual(errors,[]);
  console.log('Shared scene models: editor, late load, preview, trial and survey at a fixed camera. Changed pixels',diff);
 }finally{await browser.close()}
})().catch(e=>{console.error(e);process.exitCode=1});
