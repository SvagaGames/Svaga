// Account deletion (required by Google Play / RuStore), the physical collection, Steam library import.
import { unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { app, pool, env, httpError, authenticate, forgetState, touchActivity, intParam } from './core.js';
import { igdbFirst, catalogConfigured } from './catalog.js';
import { evaluate, evaluateLater } from './achievements.js';

const gameIdOf = (v) => {
  const id = Number(v);
  if (!Number.isInteger(id) || id <= 0) throw httpError(400, 'invalid_game');
  return id;
};

// ---------- delete my account ----------
app.delete('/v1/me', { preHandler: authenticate, config: { rateLimit: { max: 5, timeWindow: '1 hour' } } }, async (req) => {
  if (req.body?.confirm !== 'DELETE') throw httpError(400, 'confirm_required');
  if (req.role === 'creator') throw httpError(400, 'creator_cannot_delete');
  await pool.query('DELETE FROM users WHERE id = $1', [req.userId]);
  await unlink(join(env.AVATAR_DIR, `${req.userId}.jpg`)).catch(() => {});
  forgetState(req.userId);
  return { ok: true };
});

// ---------- collection: physical copies ----------
const CONDITIONS = ['mint', 'good', 'fair', 'poor'];
const str = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) || null : null);

function copyFrom(b, prev = {}) {
  const out = { ...prev };
  if ('platform' in b) out.platform = str(b.platform, 60);
  if ('region' in b) out.region = str(b.region, 20);
  for (const k of ['hasCart', 'hasBox', 'hasManual', 'sealed']) {
    if (k in b) {
      if (typeof b[k] !== 'boolean') throw httpError(400, 'invalid_value');
      out[k] = b[k];
    }
  }
  if ('condition' in b) {
    if (b.condition !== null && !CONDITIONS.includes(b.condition)) throw httpError(400, 'invalid_condition');
    out.condition = b.condition;
  }
  if ('price' in b) {
    if (b.price === null || b.price === '') out.price = null;
    else {
      const n = Number(b.price);
      if (!Number.isFinite(n) || n < 0 || n > 1e9) throw httpError(400, 'invalid_price');
      out.price = Math.round(n * 100) / 100;
    }
  }
  if ('currency' in b) out.currency = str(b.currency, 4)?.toUpperCase() ?? null;
  if ('acquiredOn' in b) {
    if (b.acquiredOn === null || b.acquiredOn === '') out.acquiredOn = null;
    else if (/^\d{4}-\d{2}-\d{2}$/.test(String(b.acquiredOn))) out.acquiredOn = String(b.acquiredOn);
    else throw httpError(400, 'invalid_date');
  }
  if ('note' in b) out.note = str(b.note, 500);
  return out;
}

const copyRow = (x) => ({
  id: Number(x.id), gameId: x.game_id, platform: x.platform, region: x.region,
  hasCart: x.has_cart, hasBox: x.has_box, hasManual: x.has_manual, sealed: x.sealed, condition: x.condition,
  price: x.price == null ? null : Number(x.price), currency: x.currency,
  acquiredOn: x.acquired_on ? new Date(x.acquired_on).toISOString().slice(0, 10) : null, note: x.note,
  createdAt: x.created_at,
});

app.get('/v1/me/collection', { preHandler: authenticate }, async (req) => {
  const r = await pool.query('SELECT * FROM user_collection WHERE user_id = $1 ORDER BY updated_at DESC LIMIT 3000', [req.userId]);
  const totals = await pool.query(
    `SELECT currency, sum(price)::float AS sum, count(*)::int AS n FROM user_collection
      WHERE user_id = $1 AND price IS NOT NULL GROUP BY currency ORDER BY sum DESC`, [req.userId]);
  const games = new Set(r.rows.map((x) => x.game_id)).size;
  return {
    items: r.rows.map(copyRow), copies: r.rowCount, games,
    complete: r.rows.filter((x) => x.has_cart && x.has_box && x.has_manual).length,
    totals: totals.rows.map((t) => ({ currency: t.currency ?? '', sum: t.sum, count: t.n })),
  };
});

app.get('/v1/games/:id/collection', { preHandler: authenticate }, async (req) => {
  const r = await pool.query('SELECT * FROM user_collection WHERE user_id = $1 AND game_id = $2 ORDER BY created_at',
    [req.userId, gameIdOf(req.params.id)]);
  return { items: r.rows.map(copyRow) };
});

app.post('/v1/me/collection', { preHandler: authenticate }, async (req, reply) => {
  const b = req.body ?? {};
  const gameId = gameIdOf(b.gameId);
  const n = (await pool.query('SELECT count(*)::int AS n FROM user_collection WHERE user_id = $1', [req.userId])).rows[0].n;
  if (n >= 3000) throw httpError(400, 'too_many');
  const c = copyFrom(b, { hasCart: true, hasBox: false, hasManual: false, sealed: false });
  const r = await pool.query(
    `INSERT INTO user_collection (user_id, game_id, platform, region, has_cart, has_box, has_manual, sealed, condition,
                                  price, currency, acquired_on, note)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING *`,
    [req.userId, gameId, c.platform ?? null, c.region ?? null, c.hasCart, c.hasBox, c.hasManual, c.sealed,
      c.condition ?? null, c.price ?? null, c.currency ?? null, c.acquiredOn ?? null, c.note ?? null]);
  touchActivity(req.userId, req.tz).catch(() => {});
  evaluateLater(req.userId);
  reply.status(201);
  return copyRow(r.rows[0]);
});

app.put('/v1/me/collection/:id', { preHandler: authenticate }, async (req) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) throw httpError(400, 'invalid_id');
  const cur = (await pool.query('SELECT * FROM user_collection WHERE id = $1 AND user_id = $2', [id, req.userId])).rows[0];
  if (!cur) throw httpError(404, 'not_found');
  const p = copyRow(cur);
  const c = copyFrom(req.body ?? {}, p);
  const r = await pool.query(
    `UPDATE user_collection SET platform=$3, region=$4, has_cart=$5, has_box=$6, has_manual=$7, sealed=$8, condition=$9,
            price=$10, currency=$11, acquired_on=$12, note=$13, updated_at=now()
      WHERE id = $1 AND user_id = $2 RETURNING *`,
    [id, req.userId, c.platform, c.region, c.hasCart, c.hasBox, c.hasManual, c.sealed, c.condition, c.price, c.currency,
      c.acquiredOn, c.note]);
  return copyRow(r.rows[0]);
});

app.delete('/v1/me/collection/:id', { preHandler: authenticate }, async (req) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) throw httpError(400, 'invalid_id');
  await pool.query('DELETE FROM user_collection WHERE id = $1 AND user_id = $2', [id, req.userId]);
  return { ok: true };
});

// ---------- Steam import ----------
export const steamConfigured = () => Boolean(env.STEAM_API_KEY);

async function steamGet(path) {
  const r = await fetch(`https://api.steampowered.com/${path}&key=${encodeURIComponent(env.STEAM_API_KEY)}&format=json`);
  if (r.status === 403 || r.status === 401) throw httpError(502, 'steam_key_invalid');
  if (!r.ok) throw httpError(502, 'steam_unavailable');
  return r.json();
}

async function resolveSteamId(input) {
  const s = String(input ?? '').trim();
  if (!s) throw httpError(400, 'invalid_profile');
  const id64 = s.match(/(?:profiles\/)?(7656\d{13})/);
  if (id64) return id64[1];
  const vanity = (s.match(/steamcommunity\.com\/id\/([^/?#\s]+)/i)?.[1] ?? s).replace(/[^A-Za-z0-9_-]/g, '');
  if (vanity.length < 2 || vanity.length > 64) throw httpError(400, 'invalid_profile');
  const d = await steamGet(`ISteamUser/ResolveVanityURL/v1/?vanityurl=${encodeURIComponent(vanity)}`);
  if (d.response?.success !== 1 || !d.response.steamid) throw httpError(404, 'steam_profile_not_found');
  return d.response.steamid;
}

// Steam app id -> IGDB game id, through IGDB external games (source 1 = Steam)
async function igdbBySteam(appIds) {
  const out = new Map();
  for (let i = 0; i < appIds.length; i += 400) {
    const part = appIds.slice(i, i + 400).map((x) => `"${x}"`).join(',');
    const rows = await igdbFirst('external_games', [
      `fields game,uid; where external_game_source = 1 & uid = (${part}); limit 500;`,
      `fields game,uid; where category = 1 & uid = (${part}); limit 500;`,
    ], 7 * 86400).catch(() => []);
    for (const x of rows ?? []) if (x.game && x.uid && !out.has(x.uid)) out.set(String(x.uid), x.game);
  }
  return out;
}

app.get('/v1/import/steam', { preHandler: authenticate }, async (req) => {
  const r = await pool.query('SELECT steam_id, imported_at FROM user_steam WHERE user_id = $1', [req.userId]);
  return { configured: steamConfigured(), steamId: r.rows[0]?.steam_id ?? null, importedAt: r.rows[0]?.imported_at ?? null };
});

app.post('/v1/import/steam', { preHandler: authenticate, config: { rateLimit: { max: 6, timeWindow: '1 hour' } } }, async (req) => {
  if (!steamConfigured()) throw httpError(503, 'steam_not_configured');
  if (!catalogConfigured()) throw httpError(503, 'catalog_not_configured');
  const steamId = await resolveSteamId(req.body?.profile);
  const d = await steamGet(`IPlayerService/GetOwnedGames/v1/?steamid=${steamId}&include_appinfo=1&include_played_free_games=1`);
  const games = d.response?.games;
  if (!Array.isArray(games)) throw httpError(403, 'steam_profile_private');
  const map = await igdbBySteam(games.map((g) => String(g.appid)));
  const withPlaytime = req.body?.playtime !== false;
  let added = 0, already = 0, minutes = 0;
  const unmatched = [];
  for (const g of games) {
    const igdbId = map.get(String(g.appid));
    if (!igdbId) { unmatched.push(g.name); continue; }
    const ins = await pool.query(
      `INSERT INTO user_games (user_id, igdb_id, status, favorite, updated_at, added_at)
       VALUES ($1, $2, 'backlog', false, now(), now()) ON CONFLICT DO NOTHING`, [req.userId, igdbId]);
    if (ins.rowCount) added++; else already++;
    const played = Number(g.playtime_forever ?? 0);
    if (withPlaytime && played > 0) {
      minutes += played;
      const last = g.rtime_last_played ? new Date(g.rtime_last_played * 1000) : null;
      // Steam reports the total, so the stored value is raised to it, never added twice
      await pool.query(
        `INSERT INTO user_playtime (user_id, igdb_id, seconds, sessions, last_played)
         VALUES ($1, $2, $3, 0, COALESCE($4, now()))
         ON CONFLICT (user_id, igdb_id) DO UPDATE SET seconds = GREATEST(user_playtime.seconds, EXCLUDED.seconds)`,
        [req.userId, igdbId, played * 60, last]);
    }
  }
  await pool.query(
    `INSERT INTO user_steam (user_id, steam_id, imported_at) VALUES ($1, $2, now())
     ON CONFLICT (user_id) DO UPDATE SET steam_id = EXCLUDED.steam_id, imported_at = now()`, [req.userId, steamId]);
  touchActivity(req.userId, req.tz).catch(() => {});
  const fresh = await evaluate(req.userId).catch(() => []);
  return {
    owned: games.length, matched: games.length - unmatched.length, added, already, hours: Math.round(minutes / 60),
    unmatched: unmatched.slice(0, intParam(req.query?.unmatched, 30, 200)), achievements: fresh,
  };
});
