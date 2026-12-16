// Play time from Svaga Emulator: per-user totals and per-game leaderboards.
import { app, pool, httpError, authenticate, avatarVersion, NAME_SQL, intParam } from './core.js';
import { evaluateLater } from './achievements.js';

const gameIdOf = (v) => {
  const id = Number(v);
  if (!Number.isInteger(id) || id <= 0) throw httpError(400, 'invalid_game');
  return id;
};

const MAX_REPORT = 6 * 3600; // one report can add at most 6 hours (a session), anything bigger is clamped

// Adds play time. Body: { seconds }. Also counts one session.
app.put('/v1/me/playtime/:gameId', { preHandler: authenticate, config: { rateLimit: { max: 120, timeWindow: '1 minute' } } }, async (req) => {
  const gameId = gameIdOf(req.params.gameId);
  const s = Number(req.body?.seconds);
  if (!Number.isFinite(s) || s <= 0) throw httpError(400, 'invalid_seconds');
  const seconds = Math.min(Math.floor(s), MAX_REPORT);
  const r = await pool.query(
    `INSERT INTO user_playtime (user_id, igdb_id, seconds, sessions, last_played)
     VALUES ($1, $2, $3, 1, now())
     ON CONFLICT (user_id, igdb_id) DO UPDATE
       SET seconds = user_playtime.seconds + EXCLUDED.seconds, sessions = user_playtime.sessions + 1, last_played = now()
     RETURNING seconds, sessions`, [req.userId, gameId, seconds]);
  evaluateLater(req.userId);
  return { gameId, seconds: Number(r.rows[0].seconds), sessions: r.rows[0].sessions };
});

// Hours played anywhere (console, PC, other emulators): the player sets the total for a game by hand.
app.put('/v1/me/playtime/:gameId/total', { preHandler: authenticate, config: { rateLimit: { max: 60, timeWindow: '1 minute' } } }, async (req) => {
  const gameId = gameIdOf(req.params.gameId);
  const h = Number(req.body?.hours);
  if (!Number.isFinite(h) || h < 0 || h > 20000) throw httpError(400, 'invalid_hours');
  const seconds = Math.round(h * 3600);
  if (seconds === 0) {
    await pool.query('DELETE FROM user_playtime WHERE user_id = $1 AND igdb_id = $2', [req.userId, gameId]);
    return { gameId, seconds: 0, sessions: 0 };
  }
  const r = await pool.query(
    `INSERT INTO user_playtime (user_id, igdb_id, seconds, sessions, last_played) VALUES ($1, $2, $3, 0, now())
     ON CONFLICT (user_id, igdb_id) DO UPDATE SET seconds = EXCLUDED.seconds
     RETURNING seconds, sessions`, [req.userId, gameId, seconds]);
  evaluateLater(req.userId);
  return { gameId, seconds: Number(r.rows[0].seconds), sessions: r.rows[0].sessions };
});

app.get('/v1/me/playtime', { preHandler: authenticate }, async (req) => {
  const r = await pool.query(
    'SELECT igdb_id, seconds, sessions, last_played FROM user_playtime WHERE user_id = $1 ORDER BY last_played DESC LIMIT 500', [req.userId]);
  return {
    totalSeconds: r.rows.reduce((a, x) => a + Number(x.seconds), 0),
    items: r.rows.map((x) => ({ gameId: x.igdb_id, seconds: Number(x.seconds), sessions: x.sessions, lastPlayed: x.last_played })),
  };
});

// Community block for a game: total hours, players, average rating, top players.
// Hours of users who hid their library (library_public = false) count in totals but they are listed as "hidden".
app.get('/v1/games/:id/players', { preHandler: authenticate }, async (req) => {
  const gameId = gameIdOf(req.params.id);
  const extra = String(req.query?.ids ?? '').split(',').map(Number).filter((n) => Number.isInteger(n) && n > 0).slice(0, 20);
  const ids = [...new Set([gameId, ...extra])];
  const limit = intParam(req.query?.limit, 20, 50);
  const tot = (await pool.query(
    'SELECT COALESCE(sum(seconds),0)::bigint AS secs, count(*)::int AS players FROM user_playtime WHERE igdb_id = ANY($1)', [ids])).rows[0];
  const rate = (await pool.query(
    'SELECT avg(rating)::float AS avg, count(rating)::int AS cnt FROM user_games WHERE igdb_id = ANY($1)', [ids])).rows[0];
  const top = await pool.query(
    `SELECT u.id, ${NAME_SQL} AS name, u.avatar_at, u.library_public, sum(p.seconds)::bigint AS secs, max(p.last_played) AS last,
            (SELECT g.rating FROM user_games g WHERE g.user_id = u.id AND g.igdb_id = ANY($1) AND g.rating IS NOT NULL LIMIT 1) AS rating
       FROM user_playtime p JOIN users u ON u.id = p.user_id
      WHERE p.igdb_id = ANY($1) AND u.banned_at IS NULL
      GROUP BY u.id ORDER BY secs DESC LIMIT $2`, [ids, limit]);
  return {
    totalSeconds: Number(tot.secs), players: tot.players,
    avgRating: rate.avg ? Math.round(rate.avg * 10) / 10 : null, ratingCount: rate.cnt,
    top: top.rows.map((x) => ({
      id: x.id, name: x.name, avatarVersion: avatarVersion(x.avatar_at), seconds: Number(x.secs),
      rating: x.library_public ? x.rating : null, lastPlayed: x.last,
    })),
  };
});
