'use strict';
// Private native references follow a participant's opaque checkpoint capability.
// Decorators can forward that capability without copying or exposing raw state.
const participants=new WeakMap();
function expose(store,kind,native,refresh){
 if(typeof store.checkpoint!=='function'||participants.has(store.checkpoint))throw Error('native participant capability unavailable');
 participants.set(store.checkpoint,Object.freeze({kind,native,refresh}));return Object.freeze(store);
}
function reference(store,kind){const entry=participants.get(store?.checkpoint);if(!entry||entry.kind!==kind)throw Error('native participant unavailable');return entry}
function freeze(value) {
 if (value && typeof value === 'object') {
  Object.values(value).forEach(freeze);
  Object.freeze(value);
 }
 return value;
}
function guard(failure) {
 return operation => {
  try { return operation(); }
  catch { throw Object.assign(Error('world_step_failed'), {status: 503, [failure]: true}); }
 };
}
function checkpoints(native, guarded, refresh) {
 return {
  checkpoint() { return guarded(() => native.checkpoint()); },
  rollback(point) {
   guarded(() => {
    native.rollback(point);
    if (refresh) refresh();
   });
  },
 };
}

// A component with a single immutable snapshot refreshes it after each commit
// and rollback. Multi-view components supply their own refresh operation.
function cachedFields(native, guarded, fields) {
 const snapshot = () => JSON.parse(native.snapshot());
 let cache = freeze(snapshot());
 function refresh() { cache = freeze(snapshot()); }
 function active() { if (cache === null) throw Error('closed'); }
 function commit(operation) {
  return guarded(() => {
   active();
   const result = operation();
   refresh();
   return result;
  });
 }
 const methods = {
  ...checkpoints(native, guarded, refresh),
  read(key) {
   return guarded(() => {
    active();
    if (!fields.includes(key)) throw Error('unknown field');
    return cache[key];
   });
  },
  snapshot() { return guarded(() => { active(); return snapshot(); }); },
  free() { native.free(); cache = null; },
 };
 return {methods, active, refresh, commit};
}
// Keep live view identities across rollback when their immutable fields still match.
function restoreViews(rows, previous, runtimeFields, createView) {
 return Object.freeze(rows.map((row, i) => {
  const view = previous[i];
  const matches = view && Object.keys(row).every(key =>
   runtimeFields.has(key) || JSON.stringify(view[key]) === JSON.stringify(row[key]));
  return matches ? view : createView(row, i);
 }));
}
module.exports={restoreViews,expose,reference,freeze,guard,checkpoints,cachedFields};
