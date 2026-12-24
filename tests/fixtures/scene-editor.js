'use strict';

// Tests for simulation or the sample's object hierarchy opt in to that project.
async function openInspectionScene(editor){
 await editor.getByRole('tab',{name:'本地',exact:true}).click();
 await editor.getByRole('button',{name:'新建巡检场景',exact:true}).click();
 await editor.getByRole('button',{name:'巡检车',exact:true}).waitFor();
}
module.exports={openInspectionScene};
