'use strict';

// Device and work-order tests depend on the industrial fleet. Choose it
// through the real settings dialog so they stay independent of the default.
async function openIndustrialPark(page) {
  await page.waitForFunction(()=>remoteId&&!busy);
  await page.getByRole('button',{name:'运行设置',exact:true}).click();
  const settings=page.getByRole('dialog',{name:'场景与世界设置'});
  await settings.locator('select[name=scenario]').selectOption('industrial-park-v2');
  await settings.getByRole('button',{name:'应用并重新开始',exact:true}).click();
  await page.waitForFunction(()=>remoteId&&!busy&&state.sceneId==='industrial-park-v2');
  await settings.getByRole('button',{name:'关闭实验工具',exact:true}).click();
}
module.exports={openIndustrialPark};
