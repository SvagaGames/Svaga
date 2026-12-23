import test from 'node:test';
import assert from 'node:assert/strict';
import { catalogSearchParams, readCatalogSearchPage } from '../src/catalog-search.js';
test('search accepts names, exact local IDs and aligned offsets', () => {
  assert.deepEqual(catalogSearchParams({q:' Doom ',offset:'40'}),{q:'Doom',offset:40,id:null});
  assert.equal(catalogSearchParams({q:'#900000001'}).id,900000001);
  assert.equal(catalogSearchParams({q:'900000001'}).id,900000001);
  assert.throws(()=>catalogSearchParams({q:'#1'}),/invalid_game/);
  for(const offset of ['-1','1','40.0','Infinity','1000040']) assert.throws(()=>catalogSearchParams({offset}),/invalid_catalog_offset/);
});
test('literal query and pagination are bound, hidden cards excluded', async()=>{
  let args;
  const db={query:async(sql,params)=>{args={sql,params};return {rows:Array.from({length:41},(_,i)=>({id:i}))};}};
  const page=await readCatalogSearchPage(db,{q:"A%_'",offset:'40'});
  assert.deepEqual(args.params,["A%_'",null,41,40]);
  assert.match(args.sql,/NOT EXISTS.*hidden_games/);
  assert.match(args.sql,/strpos\(lower\(c.name\), lower\(\$1\)\)/);
  assert.equal(page.rows.length,40);assert.equal(page.hasMore,true);
});
