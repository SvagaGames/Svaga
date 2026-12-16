// Java ME / Symbian catalog: IGDB knows only part of these games, so the server collects them itself.
//  1. IGDB "Legacy Mobile Device" (55) and "N-Gage" (42) games are tagged with our Java ME / Symbian platforms.
//  2. Wikidata (free, no key): every video game whose platform is Java ME, Symbian, S60 or N-Gage.
//  3. MobyGames (optional, MOBYGAMES_API_KEY): the most complete J2ME/Symbian database, with covers and descriptions.
// Runs a few minutes after start when the last sync is older than a week, then weekly; the Creator can start it by hand.
import { app, pool, env, requireCreator } from './core.js';
import { igdbRaw, catalogConfigured, norm } from './catalog.js';

const JAVA = { id: 8000001, name: 'Java ME (J2ME)' };
const SYMBIAN = { id: 8000002, name: 'Symbian' };
const UA = 'SvagaArchive/0.9 (https://svagagames.github.io/svaga-archive/)';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let running = null;
let progress = { state: 'idle' };

async function setState(data) {
  progress = data;
  await pool.query(
    `INSERT INTO sync_state (key, data, at) VALUES ('mobile', $1, now())
     ON CONFLICT (key) DO UPDATE SET data = EXCLUDED.data, at = now()`, [JSON.stringify(data)]).catch(() => {});
}

async function tag(gameId, plat) {
  const r = await pool.query(
    `INSERT INTO game_extra_platforms (game_id, platform_id, platform_name, added_by) VALUES ($1, $2, $3, NULL)
     ON CONFLICT DO NOTHING`, [gameId, plat.id, plat.name]);
  return r.rowCount;
}

// ---------- 1. IGDB ----------
async function fromIgdb(stats, known) {
  if (!catalogConfigured()) return;
  for (let offset = 0; offset < 20000; offset += 500) {
    const page = await igdbRaw('games',
      `fields id,name,first_release_date,platforms; where platforms = (55,42); sort id asc; limit 500; offset ${offset};`);
    if (!Array.isArray(page) || !page.length) break;
    const meta = [];
    for (const g of page) {
      const p = g.platforms ?? [];
      if (p.includes(55)) stats.igdb += await tag(g.id, JAVA);
      if (p.includes(42)) stats.igdb += await tag(g.id, SYMBIAN);
      known.add(norm(g.name));
      meta.push(g);
    }
    await pool.query(
      `INSERT INTO game_meta (game_id, name, release_year, platform_ids)
       SELECT a, b, c, string_to_array(d, ',')::int[]
         FROM unnest($1::int[], $2::text[], $3::int[], $4::text[]) AS t(a, b, c, d)
       ON CONFLICT (game_id) DO UPDATE SET name = EXCLUDED.name, updated_at = now()`,
      [meta.map((g) => g.id), meta.map((g) => g.name),
        meta.map((g) => (g.first_release_date ? new Date(g.first_release_date * 1000).getUTCFullYear() : null)),
        meta.map((g) => (g.platforms ?? []).join(','))]).catch((e) => app.log.warn({ err: e.message }, 'game_meta upsert'));
    if (page.length < 500) break;
    await sleep(300);
  }
}

// ---------- shared: add or complete a local game ----------
export async function upsertLocal(stats, src, extId, g, plat, known) {
  const n = norm(g.name);
  if (!n || n.length < 2) return;
  const bySrc = await pool.query('SELECT id, cover_url, summary, platforms FROM custom_games WHERE source = $1 AND ext_id = $2', [src, extId]);
  let row = bySrc.rows[0];
  if (!row) {
    const byName = await pool.query('SELECT id, cover_url, summary, platforms, source FROM custom_games WHERE name_norm = $1 LIMIT 1', [n]);
    row = byName.rows[0];
    if (!row && known.has(n)) return; // IGDB already has it
  }
  if (row) {
    const plats = Array.isArray(row.platforms) ? row.platforms : [];
    const nextPlats = plats.some((p) => p.id === plat.id) ? plats : [...plats, plat];
    await pool.query(
      `UPDATE custom_games SET cover_url = COALESCE(cover_url, $2), summary = COALESCE(summary, $3),
              release_date = COALESCE(release_date, $4), platforms = $5,
              genres = CASE WHEN cardinality(genres) = 0 THEN $6 ELSE genres END,
              developers = CASE WHEN cardinality(developers) = 0 THEN $7 ELSE developers END
        WHERE id = $1`,
      [row.id, g.cover ?? null, g.summary ?? null, g.year ? `${g.year}-01-01` : null, JSON.stringify(nextPlats),
        g.genres ?? [], g.developers ?? []]);
    stats.updated++;
    return;
  }
  await pool.query(
    `INSERT INTO custom_games (name, name_norm, summary, release_date, cover_url, genres, developers, platforms, source, ext_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) ON CONFLICT DO NOTHING`,
    [g.name.slice(0, 120), n, g.summary ?? null, g.year ? `${g.year}-01-01` : null, g.cover ?? null,
      (g.genres ?? []).slice(0, 6), (g.developers ?? []).slice(0, 6), JSON.stringify([plat]), src, extId]);
  stats.added++;
}

// ---------- 2. Wikidata ----------
async function wdJson(url) {
  const r = await fetch(url, { headers: { 'User-Agent': UA, Accept: 'application/sparql-results+json' } });
  if (!r.ok) throw new Error(`wikidata ${r.status}`);
  return r.json();
}

async function qidOf(term) {
  const u = `https://www.wikidata.org/w/api.php?action=wbsearchentities&format=json&language=en&type=item&limit=7&search=${encodeURIComponent(term)}`;
  const d = await wdJson(u);
  const t = term.toLowerCase();
  const hit = (d.search ?? []).find((x) => (x.label ?? '').toLowerCase() === t)
    ?? (d.search ?? []).find((x) => (x.aliases ?? []).some((a) => a.toLowerCase() === t));
  return hit?.id ?? null;
}

async function fromWikidata(stats, known) {
  const groups = [
    { plat: JAVA, terms: ['Java Platform, Micro Edition', 'Java ME', 'J2ME'] },
    { plat: SYMBIAN, terms: ['Symbian', 'S60', 'N-Gage', 'N-Gage (service)'] },
  ];
  for (const { plat, terms } of groups) {
    const qids = [...new Set((await Promise.all(terms.map((t) => qidOf(t).catch(() => null)))).filter(Boolean))];
    if (!qids.length) continue;
    const q = `SELECT ?g ?en (MIN(?date) AS ?d) (GROUP_CONCAT(DISTINCT ?devL; separator="|") AS ?devs)
      (GROUP_CONCAT(DISTINCT ?genL; separator="|") AS ?gens) (SAMPLE(?img) AS ?pic) WHERE {
      VALUES ?p { ${qids.map((x) => `wd:${x}`).join(' ')} }
      ?g wdt:P400 ?p .
      ?g rdfs:label ?en FILTER(lang(?en) = "en")
      OPTIONAL { ?g wdt:P577 ?date }
      OPTIONAL { ?g wdt:P178 ?dev . ?dev rdfs:label ?devL FILTER(lang(?devL) = "en") }
      OPTIONAL { ?g wdt:P136 ?gen . ?gen rdfs:label ?genL FILTER(lang(?genL) = "en") }
      OPTIONAL { ?g wdt:P18 ?img }
    } GROUP BY ?g ?en LIMIT 20000`;
    const d = await wdJson(`https://query.wikidata.org/sparql?format=json&query=${encodeURIComponent(q)}`);
    for (const b of d.results?.bindings ?? []) {
      const qid = b.g.value.split('/').pop();
      const name = b.en.value;
      if (/^Q\d+$/.test(name)) continue;
      const year = b.d?.value ? Number(b.d.value.slice(0, 4)) : null;
      const pic = b.pic?.value ? `${b.pic.value.replace(/^http:/, 'https:')}?width=400` : null;
      await upsertLocal(stats, 'wikidata', qid, {
        name, year: year && year > 1990 && year < 2030 ? year : null, cover: pic,
        developers: b.devs?.value ? b.devs.value.split('|').filter(Boolean) : [],
        genres: b.gens?.value ? b.gens.value.split('|').filter(Boolean).map((x) => x.replace(/ video game$/i, '')) : [],
      }, plat, known);
    }
    await sleep(1500);
  }
}

// ---------- 3. MobyGames (optional) ----------
const stripHtml = (s) => String(s ?? '').replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, '').replace(/&amp;/g, '&')
  .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').trim().slice(0, 4000) || null;

async function fromMoby(stats, known) {
  const key = env.MOBYGAMES_API_KEY;
  if (!key) return;
  const sets = [[64, JAVA], [67, SYMBIAN], [32, SYMBIAN]]; // J2ME, Symbian, N-Gage
  for (const [pid, plat] of sets) {
    for (let offset = 0; offset < 10000; offset += 100) {
      const u = `https://api.mobygames.com/v1/games?api_key=${encodeURIComponent(key)}&platform=${pid}&format=normal&limit=100&offset=${offset}`;
      const r = await fetch(u, { headers: { 'User-Agent': UA } });
      if (r.status === 429) { await sleep(10000); offset -= 100; continue; }
      if (!r.ok) { stats.errors.push(`mobygames ${r.status}`); break; }
      const games = (await r.json()).games ?? [];
      for (const g of games) {
        const rel = (g.platforms ?? []).find((p) => p.platform_id === pid)?.first_release_date;
        await upsertLocal(stats, 'moby', String(g.game_id), {
          name: g.title, year: rel ? Number(String(rel).slice(0, 4)) : null,
          cover: g.sample_cover?.image ?? null, summary: stripHtml(g.description),
          genres: (g.genres ?? []).filter((x) => /basic genres/i.test(x.genre_category ?? 'basic')).map((x) => x.genre_name).slice(0, 4),
        }, plat, known);
      }
      if (games.length < 100) break;
      await sleep(1100);
    }
  }
}

export async function syncMobile() {
  if (running) return running;
  running = (async () => {
    const stats = { igdb: 0, added: 0, updated: 0, errors: [] };
    const known = new Set();
    await setState({ state: 'running', startedAt: new Date().toISOString() });
    for (const [name, fn] of [['igdb', fromIgdb], ['wikidata', fromWikidata], ['mobygames', fromMoby]]) {
      try { await fn(stats, known); } catch (e) { stats.errors.push(`${name}: ${e.message}`); app.log.warn({ err: e.message }, `mobile sync ${name}`); }
      await setState({ state: 'running', step: name, ...stats });
    }
    await setState({ state: 'done', finishedAt: new Date().toISOString(), ...stats });
    app.log.info(stats, 'mobile catalog synced');
    return stats;
  })().finally(() => { running = null; });
  return running;
}

export async function scheduleMobileSync() {
  const r = await pool.query("SELECT at, data FROM sync_state WHERE key = 'mobile'").catch(() => ({ rows: [] }));
  const last = r.rows[0];
  if (last) progress = last.data;
  const age = last ? Date.now() - new Date(last.at).getTime() : Infinity;
  if (age > 7 * 86400000 || last?.data?.state === 'running') setTimeout(() => syncMobile().catch(() => {}), 3 * 60000).unref();
  setInterval(() => syncMobile().catch(() => {}), 7 * 86400000).unref();
}

app.post('/v1/admin/sync-mobile', { preHandler: requireCreator }, async () => {
  syncMobile().catch(() => {});
  return { started: true };
});
app.get('/v1/admin/sync-mobile', { preHandler: requireCreator }, async () => progress);
