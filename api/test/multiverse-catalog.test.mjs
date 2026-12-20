import {test} from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {registerMultiverseCatalog,validatePublicCatalog} from '../src/multiverse-catalog.js';
const show={id:'show',title:'Сериал',original:'Show',franchise:'marvel',universe:'MCU',kind:'series',release:2020,storyOrder:1};
const sample={schemaVersion:1,revision:2,works:[{...show,private:'not public'}],seasons:{show:[3]}};
test('invalid catalog identities and seasons are rejected',()=>{
 assert.throws(()=>validatePublicCatalog({...sample,works:[show,show]}));
 assert.throws(()=>validatePublicCatalog({...sample,seasons:{unknown:[1]}}));
 assert.throws(()=>validatePublicCatalog({...sample,seasons:{show:[0]}}));
 assert.throws(()=>validatePublicCatalog({...sample,revision:0}));
 assert.equal(validatePublicCatalog(sample).works[0].private,undefined);
});
test('published catalog is public and supports ETag; no database needed',async t=>{
 const dir=await mkdtemp(join(tmpdir(),'multiverse-'));
 t.after(()=>rm(dir,{recursive:true,force:true}));
 const file=join(dir,'catalog.json');
 await writeFile(file,JSON.stringify(sample));
 const app=Fastify();t.after(()=>app.close());
 await registerMultiverseCatalog(app,file);
 const response=await app.inject('/v1/multiverse/catalog');
 assert.equal(response.statusCode,200);assert.deepEqual(response.json(),{schemaVersion:1,revision:2,works:[show],seasons:{show:[3]}});
 assert.ok(response.headers.etag);
 const conditional=await app.inject({url:'/v1/multiverse/catalog',headers:{'if-none-match':response.headers.etag}});
 assert.equal(conditional.statusCode,304);assert.equal(conditional.body,'');
});
test('missing, disabled or invalid catalog never prevents shared API startup',async t=>{
 const dir=await mkdtemp(join(tmpdir(),'multiverse-'));
 t.after(()=>rm(dir,{recursive:true,force:true}));
 const file=join(dir,'broken.json');await writeFile(file,'broken');
 const oversized=join(dir,'oversized.json');await writeFile(oversized,Buffer.alloc(4*1024*1024+1));
 for(const path of [undefined,join(dir,'missing.json'),file,oversized]){
  const app=Fastify();try{
   await registerMultiverseCatalog(app,path);app.get('/health',()=>({ok:true}));
   assert.equal((await app.inject('/v1/multiverse/catalog')).statusCode,503);
   assert.deepEqual((await app.inject('/health')).json(),{ok:true});
  }finally{await app.close()}
 }
});
