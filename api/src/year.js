// "My year in games": a yearly summary for the profile, with a shareable card in the app.
import { app, pool, authenticate, httpError, CUSTOM_ID_BASE } from './core.js';
import { catalogConfigured, igdbQuery } from './catalog.js';

const TZ = 'Europe/Moscow';

export async function yearOf(userId, year) {
  const from = `${year}-01-01`;
  const to = `${year + 1}-01-01`;
  const inYear = (col) => `(${col} AT TIME ZONE '${TZ}') >= $2::date AND (${col} AT TIME ZONE '${TZ}') < $3::date`;
  const args = [userId, from, to];
  const c = (await pool.query(
    `SELECT
       (SELECT count(*) FROM user_games WHERE user_id = $1 AND status = 'completed' AND ${inYear('completed_at')})::int AS completed,
       (SELECT count(*) FROM user_games WHERE user_id = $1 AND ${inYear('added_at')})::int AS added,
       (SELECT count(*) FROM user_games WHERE user_id = $1 AND rating IS NOT NULL AND rated_at IS NOT NULL AND ${inYear('rated_at')})::int AS rated,
       (SELECT count(*) FROM user_games WHERE user_id = $1 AND status = 'dropped' AND ${inYear('updated_at')})::int AS dropped,
       (SELECT count(*) FROM activity_days WHERE user_id = $1 AND day >= $2::date AND day < $3::date)::int AS active_days,
       (SELECT count(*) FROM achievement_events WHERE user_id = $1 AND ${inYear('created_at')})::int AS achievements,
       (SELECT coalesce(sum(sp), 0) FROM achievement_events WHERE user_id = $1 AND ${inYear('created_at')})::int AS sp,
       (SELECT count(*) FROM game_comments WHERE user_id = $1 AND ${inYear('created_at')})::int AS comments`, args)).rows[0];
  const months = Array(12).fill(0);
  for (const r of (await pool.query(
    `SELECT extract(month FROM completed_at AT TIME ZONE '${TZ}')::int AS m, count(*)::int AS n FROM user_games
      WHERE user_id = $1 AND status = 'completed' AND ${inYear('completed_at')} GROUP BY 1`, args)).rows) months[r.m - 1] = r.n;
  const games = (await pool.query(
    `SELECT ug.igdb_id AS id, coalesce(gm.name, cg.name) AS name, ug.rating, ug.completed_on, ug.completed_at, gm.release_year
       FROM user_games ug LEFT JOIN game_meta gm ON gm.game_id = ug.igdb_id LEFT JOIN custom_games cg ON cg.id = ug.igdb_id
      WHERE ug.user_id = $1 AND ug.status = 'completed' AND ${inYear('ug.completed_at')}
      ORDER BY ug.completed_at`, args)).rows;
  const plat = new Map();
  const decades = new Map();
  for (const g of games) {
    for (const p of new Set(String(g.completed_on ?? '').split('\n').map((x) => x.trim()).filter(Boolean))) plat.set(p, (plat.get(p) ?? 0) + 1);
    if (g.release_year) { const d = Math.floor(g.release_year / 10) * 10; decades.set(d, (decades.get(d) ?? 0) + 1); }
  }
  const short = (g) => ({ id: g.id, name: g.name ?? null, rating: g.rating ?? null });
  // hours played this year (from the play time log) and the game with the most of them
  const hrs = (await pool.query(
    `SELECT l.igdb_id AS id, sum(l.seconds)::bigint AS secs, coalesce(gm.name, cg.name) AS name
       FROM playtime_log l LEFT JOIN game_meta gm ON gm.game_id = l.igdb_id LEFT JOIN custom_games cg ON cg.id = l.igdb_id
      WHERE l.user_id = $1 AND ${inYear('l.at')}
      GROUP BY l.igdb_id, gm.name, cg.name ORDER BY secs DESC`, args)).rows;
  const seconds = hrs.reduce((a, r) => a + Number(r.secs), 0);
  const longest = hrs[0] ? { id: hrs[0].id, name: hrs[0].name ?? null, seconds: Number(hrs[0].secs) } : null;
  // favourite genre: the most common one among the games completed this year
  let genre = null;
  const ids = games.map((g) => g.id).filter((i) => i < CUSTOM_ID_BASE).slice(0, 200);
  if (ids.length && catalogConfigured()) {
    try {
      const rows = await igdbQuery('games', `fields genres.name; where id = (${ids.join(',')}); limit 200;`, 7 * 86400);
      const cnt = new Map();
      for (const r of rows) for (const g of r.genres ?? []) if (g?.name) cnt.set(g.name, (cnt.get(g.name) ?? 0) + 1);
      const top = [...cnt.entries()].sort((a, b) => b[1] - a[1])[0];
      if (top) genre = { name: top[0], count: top[1] };
    } catch { /* the year works without it */ }
  }
  const best = [...games].filter((g) => g.rating != null).sort((a, b) => b.rating - a.rating || (a.completed_at < b.completed_at ? -1 : 1));
  const topDecade = [...decades.entries()].sort((a, b) => b[1] - a[1])[0];
  return {
    year,
    completed: c.completed, added: c.added, rated: c.rated, dropped: c.dropped, activeDays: c.active_days,
    achievements: c.achievements, sp: c.sp, comments: c.comments,
    months,
    bestMonth: c.completed ? months.indexOf(Math.max(...months)) + 1 : null,
    platforms: [...plat.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([name, count]) => ({ name, count })),
    decade: topDecade ? topDecade[0] : null,
    top: best.slice(0, 6).map(short),
    first: games.length ? short(games[0]) : null,
    last: games.length ? short(games[games.length - 1]) : null,
    games: games.map((g) => g.id),
    seconds, longest, genre,
  };
}

app.get('/v1/me/year', { preHandler: authenticate }, async (req) => {
  // the year by Moscow time: from 00:00 on 1 January the summary is already the new year's
  const now = new Date(Date.now() + 3 * 3600000).getUTCFullYear();
  const year = req.query?.year === undefined ? now : Number(req.query.year);
  if (!Number.isInteger(year) || year < 2000 || year > now + 1) throw httpError(400, 'invalid_year');
  return yearOf(req.userId, year);
});

// ---------- the completion diary ----------
// Every completed game in order, with its date, rating, note, platform and play time; plus stats by genre,
// by series and by platform. year=0 means all time. Genres and series come from IGDB (cached for a week).
export async function diaryOf(userId, year, own = true) {
  const args = [userId];
  let where = `ug.user_id = $1 AND ug.status = 'completed'`;
  if (year) {
    args.push(`${year}-01-01`, `${year + 1}-01-01`);
    where += ` AND (ug.completed_at AT TIME ZONE '${TZ}') >= $2::date AND (ug.completed_at AT TIME ZONE '${TZ}') < $3::date`;
  }
  const rows = (await pool.query(
    `SELECT ug.igdb_id AS id, coalesce(gm.name, cg.name) AS name, ug.rating, ug.note, ug.completed_on, ug.completed_at,
            gm.release_year, coalesce(pt.seconds, 0)::bigint AS secs
       FROM user_games ug LEFT JOIN game_meta gm ON gm.game_id = ug.igdb_id LEFT JOIN custom_games cg ON cg.id = ug.igdb_id
       LEFT JOIN user_playtime pt ON pt.user_id = ug.user_id AND pt.igdb_id = ug.igdb_id
      WHERE ${where} ORDER BY ug.completed_at DESC NULLS LAST LIMIT 600`, args)).rows;
  const info = new Map();
  const ids = rows.map((g) => g.id).filter((i) => i < CUSTOM_ID_BASE);
  if (ids.length && catalogConfigured()) {
    for (let i = 0; i < ids.length; i += 200) {
      const part = ids.slice(i, i + 200);
      try {
        const res = await igdbQuery('games', `fields genres.name,collections.id,collections.name,cover.image_id; where id = (${part.join(',')}); limit 200;`, 7 * 86400);
        for (const r of res) info.set(r.id, r);
      } catch { /* the diary works without genres */ }
    }
  }
  const genres = new Map();
  const series = new Map();
  const platforms = new Map();
  const add = (m, key, name, rating, gameId = null) => {
    const x = m.get(key) ?? { name, count: 0, rated: 0, sum: 0, gameId };
    x.count++; if (rating != null) { x.rated++; x.sum += rating; }
    m.set(key, x);
  };
  const entries = rows.map((g) => {
    const i = info.get(g.id);
    const gs = (i?.genres ?? []).map((x) => x?.name).filter(Boolean);
    for (const n of gs) add(genres, n, n, g.rating);
    for (const c of i?.collections ?? []) if (c?.id && c?.name) add(series, c.id, c.name, g.rating, g.id);
    const completedPlatforms = [...new Set(String(g.completed_on ?? '').split('\n').map((x) => x.trim()).filter(Boolean))];
    for (const p of completedPlatforms) add(platforms, p, p, g.rating);
    return {
      id: g.id, name: g.name ?? null, rating: g.rating ?? null, note: own && g.note ? String(g.note).slice(0, 400) : null,
      completedAt: g.completed_at, platform: completedPlatforms.join(', ') || null, platforms: completedPlatforms, releaseYear: g.release_year ?? null, seconds: Number(g.secs),
      cover: i?.cover?.image_id ? `https://images.igdb.com/igdb/image/upload/t_cover_small/${i.cover.image_id}.jpg` : null,
      genres: gs.slice(0, 3),
    };
  });
  const list = (m, n) => [...m.entries()].map(([key, x]) => ({
    id: typeof key === 'number' ? key : undefined, gameId: x.gameId ?? undefined, name: x.name, count: x.count, avgRating: x.rated ? Math.round((x.sum / x.rated) * 10) / 10 : null,
  })).sort((a, b) => b.count - a.count || (b.avgRating ?? 0) - (a.avgRating ?? 0)).slice(0, n);
  const rated = entries.filter((e) => e.rating != null);
  return {
    year: year || null, total: entries.length,
    avgRating: rated.length ? Math.round((rated.reduce((a, e) => a + e.rating, 0) / rated.length) * 10) / 10 : null,
    seconds: entries.reduce((a, e) => a + e.seconds, 0),
    byGenre: list(genres, 12), bySeries: list(series, 12), byPlatform: list(platforms, 8),
    entries,
  };
}

function diaryYear(q) {
  const now = new Date(Date.now() + 3 * 3600000).getUTCFullYear();
  const year = q?.year === undefined || q.year === 'all' ? 0 : Number(q.year);
  if (!Number.isInteger(year) || (year !== 0 && (year < 1970 || year > now + 1))) throw httpError(400, 'invalid_year');
  return year;
}

app.get('/v1/me/diary', { preHandler: authenticate }, async (req) => diaryOf(req.userId, diaryYear(req.query)));

app.get('/v1/users/:id/diary', { preHandler: authenticate }, async (req) => {
  if (!/^[0-9a-f-]{36}$/i.test(req.params.id)) throw httpError(404, 'not_found');
  const u = await pool.query('SELECT library_public FROM users WHERE id = $1 AND banned_at IS NULL', [req.params.id]);
  if (!u.rowCount) throw httpError(404, 'not_found');
  if (!u.rows[0].library_public && req.params.id !== req.userId) throw httpError(403, 'library_hidden');
  // personal notes stay private: someone else's diary shows dates, ratings and play time only
  return diaryOf(req.params.id, diaryYear(req.query), req.params.id === req.userId);
});
