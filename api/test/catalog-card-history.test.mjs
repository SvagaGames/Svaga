import test from 'node:test';
import assert from 'node:assert/strict';
import { snapshotCard, sameCard, changedCardFields, recordCardChange, validateUndo, resolveEditedPlatforms } from '../src/catalog-card-history.js';
const before=snapshotCard({name:'Game',name_norm:'game',release_date:'2004-02-29',platforms:[{id:6,name:'PC'}]});
const after={...before,platforms:[{id:6,name:'PC'},{id:9,name:'PS3'}]};
test('audit snapshots retain date and platforms; unchanged writes produce no history',async()=>{
  assert.equal(before.release_date,'2004-02-29'); assert.deepEqual(changedCardFields(before,after),['платформы']);
  const calls=[];const db={query:async(...args)=>calls.push(args)};
  assert.equal(await recordCardChange(db,{id:900000001,actor:null,kind:'edit',before,after:before}),false);
  assert.equal(await recordCardChange(db,{id:900000001,actor:null,kind:'edit',before,after}),true);
  assert.equal(calls.length,1);assert.deepEqual(JSON.parse(calls[0][1][3]),before);
});
test('rollback requires latest change and exact current snapshot',()=>{
  const entry={id:'10',after_card:after,before_card:before};
  assert.deepEqual(validateUndo(after,entry,'10'),before);
  assert.throws(()=>validateUndo(after,entry,'9'),/catalog_card_changed/);
  assert.throws(()=>validateUndo({...after,name:'Changed'},entry,'10'),/catalog_card_changed/);
  assert.equal(sameCard({a:1,b:2},{b:2,a:1}),true);
});
test('platform names are resolved from trusted rows and unknown ids rejected',()=>{
  assert.deepEqual(resolveEditedPlatforms([6,9],before.platforms,[{id:9,name:'PS3'}]),after.platforms);
  assert.throws(()=>resolveEditedPlatforms([999],before.platforms,[]),/invalid_platform/);
});
