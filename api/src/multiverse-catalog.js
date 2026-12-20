import { open } from 'node:fs/promises';
import { createHash } from 'node:crypto';

const MAX_BYTES = 4 * 1024 * 1024;
const record = x => x && typeof x === 'object' && !Array.isArray(x);
const text = x => typeof x === 'string' && x.trim().length > 0;
const id = x => text(x) && /^[a-z0-9-]+$/.test(x);
const integer = Number.isSafeInteger;
const https = x => typeof x === 'string' && /^https:\/\//i.test(x);
const optional = (x, check) => x === undefined || check(x);
const fields = ['id','title','original','universe','franchise','kind','release','storyOrder','phase','runtimeMinutes','format','premiere','premiereRegion','synopsis','poster','sources'];

// Only explicitly public contract fields are emitted; no database or account access.
export function validatePublicCatalog(value) {
  if (!record(value) || value.schemaVersion !== 1 || !integer(value.revision) ||
      value.revision < 1 || !Array.isArray(value.works) || !value.works.length || !record(value.seasons)) throw Error('invalid catalog');
  const works = new Map();
  for (const w of value.works) {
    if (!record(w) || !id(w.id) || works.has(w.id) || !text(w.title) || !text(w.original) || !text(w.universe) ||
        !['marvel','dc'].includes(w.franchise) || !['film','series','short','special'].includes(w.kind) ||
        !integer(w.release) || w.release < 1900 || !integer(w.storyOrder) || w.storyOrder < 1 ||
        !optional(w.phase,x=>integer(x)&&x>0) || !optional(w.runtimeMinutes,x=>integer(x)&&x>0) ||
        !optional(w.format,x=>['live-action','animation','anime','motion-comic'].includes(x)) ||
        !optional(w.premiere,x=>text(x)&&/^\d{4}-\d{2}-\d{2}$/.test(x)) ||
        !optional(w.premiereRegion,text) || !optional(w.synopsis,x=>record(x)&&text(x.ru)&&text(x.en)) ||
        !optional(w.poster,https) || !optional(w.sources,x=>Array.isArray(x)&&x.every(https))) throw Error('invalid work');
    const clean = Object.fromEntries(fields.filter(k=>Object.hasOwn(w,k)).map(k=>[k,w[k]]));
    if (clean.synopsis) clean.synopsis = {ru:clean.synopsis.ru,en:clean.synopsis.en};
    works.set(w.id,clean);
  }
  const seasons = Object.create(null);
  for (const [key,counts] of Object.entries(value.seasons)) {
    if (works.get(key)?.kind !== 'series' || !Array.isArray(counts) || !counts.length ||
        counts.some(x=>!integer(x)||x<1||x>10000)) throw Error('invalid seasons');
    seasons[key] = counts;
  }
  return {schemaVersion:1,revision:value.revision,works:[...works.values()],seasons};
}

export async function loadPublicCatalog(path) {
  const file = await open(path,'r');
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > MAX_BYTES) throw Error('invalid catalog file');
    const buffer = Buffer.alloc(MAX_BYTES+1);
    let offset = 0;
    while (offset < buffer.length) {
      const {bytesRead} = await file.read(buffer,offset,buffer.length-offset,offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    if (offset > MAX_BYTES) throw Error('catalog too large');
    const value = validatePublicCatalog(JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(buffer.subarray(0,offset))));
    const json = JSON.stringify(value);
    return {json,etag:'"'+createHash('sha256').update(json).digest('hex')+'"'};
  } finally { await file.close(); }
}

// Opt-in at startup: missing or invalid files disable just this route, never the shared API.
export async function registerMultiverseCatalog(app,path) {
  let published;
  if (path) {
    try { published = await loadPublicCatalog(path); }
    catch { app.log.warn('Multiverse public catalog is unavailable'); }
  }
  app.get('/v1/multiverse/catalog', {config:{rateLimit:{max:30,timeWindow:'1 minute'}}}, async (req,reply) => {
    if (!published) return reply.code(503).header('Cache-Control','no-store').send({error:'catalog_unavailable'});
    reply.header('ETag',published.etag).header('Cache-Control','public, max-age=60');
    const tags = String(req.headers['if-none-match']??'').split(',').map(x=>x.trim().replace(/^W\//,''));
    if (tags.includes('*') || tags.includes(published.etag)) return reply.code(304).send();
    return reply.type('application/json; charset=utf-8').send(published.json);
  });
}
