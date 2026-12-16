// Leaderboards, "You may like" recommendations, release-day notifications, tags backfill for themed achievements.
import { app, pool, httpError, authenticate, notify, NAME_SQL, avatarVersion, CUSTOM_ID_BASE } from './core.js';
import { igdbQuery, igdbFirst, igdbRaw, gamesByIds, catalogConfigured } from './catalog.js';

// ---------- leaderboards ----------
const METRICS = {
  sp: `SELECT u.id, coalesce(p.sp, 0)::bigint AS v FROM users u LEFT JOIN user_points p ON p.user_id = u.id`,
  hours: `SELECT u.id, coalesce((SELECT sum(seconds) FROM user_playtime t WHERE t.user_id = u.id), 0)::bigint / 3600 AS v FROM users u`,
  completed: `SELECT u.id, (SELECT count(*) FROM user_games g WHERE g.user_id = u.id AND g.status = 'completed')::bigint AS v FROM users u`,
  achievements: `SELECT u.id, (SELECT count(*) FROM achievement_events e WHERE e.user_id = u.id)::bigint AS v FROM users u`,
};

app.get('/v1/leaderboard', { preHandler: authenticate }, async (req) => {
  const metric = Object.hasOwn(METRICS, String(req.query?.metric)) ? req.query.metric : 'sp';
  const friends = req.query?.scope === 'friends';
  const scope = friends
    ? `AND (u.id = $1 OR u.id IN (SELECT CASE WHEN requester = $1 THEN addressee ELSE requester END FROM friendships
         WHERE status = 'accepted' AND $1 IN (requester, addressee)))`
    : '';
  const r = await pool.query(
    `WITH base AS (${METRICS[metric]} WHERE u.banned_at IS NULL ${scope}),
          ranked AS (SELECT id, v, rank() OVER (ORDER BY v DESC) AS rk FROM base WHERE v > 0 OR id = $1)
     SELECT r.id, r.v, r.rk, u.avatar_at, u.badge, ${NAME_SQL} AS name, coalesce(p.level, 1) AS level
       FROM ranked r JOIN users u ON u.id = r.id LEFT JOIN user_points p ON p.user_id = r.id
      WHERE r.rk <= 50 OR r.id = $1 ORDER BY r.rk, name LIMIT 51`, [req.userId]);
  const row = (x) => ({
    rank: Number(x.rk), userId: x.id, name: x.name, avatarVersion: avatarVersion(x.avatar_at), level: x.level, badge: x.badge ?? null,
    value: Number(x.v), me: x.id === req.userId,
  });
  const items = r.rows.map(row);
  return { metric, scope: friends ? 'friends' : 'all', items: items.filter((x) => x.rank <= 50), me: items.find((x) => x.me) ?? null };
});

// ---------- recommendations ----------
const recCache = new Map();
app.get('/v1/me/recommendations', { preHandler: authenticate }, async (req) => {
  if (!catalogConfigured()) return { items: [], basedOn: [] };
  const hit = recCache.get(req.userId);
  if (hit && hit.exp > Date.now() && req.query?.refresh !== 'true') return hit.v;
  const lib = (await pool.query('SELECT igdb_id, rating, favorite, status FROM user_games WHERE user_id = $1', [req.userId])).rows;
  const owned = new Set(lib.map((x) => x.igdb_id));
  const seeds = lib.filter((x) => x.igdb_id < CUSTOM_ID_BASE && (x.favorite || (x.rating ?? 0) >= 8 || x.status === 'completed'))
    .sort((a, b) => (b.rating ?? 0) + (b.favorite ? 3 : 0) - ((a.rating ?? 0) + (a.favorite ? 3 : 0)))
    .slice(0, 20).map((x) => x.igdb_id);
  const score = new Map();
  if (seeds.length) {
    const rows = await igdbQuery('games', `fields similar_games; where id = (${seeds.join(',')}); limit 50;`, 7 * 86400).catch(() => []);
    rows.forEach((g, i) => (g.similar_games ?? []).forEach((id, j) => {
      if (!owned.has(id)) score.set(id, (score.get(id) ?? 0) + 10 - Math.min(j, 9) + (seeds.length - i) / seeds.length);
    }));
  }
  let ids = [...score.entries()].sort((a, b) => b[1] - a[1]).map(([id]) => id).slice(0, 40);
  if (ids.length < 10) {
    // not enough data yet: well-rated retro classics the player does not have
    const top = await igdbQuery('games',
      'fields id; where total_rating >= 85 & total_rating_count > 60 & first_release_date < 1136073600 & version_parent = null; sort total_rating_count desc; limit 60;',
      7 * 86400).catch(() => []);
    ids = [...new Set([...ids, ...top.map((x) => x.id).filter((id) => !owned.has(id))])].slice(0, 40);
  }
  const items = [];
  for (let i = 0; i < ids.length; i += 40) items.push(...await gamesByIds(ids.slice(i, i + 40)).catch(() => []));
  const v = { items: items.filter((g) => g.cover).slice(0, 30), personal: score.size > 0 };
  recCache.set(req.userId, { v, exp: Date.now() + 6 * 3600 * 1000 });
  return v;
});

// ---------- background ----------
// Game franchises for themed achievements: library games get the names of their IGDB franchises and collections.
// Asked separately from the main catalog fields, so an IGDB field change can never break the catalog itself.
async function backfillTags() {
  if (!catalogConfigured()) return;
  const r = await pool.query(
    `SELECT DISTINCT ug.igdb_id FROM user_games ug LEFT JOIN game_meta gm ON gm.game_id = ug.igdb_id
      WHERE ug.igdb_id < $1 AND (gm.game_id IS NULL OR gm.tags IS NULL) LIMIT 500`, [CUSTOM_ID_BASE]);
  const ids = r.rows.map((x) => x.igdb_id);
  for (let i = 0; i < ids.length; i += 100) {
    const part = ids.slice(i, i + 100);
    const rows = await igdbFirst('games', [
      `fields name,franchises.name,collections.name,franchise.name; where id = (${part.join(',')}); limit 100;`,
      `fields name,franchises.name,collection.name; where id = (${part.join(',')}); limit 100;`,
      `fields name,franchises.name; where id = (${part.join(',')}); limit 100;`,
    ], 7 * 86400).catch(() => []);
    for (const g of rows) {
      const names = [...(g.franchises ?? []), ...(g.collections ?? []), g.franchise, g.collection]
        .map((x) => String(x?.name ?? '').toLowerCase()).filter(Boolean);
      await pool.query(
        `INSERT INTO game_meta (game_id, name, tags) VALUES ($1, $2, $3)
         ON CONFLICT (game_id) DO UPDATE SET tags = EXCLUDED.tags, name = coalesce(game_meta.name, EXCLUDED.name)`,
        [g.id, g.name ?? null, [...new Set(names)]]).catch(() => {});
    }
    await new Promise((ok) => setTimeout(ok, 400));
  }
}

// Release reminders: "comes out tomorrow" and "out today" for games a player waits for — the ones in the library
// (backlog, playing, favourite) and the ones they asked to be reminded about on the game page (release_follows).
// Days are counted in Moscow time.
const WAITING = `(ug.status IN ('backlog', 'playing') OR ug.favorite)`;
async function releaseNotifications() {
  if (!catalogConfigured()) return;
  const r = await pool.query(
    `SELECT igdb_id AS id FROM user_games ug WHERE igdb_id < $1 AND ${WAITING}
     UNION SELECT game_id FROM release_follows WHERE game_id < $1`, [CUSTOM_ID_BASE]);
  const ids = r.rows.map((x) => x.id);
  const MSK = 3 * 3600;
  const today = Math.floor((Date.now() / 1000 + MSK) / 86400) * 86400 - MSK; // today 00:00 Moscow
  const tomorrow = today + 86400;
  for (let i = 0; i < ids.length; i += 400) {
    const part = ids.slice(i, i + 400);
    const rows = await igdbRaw('games',
      `fields id,name,first_release_date; where id = (${part.join(',')}) & first_release_date >= ${today} & first_release_date < ${tomorrow + 86400}; limit 500;`).catch(() => []);
    for (const g of rows) {
      const kind = g.first_release_date < tomorrow ? 'release' : 'release_soon';
      const users = await pool.query(
        `SELECT DISTINCT user_id FROM (
           SELECT ug.user_id FROM user_games ug WHERE ug.igdb_id = $1 AND ${WAITING}
           UNION SELECT f.user_id FROM release_follows f WHERE f.game_id = $1) x
          WHERE NOT EXISTS (SELECT 1 FROM notifications n WHERE n.user_id = x.user_id AND n.kind = $2
                            AND (n.payload->>'gameId')::int = $1 AND n.created_at > now() - interval '20 days')`, [g.id, kind]);
      for (const u of users.rows) await notify(u.user_id, kind, { gameId: g.id, name: g.name }).catch(() => {});
    }
  }
}

// "Remind me when it comes out" on a game page
app.get('/v1/me/release-follows', { preHandler: authenticate }, async (req) => {
  const r = await pool.query('SELECT game_id FROM release_follows WHERE user_id = $1 ORDER BY created_at DESC LIMIT 1000', [req.userId]);
  return { ids: r.rows.map((x) => x.game_id) };
});
app.put('/v1/me/release-follows/:gameId', { preHandler: authenticate }, async (req) => {
  const id = Number(req.params.gameId);
  if (!Number.isInteger(id) || id <= 0) throw httpError(400, 'invalid_game');
  await pool.query('INSERT INTO release_follows (user_id, game_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [req.userId, id]);
  return { following: true };
});
app.delete('/v1/me/release-follows/:gameId', { preHandler: authenticate }, async (req) => {
  await pool.query('DELETE FROM release_follows WHERE user_id = $1 AND game_id = $2', [req.userId, Number(req.params.gameId) || 0]);
  return { following: false };
});

export function startCommunityJobs() {
  setTimeout(() => backfillTags().catch(() => {}), 60 * 1000).unref();
  setInterval(() => backfillTags().catch(() => {}), 15 * 60 * 1000).unref();
  setTimeout(() => releaseNotifications().catch(() => {}), 5 * 60 * 1000).unref();
  setInterval(() => releaseNotifications().catch(() => {}), 2 * 3600 * 1000).unref();
}
