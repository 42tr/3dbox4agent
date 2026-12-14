'use strict';
const C=require('../../packages/world/src/drone-training/course');
const R=require('../../packages/world/src/drone-training/flight-runtime');
const button=(root,name)=>root.getByRole('button',{name,exact:true});
async function openRecords(page){
 await button(page,'场景编辑器').click();
 const editor=page.getByRole('region',{name:'场景搭建'});
 await editor.getByRole('tab',{name:'训练',exact:true}).click();
 await button(editor,'试飞记录').click();
}
// Exercise backwards compatibility with exported hall attempts without a production preset picker.
async function openLegacyFlight(page){
 await openRecords(page);
 const panel=page.getByRole('dialog',{name:'场景试飞'});
 await panel.getByRole('complementary',{name:'训练历史列表'}).waitFor();
 const report=R.report(R.create(C.preset('hall-basic-v1')),'0'.repeat(64));
 await panel.locator('input[type=file]').setInputFiles({name:'legacy.json',mimeType:'application/json',buffer:Buffer.from(JSON.stringify(report))});
 await button(panel,'返回新训练').click();
 await button(panel,'开始手动训练').waitFor();
}
module.exports={openRecords,openLegacyFlight};
