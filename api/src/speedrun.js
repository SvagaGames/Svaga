// Speedrun records from speedrun.com: the fastest full-game run of each main category.
// The game is found by name (and release year when there are several), the answer is kept for 3 days
// (an empty one for a day), so the page never waits on speedrun.com twice in a row.
import { app, pool, authOptional, CUSTOM_ID_BASE } from './core.js';
import { igdbQuery, catalogConfigured } from './catalog.js';

const SRC = process.env.SPEEDRUN_API ?? 'https://www.speedrun.com/api/v1';
const norm = (s) => String(s ?? '').toLowerCase().replace(/[^a-z0-9а-яё]+/gi, '');

async function src(path) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), 8000);
  try {
    const r = await fetch(`${SRC}${path}`, { signal: ctl.signal, headers: { 'User-Agent': 'SvagaArchive/1.0', Accept: 'application/json' } });
    if (!r.ok) throw new Error(`speedrun ${r.status}`);
    return await r.json();
  } finally {
    clearTimeout(t);
  }
}

async function lookup(name, year) {
  const found = (await src(`/games?name=${encodeURIComponent(name)}&max=10`)).data ?? [];
  const want = norm(name);
  const same = found.filter((g) => norm(g.names?.international) === want || norm(g.names?.twitch) === want);
  const pool2 = same.length ? same : found.filter((g) => norm(g.names?.international).startsWith(want)).slice(0, 1);
  if (!pool2.length) return null;
  const game = year ? (pool2.find((g) => Math.abs(Number(g.released ?? 0) - year) <= 1) ?? pool2[0]) : pool2[0];
  const boards = (await src(`/games/${game.id}/records?top=1&scope=full-game&skip-empty=yes&miscellaneous=no&max=8&embed=category,players`)).data ?? [];
  const records = [];
  for (const b of boards) {
    const run = b.runs?.[0]?.run;
    if (!run?.times?.primary_t) continue;
    const players = (b.players?.data ?? []).map((p) => p.names?.international ?? p.name).filter(Boolean);
    const guestNames = (run.players ?? []).filter((p) => p.rel === 'guest').map((p) => p.name);
    records.push({
      category: b.category?.data?.name ?? '—',
      seconds: Math.round(Number(run.times.primary_t) * 1000) / 1000,
      runner: [...players, ...guestNames].slice(0, 3).join(', ') || '—',
      date: run.date ?? null,
      url: run.weblink ?? null,
    });
    if (records.length >= 4) break;
  }
  return { game: { name: game.names?.international ?? name, url: game.weblink ?? null }, records };
}

app.get('/v1/games/:id/speedruns', { preHandler: authOptional, config: { rateLimit: { max: 60, timeWindow: '1 minute' } } }, async (req) => {
  const id = Number(req.params.id);
  const empty = { game: null, records: [] };
  if (!Number.isInteger(id) || id <= 0 || id >= CUSTOM_ID_BASE) return empty;
  const hit = (await pool.query('SELECT data, at FROM speedrun_cache WHERE game_id = $1', [id])).rows[0];
  const fresh = hit && Date.now() - new Date(hit.at).getTime() < ((hit.data?.records?.length ? 3 : 1) * 86400000);
  if (fresh) return hit.data;
  let name = null;
  let year = null;
  if (catalogConfigured()) {
    const g = (await igdbQuery('games', `fields name,first_release_date; where id = ${id}; limit 1;`, 24 * 3600).catch(() => []))[0];
    name = g?.name ?? null;
    year = g?.first_release_date ? new Date(g.first_release_date * 1000).getUTCFullYear() : null;
  }
  if (!name) name = (await pool.query('SELECT name FROM game_meta WHERE game_id = $1', [id])).rows[0]?.name ?? null;
  if (!name) return empty;
  let data;
  try {
    data = (await lookup(name, year)) ?? empty;
  } catch (e) {
    req.log.warn({ err: e.message }, 'speedrun.com');
    return hit?.data ?? empty; // speedrun.com is down: an old answer is better than nothing
  }
  await pool.query(
    `INSERT INTO speedrun_cache (game_id, data, at) VALUES ($1, $2, now())
     ON CONFLICT (game_id) DO UPDATE SET data = EXCLUDED.data, at = now()`, [id, JSON.stringify(data)]);
  return data;
});
