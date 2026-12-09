'use strict';
function historyFilters({query='',mode='all',outcome='all'}={}){
 if(typeof query!=='string'||query.length>80||!['all','manual','baseline','mixed'].includes(mode)||!['all','completed','failed','interrupted','paused','cancelled'].includes(outcome))throw Object.assign(Error('invalid_history_filter'),{status:400});
 return {query:query.trim(),mode,outcome};
}
function matchesHistory(row,filters){return (!filters.query||row.courseName.toLowerCase().includes(filters.query.toLowerCase()))&&(filters.mode==='all'||row.mode===filters.mode)&&(filters.outcome==='all'||row.outcome===filters.outcome)}
module.exports={historyFilters,matchesHistory};
