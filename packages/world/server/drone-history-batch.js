'use strict';
const fail=(status,error)=>{throw Object.assign(Error(error),{status})};
function batchRecords(value){
 if(!value||Array.isArray(value)||Object.keys(value).some(k=>k!=='records')||!Array.isArray(value.records)||!value.records.length||value.records.length>50)fail(400,'invalid_history_batch');
 const ids=new Set();for(const r of value.records){if(!r||Object.keys(r).some(k=>!['id','revision'].includes(k))||!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(r.id||'')||!Number.isSafeInteger(r.revision)||r.revision<1||ids.has(r.id))fail(400,'invalid_history_batch');ids.add(r.id)}return value.records;
}
function historyBatch(store,data,operation,activeIds){const records=batchRecords(data);if(records.some(r=>activeIds.has(r.id)))fail(409,'attempt_in_use');return operation==='batch-export'?store.exportBatch(records):store.removeBatch(records)}
module.exports={batchRecords,historyBatch};
