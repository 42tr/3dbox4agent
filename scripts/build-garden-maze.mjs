// Build the editable project, its GLB, a standalone tour and a bird's-eye
// still from the same scene. Run from the repo root with Chromium installed.
import {readFile,writeFile,mkdir} from 'node:fs/promises';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {build} from 'esbuild';
import {chromium} from 'playwright';
import {unzipSync,zipSync} from 'fflate';
import Core from '../packages/scene-core/src/index.js';
import Bundle from '../packages/scene-core/src/bundle.js';
import Engine from '../packages/world/src/world-core.js';
import maze from '../packages/world/scenes/garden-maze.json' with {type:'json'};

const output=process.argv[2] ?? 'output';
const file=ext=>join(output,'garden-maze.'+ext);
await mkdir(output,{recursive:true});

async function bundle(entry,globalName) {
  const result=await build({entryPoints:[entry],bundle:true,format:'iife',globalName,
    // Keep shader source as escaped strings in the checked-in HTML.
    target:'es2022',supported:{'template-literal':false},charset:'utf8',write:false,minify:true});
  return result.outputFiles[0].text;
}

async function buildProject(browser) {
  const base=Core.fromScene(maze,Engine,42,{staticOnly:true});
  base.id=maze.id;
  base.name=maze.name;
  const page=await browser.newPage();
  await page.addScriptTag({content:await bundle('packages/console/src/scene-editor/garden-maze.js','Garden')});
  const {document,encoded}=await page.evaluate(async doc=>{
    const {document,asset}=await Garden.buildGardenProject(doc);
    // Avoid serializing a large typed array as individual numeric fields.
    const url=await new Promise((resolve,reject)=>{
      const reader=new FileReader();
      reader.onload=()=>resolve(reader.result);
      reader.onerror=()=>reject(reader.error);
      reader.readAsDataURL(new Blob([asset.bytes]));
    });
    return {document,encoded:url.split(',')[1]};
  },base);
  await page.close();
  const glb=Buffer.from(encoded,'base64');
  const release=await Core.createRelease(document,Engine,{staticOnly:true});
  const raw=await Bundle.exportBundle(release,()=>glb);
  const bytes=zipSync(unzipSync(raw),{level:7,mtime:new Date(2026,0,1)});
  await writeFile(file('3dbox'),bytes);
  await writeFile(file('glb'),glb);
  console.log('Garden maze:',document.entities.length,'objects,',bytes.length,'bytes');
  return bytes;
}

async function buildViewer(bytes) {
  const template=await readFile('examples/garden-maze/viewer.html','utf8');
  const js=await bundle('examples/garden-maze/viewer.js');
  const licenses=await Promise.all(['three','fflate'].map(pkg=>readFile('node_modules/'+pkg+'/LICENSE','utf8')));
  const html=template.replace('<!-- PROJECT -->',()=>Buffer.from(bytes).toString('base64'))
    .replace('/* VIEWER */',()=>('/*\n'+licenses.join('\n')+'*/\n'+js).replaceAll('</script','<\\/script'));
  await writeFile(file('html'),html);
}

async function capture(browser) {
  const page=await browser.newPage({viewport:{width:1440,height:920},deviceScaleFactor:1.5});
  await page.context().setOffline(true);
  page.on('pageerror',e=>console.error(e.message));
  await page.goto(pathToFileURL(file('html')).href);
  await page.addStyleTag({content:'nav.box,#tools,#guide,#zoom{display:none} #view,.mark{translate:0 27px}'});
  await page.locator('#north').waitFor({state:'visible'});
  await page.locator('#south').waitFor({state:'visible'});
  await page.screenshot({path:file('png')});
}

const browser=await chromium.launch({args:['--enable-unsafe-swiftshader']});
try {
  await buildViewer(await buildProject(browser));
  await capture(browser);
} finally {
  await browser.close();
}
