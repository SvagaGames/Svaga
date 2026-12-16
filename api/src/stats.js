// "Svaga Archive statistics": how big the catalog is and what the whole community plays.
// The heavy numbers are counted in the background every 30 minutes and kept in community_stats,
// so opening the page never runs the big queries. Play time counts only hours the players gave
// themselves (per game, by hand or from a session); nothing is guessed from average game length.
import { app, pool, authenticate, avatarVersion, NAME_SQL, authOptional } from './core.js';
import { catalogConfigured, igdbQuery, gamesByIds, platformRows, LEGACY_MOBILE, JAVA_ID } from './catalog.js';

const LIB = `(ug.status IS NOT NULL OR ug.favorite) AND coalesce(ug.status, '') <> 'wont_play'`;
const one = async (sql, args = []) => (await pool.query(sql, args)).rows[0];

async function catalogPart() {
  const out = { games: null, platforms: null, byPlatform: [] };
  const custom = Number((await one('SELECT count(*)::int AS n FROM custom_games')).n);
  let rows = [];
  try { rows = await platformRows(); } catch { rows = []; }
  if (rows.length) {
    out.platforms = rows.length;
    out.byPlatform = rows.filter((p) => p.games > 0)
      .sort((a, b) => b.games - a.games).slice(0, 12)
      .map((p) => ({ id: p.id, name: p.short || p.name, games: p.games }));
  }
  if (catalogConfigured()) {
    try {
      const c = await igdbQuery('games/count', 'where version_parent = null;', 24 * 3600);
      if (Number.isInteger(c?.count)) out.games = c.count + custom;
    } catch { /* the catalog is down: show the rest */ }
  }
  return out;
}

async function compute() {
  const users = await one(`SELECT count(*)::int AS n,
      count(*) FILTER (WHERE created_at >= now() - interval '30 days')::int AS new30 FROM users WHERE banned_at IS NULL`);
  const tracker = await one(`SELECT
      count(*)::int AS added,
      count(DISTINCT ug.igdb_id)::int AS unique_games,
      count(*) FILTER (WHERE ug.status = 'completed')::int AS completed,
      count(DISTINCT ug.igdb_id) FILTER (WHERE ug.status = 'completed')::int AS completed_unique,
      count(*) FILTER (WHERE ug.status = 'playing')::int AS playing,
      count(*) FILTER (WHERE ug.status = 'backlog')::int AS backlog,
      count(*) FILTER (WHERE ug.status = 'dropped')::int AS dropped,
      count(*) FILTER (WHERE ug.rating IS NOT NULL)::int AS ratings,
      count(*) FILTER (WHERE ug.note IS NOT NULL AND btrim(ug.note) <> '')::int AS notes
    FROM user_games ug JOIN users u ON u.id = ug.user_id
   WHERE u.banned_at IS NULL AND ${LIB}`);
  const reviews = await one('SELECT count(*)::int AS n FROM game_comments');
  const time = await one(`SELECT coalesce(sum(p.seconds), 0)::bigint AS secs, count(DISTINCT p.user_id)::int AS players
    FROM user_playtime p JOIN users u ON u.id = p.user_id WHERE u.banned_at IS NULL`);

  // popular games: most additions to libraries
  const top = (await pool.query(`SELECT ug.igdb_id AS id, count(*)::int AS n,
      count(*) FILTER (WHERE ug.status = 'completed')::int AS done
    FROM user_games ug JOIN users u ON u.id = ug.user_id
   WHERE u.banned_at IS NULL AND ${LIB}
   GROUP BY ug.igdb_id ORDER BY n DESC, done DESC, ug.igdb_id LIMIT 10`)).rows;
  // the game people spent the most time in
  const longest = (await pool.query(`SELECT p.igdb_id AS id, sum(p.seconds)::bigint AS secs, count(*)::int AS players
    FROM user_playtime p JOIN users u ON u.id = p.user_id WHERE u.banned_at IS NULL
   GROUP BY p.igdb_id ORDER BY secs DESC LIMIT 1`)).rows[0];
  let games = [];
  try { games = await gamesByIds([...new Set([...top.map((x) => x.id), ...(longest ? [longest.id] : [])])]); } catch { games = []; }
  const meta = new Map((await pool.query(
    `SELECT game_id AS id, name FROM game_meta WHERE game_id = ANY($1)
     UNION ALL SELECT id, name FROM custom_games WHERE id = ANY($1)`, [[...top.map((x) => x.id), longest?.id ?? 0]])).rows.map((r) => [r.id, r.name]));
  const card = (id) => {
    const g = games.find((x) => x.id === id);
    return { id, name: g?.name ?? meta.get(id) ?? `#${id}`, cover: g?.coverSmall ?? g?.cover ?? null };
  };

  // popular platforms: the platforms of the games in libraries (the one it was completed on, if the player said)
  const plat = (await pool.query(`
    WITH lib AS (
      SELECT ug.user_id, ug.igdb_id FROM user_games ug JOIN users u ON u.id = ug.user_id WHERE u.banned_at IS NULL AND ${LIB}),
    gp AS (
      SELECT game_id, unnest(platform_ids) AS pid FROM game_meta
      UNION SELECT game_id, platform_id FROM game_extra_platforms
      UNION SELECT cg.id, (p->>'id')::int FROM custom_games cg, jsonb_array_elements(cg.platforms) p)
    SELECT CASE WHEN gp.pid = ${LEGACY_MOBILE} THEN ${JAVA_ID} ELSE gp.pid END AS pid,
           count(DISTINCT lib.user_id)::int AS users, count(DISTINCT lib.igdb_id)::int AS games
      FROM lib JOIN gp ON gp.game_id = lib.igdb_id
     GROUP BY 1 ORDER BY users DESC, games DESC LIMIT 10`)).rows;
  const pnames = new Map((await pool.query('SELECT id, name, short FROM platform_info WHERE id = ANY($1)', [plat.map((p) => p.pid)]))
    .rows.map((r) => [r.id, r.short || r.name]));

  // people: hours (only those who show their library) and activity over the last 30 days
  const hours = (await pool.query(`SELECT u.id, ${NAME_SQL} AS name, u.avatar_at, sum(p.seconds)::bigint AS secs
    FROM user_playtime p JOIN users u ON u.id = p.user_id
   WHERE u.banned_at IS NULL AND u.library_public
   GROUP BY u.id ORDER BY secs DESC LIMIT 10`)).rows;
  const active = (await pool.query(`SELECT u.id, ${NAME_SQL} AS name, u.avatar_at, count(*)::int AS days
    FROM activity_days a JOIN users u ON u.id = a.user_id
   WHERE u.banned_at IS NULL AND a.day >= current_date - 30
   GROUP BY u.id ORDER BY days DESC, max(a.day) DESC LIMIT 10`)).rows;
  const person = (x, value) => ({ id: x.id, name: x.name, avatarVersion: avatarVersion(x.avatar_at), value });

  // by year: games added and completed, new players
  const years = (await pool.query(`
    SELECT y::int AS year,
      (SELECT count(*) FROM user_games WHERE added_at >= make_date(y, 1, 1) AND added_at < make_date(y + 1, 1, 1))::int AS added,
      (SELECT count(*) FROM user_games WHERE status = 'completed' AND completed_at >= make_date(y, 1, 1) AND completed_at < make_date(y + 1, 1, 1))::int AS completed,
      (SELECT count(*) FROM users WHERE created_at >= make_date(y, 1, 1) AND created_at < make_date(y + 1, 1, 1))::int AS users
    FROM generate_series(extract(year FROM now())::int - 4, extract(year FROM now())::int) y ORDER BY y`)).rows
    .filter((r) => r.added || r.completed || r.users);
  // growth: players and completions per month, the last 12 months
  const months = (await pool.query(`
    SELECT to_char(m, 'YYYY-MM') AS month,
      (SELECT count(*) FROM users WHERE created_at < m + interval '1 month')::int AS users,
      (SELECT count(*) FROM user_games WHERE status = 'completed' AND completed_at >= m AND completed_at < m + interval '1 month')::int AS completed
    FROM generate_series(date_trunc('month', now()) - interval '11 months', date_trunc('month', now()), interval '1 month') m
    ORDER BY m`)).rows;

  const secs = Number(time.secs);
  return {
    updatedAt: new Date().toISOString(),
    catalog: await catalogPart(),
    users: users.n, newUsers30: users.new30,
    tracker: {
      added: tracker.added, unique: tracker.unique_games, completed: tracker.completed, completedUnique: tracker.completed_unique,
      playing: tracker.playing, backlog: tracker.backlog, dropped: tracker.dropped,
      ratings: tracker.ratings, notes: tracker.notes, reviews: reviews.n,
    },
    playtime: { seconds: secs, players: time.players, perPlayer: time.players ? Math.round(secs / time.players) : 0 },
    topGames: top.map((x) => ({ ...card(x.id), count: x.n, completed: x.done })),
    longest: longest ? { ...card(longest.id), seconds: Number(longest.secs), players: longest.players } : null,
    topPlatforms: plat.map((p) => ({ id: p.pid, name: pnames.get(p.pid) ?? `#${p.pid}`, users: p.users, games: p.games })),
    topHours: hours.map((x) => person(x, Number(x.secs))),
    topActive: active.map((x) => person(x, x.days)),
    years, months,
  };
}

let running = null;
export async function refreshCommunityStats() {
  if (running) return running;
  running = (async () => {
    const data = await compute();
    await pool.query(
      `INSERT INTO community_stats (key, data, at) VALUES ('all', $1, now())
       ON CONFLICT (key) DO UPDATE SET data = EXCLUDED.data, at = now()`, [JSON.stringify(data)]);
    return data;
  })().finally(() => { running = null; });
  return running;
}

app.get('/v1/stats/community', { preHandler: authOptional }, async () => {
  const r = (await pool.query("SELECT data, at FROM community_stats WHERE key = 'all'")).rows[0];
  if (!r) return refreshCommunityStats();
  if (Date.now() - new Date(r.at).getTime() > 30 * 60000) refreshCommunityStats().catch(() => {});
  return r.data;
});

export function startCommunityStats() {
  const tick = () => refreshCommunityStats().catch((e) => app.log.warn({ err: e.message }, 'community stats'));
  setTimeout(tick, 60 * 1000).unref();
  setInterval(tick, 30 * 60000).unref();
}
