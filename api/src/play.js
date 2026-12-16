// 0.12: "On this day" (anniversaries), the daily retro quiz and players' game lists.
import crypto from 'node:crypto';
import { app, pool, httpError, authenticate, notify, NAME_SQL, avatarVersion, intParam, UUID_RE, authOptional } from './core.js';
import { igdbQuery, gamesByIds, catalogConfigured, norm, platformRows } from './catalog.js';
import { evaluateLater } from './achievements.js';

const DAY = 86400;
const RETRO_PLATFORMS = '18,19,4,33,22,24,29,23,7,64,32,8,21,5,20,37,11,52,30,78,80,84';

/** The player's local date (the app sends its UTC offset in minutes in X-TZ-Offset). */
function localDate(req) {
  const off = Number(req.headers['x-tz-offset']);
  const ms = Date.now() + (Number.isFinite(off) && Math.abs(off) <= 14 * 60 ? off : 180) * 60000;
  return new Date(ms); // read with getUTC* methods
}
const ymd = (d) => d.toISOString().slice(0, 10);

async function gamesChunked(ids) {
  const out = [];
  for (let i = 0; i < ids.length; i += 50) out.push(...await gamesByIds(ids.slice(i, i + 50)).catch(() => []));
  return out;
}

// =====================================================================
// On this day
// =====================================================================

/** Games first released on this month and day in earlier years, most popular first. */
async function anniversaryIds(month, day, limit = 60) {
  const now = new Date();
  const ranges = [];
  for (let y = 1972; y < now.getUTCFullYear(); y++) {
    const from = Math.floor(Date.UTC(y, month - 1, day) / 1000);
    ranges.push(`(first_release_date >= ${from} & first_release_date < ${from + DAY})`);
  }
  const rows = await igdbQuery('games',
    `fields id,first_release_date,total_rating_count; where (${ranges.join(' | ')}) & version_parent = null & cover != null & total_rating_count > 3;`
    + ` sort total_rating_count desc; limit ${limit};`, DAY);
  return rows;
}

// Launch days of consoles and handhelds, only well-documented dates: [MM-DD, year, region, name, IGDB name pattern, IGDB id].
// Regions: JP, NA, EU, WW (worldwide). A console may appear on several days (its launch in each region).
const CONSOLE_LAUNCHES = [
  ['09-11', 1977, 'NA', 'Atari 2600', /^atari 2600$/, 59],
  ['04-28', 1980, 'JP', 'Game & Watch', /^game & watch$/, 307],
  ['07-15', 1983, 'JP', 'Nintendo Famicom', /^family computer$/, 99],
  ['07-15', 1983, 'JP', 'Sega SG-1000', /^sg-1000$/, 84],
  ['10-18', 1985, 'NA', 'Nintendo Entertainment System', /^nintendo entertainment system$/, 18],
  ['10-20', 1985, 'JP', 'Sega Mark III (Master System)', /^sega master system/, 64],
  ['10-30', 1987, 'JP', 'PC Engine', /pc engine/, 86],
  ['10-29', 1988, 'JP', 'Sega Mega Drive', /mega drive/, 29],
  ['04-21', 1989, 'JP', 'Game Boy', /^game boy$/, 33],
  ['07-31', 1989, 'NA', 'Game Boy', /^game boy$/, 33],
  ['08-14', 1989, 'NA', 'Sega Genesis', /mega drive/, 29],
  ['08-29', 1989, 'NA', 'TurboGrafx-16', /turbografx/, 86],
  ['10-06', 1990, 'JP', 'Sega Game Gear', /game gear/, 35],
  ['11-21', 1990, 'JP', 'Super Famicom', /^super famicom$/, 58],
  ['11-30', 1990, 'EU', 'Sega Mega Drive', /mega drive/, 29],
  ['08-23', 1991, 'NA', 'Super Nintendo', /^super nintendo entertainment system$/, 19],
  ['12-12', 1991, 'JP', 'Sega Mega-CD', /^sega cd$/, 78],
  ['10-04', 1993, 'NA', '3DO', /^3do/, 50],
  ['11-23', 1993, 'NA', 'Atari Jaguar', /^atari jaguar$/, 62],
  ['11-21', 1994, 'NA', 'Sega 32X', /^sega 32x$/, 30],
  ['11-22', 1994, 'JP', 'Sega Saturn', /^sega saturn$/, 32],
  ['12-03', 1994, 'JP', 'PlayStation', /^playstation$/, 7],
  ['07-21', 1995, 'JP', 'Virtual Boy', /^virtual boy$/, 87],
  ['09-09', 1995, 'NA', 'PlayStation', /^playstation$/, 7],
  ['09-29', 1995, 'EU', 'PlayStation', /^playstation$/, 7],
  ['06-23', 1996, 'JP', 'Nintendo 64', /^nintendo 64$/, 4],
  ['09-29', 1996, 'NA', 'Nintendo 64', /^nintendo 64$/, 4],
  ['10-21', 1998, 'JP', 'Game Boy Color', /^game boy color$/, 22],
  ['11-27', 1998, 'JP', 'Sega Dreamcast', /^dreamcast$/, 23],
  ['03-04', 1999, 'JP', 'WonderSwan', /^wonderswan$/, 57],
  ['09-09', 1999, 'NA', 'Sega Dreamcast', /^dreamcast$/, 23],
  ['12-01', 1999, 'JP', 'Nintendo 64DD', /64dd/, 416],
  ['03-04', 2000, 'JP', 'PlayStation 2', /^playstation 2$/, 8],
  ['10-26', 2000, 'NA', 'PlayStation 2', /^playstation 2$/, 8],
  ['03-21', 2001, 'JP', 'Game Boy Advance', /^game boy advance$/, 24],
  ['06-11', 2001, 'NA', 'Game Boy Advance', /^game boy advance$/, 24],
  ['09-14', 2001, 'JP', 'Nintendo GameCube', /gamecube/, 21],
  ['11-15', 2001, 'NA', 'Xbox', /^xbox$/, 11],
  ['11-18', 2001, 'NA', 'Nintendo GameCube', /gamecube/, 21],
  ['10-07', 2003, 'WW', 'Nokia N-Gage', /^n-gage$/, 42],
  ['11-21', 2004, 'NA', 'Nintendo DS', /^nintendo ds$/, 20],
  ['12-02', 2004, 'JP', 'Nintendo DS', /^nintendo ds$/, 20],
  ['12-12', 2004, 'JP', 'PlayStation Portable', /^playstation portable$/, 38],
  ['11-22', 2005, 'NA', 'Xbox 360', /^xbox 360$/, 12],
  ['11-11', 2006, 'JP', 'PlayStation 3', /^playstation 3$/, 9],
  ['11-17', 2006, 'NA', 'PlayStation 3', /^playstation 3$/, 9],
  ['11-19', 2006, 'NA', 'Nintendo Wii', /^wii$/, 5],
  ['12-02', 2006, 'JP', 'Nintendo Wii', /^wii$/, 5],
  ['02-26', 2011, 'JP', 'Nintendo 3DS', /^nintendo 3ds$/, 37],
  ['12-17', 2011, 'JP', 'PlayStation Vita', /^playstation vita$/, 46],
  ['11-18', 2012, 'NA', 'Nintendo Wii U', /^wii u$/, 41],
  ['11-15', 2013, 'NA', 'PlayStation 4', /^playstation 4$/, 48],
  ['11-22', 2013, 'WW', 'Xbox One', /^xbox one$/, 49],
  ['03-03', 2017, 'WW', 'Nintendo Switch', /^nintendo switch$/, 130],
  ['11-10', 2020, 'WW', 'Xbox Series X|S', /^xbox series/, 169],
  ['11-12', 2020, 'WW', 'PlayStation 5', /^playstation 5$/, 167],
  ['02-25', 2022, 'WW', 'Steam Deck', /^steam deck$/, null],
  ['06-05', 2025, 'WW', 'Nintendo Switch 2', /^nintendo switch 2$/, null],
];

/** Consoles launched on this month and day in earlier years, with their catalog platform (for the logo and a tap). */
async function consoleAnniversaries(month, day, yearNow) {
  const key = `${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  const hits = CONSOLE_LAUNCHES.filter((c) => c[0] === key && c[1] < yearNow);
  if (!hits.length) return [];
  const rows = await platformRows().catch(() => []);
  return hits.map(([, year, region, name, re, id]) => {
    const p = rows.find((r) => re.test(String(r.name).toLowerCase())) ?? rows.find((r) => r.id === id);
    return { name, region, year, yearsAgo: yearNow - year, platformId: p?.id ?? null, logo: p?.logo ?? null };
  }).sort((a, b) => (b.yearsAgo % 5 === 0) - (a.yearsAgo % 5 === 0) || a.year - b.year);
}

app.get('/v1/onthisday', { preHandler: authOptional }, async (req) => {
  const d = localDate(req);
  const month = d.getUTCMonth() + 1;
  const day = d.getUTCDate();
  if (!catalogConfigured()) return { date: null, items: [], platforms: await consoleAnniversaries(month, day, d.getUTCFullYear()) };
  const platforms = await consoleAnniversaries(month, day, d.getUTCFullYear());
  const rows = await anniversaryIds(month, day).catch(() => []);
  const mine = new Set((await pool.query(
    'SELECT igdb_id FROM user_games WHERE user_id = $1 AND igdb_id = ANY($2)', [req.userId, rows.map((r) => r.id)])).rows.map((x) => x.igdb_id));
  const games = await gamesChunked(rows.map((r) => r.id));
  const yearNow = d.getUTCFullYear();
  const items = games.map((g) => {
    const y = Number(String(g.releaseDate ?? '').slice(0, 4));
    return { ...g, yearsAgo: y ? yearNow - y : null, inLibrary: mine.has(g.id) };
  }).filter((g) => g.yearsAgo > 0)
    // my games first, then round anniversaries (10, 20, 25, 30...), then popularity (the IGDB order)
    .map((g, i) => ({ g, score: (g.inLibrary ? 1000 : 0) + (g.yearsAgo % 5 === 0 ? 200 : 0) - i }))
    .sort((a, b) => b.score - a.score).map((x) => x.g).slice(0, 30);
  return { date: `${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`, items, platforms };
});

// Once a day: a notification about anniversaries of games the player keeps (favourites, completed, playing).
async function anniversaryNotifications() {
  if (!catalogConfigured()) return;
  const msk = new Date(Date.now() + 3 * 3600 * 1000);
  if (msk.getUTCHours() < 10) return; // after 10:00 Moscow time, not at night
  const today = ymd(msk);
  const st = (await pool.query("SELECT data FROM sync_state WHERE key = 'anniversary'")).rows[0];
  if (st?.data?.day === today) return;
  await pool.query(
    `INSERT INTO sync_state (key, data, at) VALUES ('anniversary', $1, now())
     ON CONFLICT (key) DO UPDATE SET data = EXCLUDED.data, at = now()`, [JSON.stringify({ day: today })]);
  const rows = await anniversaryIds(msk.getUTCMonth() + 1, msk.getUTCDate(), 500).catch(() => []);
  if (!rows.length) return;
  const year = new Map(rows.map((r) => [r.id, new Date(r.first_release_date * 1000).getUTCFullYear()]));
  const owners = await pool.query(
    `SELECT ug.user_id, ug.igdb_id FROM user_games ug JOIN users u ON u.id = ug.user_id AND u.banned_at IS NULL
      WHERE ug.igdb_id = ANY($1) AND (ug.favorite OR ug.status IN ('completed', 'playing'))`, [[...year.keys()]]);
  if (!owners.rowCount) return;
  const names = new Map((await gamesChunked([...new Set(owners.rows.map((x) => x.igdb_id))])).map((g) => [g.id, g.name]));
  const perUser = new Map();
  for (const o of owners.rows) {
    const n = perUser.get(o.user_id) ?? 0;
    if (n >= 2) continue; // at most two a day
    perUser.set(o.user_id, n + 1);
    await notify(o.user_id, 'anniversary', {
      gameId: o.igdb_id, name: names.get(o.igdb_id) ?? '', years: msk.getUTCFullYear() - year.get(o.igdb_id),
    }).catch(() => {});
  }
}

// =====================================================================
// Daily retro quiz: guess the game by a screenshot. The picture starts zoomed in and opens up with every miss.
// =====================================================================

export const QUIZ_ATTEMPTS = 5;
const QUIZ_POINTS = [100, 70, 50, 30, 15];

async function quizPool() {
  const rows = await igdbQuery('games',
    `fields id; where platforms = (${RETRO_PLATFORMS}) & first_release_date < 1230768000 & total_rating_count > 25`
    + ' & screenshots != null & version_parent = null & parent_game = null; sort total_rating_count desc; limit 500;', 7 * DAY);
  return rows.map((r) => r.id);
}

/** The puzzle of a date: chosen once and kept, so every player gets the same one. */
async function quizOf(day) {
  const have = (await pool.query('SELECT * FROM quiz_days WHERE day = $1', [day])).rows[0];
  if (have) return have;
  const ids = await quizPool();
  if (!ids.length) throw httpError(503, 'catalog_unavailable');
  const recent = new Set((await pool.query(
    "SELECT game_id FROM quiz_days WHERE day > $1::date - interval '180 days'", [day])).rows.map((x) => x.game_id));
  const h = crypto.createHash('sha256').update(`svaga-quiz-${day}`).digest();
  let idx = h.readUInt32BE(0) % ids.length;
  for (let k = 0; k < ids.length && recent.has(ids[idx]); k++) idx = (idx + 1) % ids.length;
  const [g] = await gamesByIds([ids[idx]]);
  if (!g || !g.screenshots?.length) throw httpError(503, 'catalog_unavailable');
  const shot = g.screenshots[h.readUInt8(4) % g.screenshots.length].replace('t_screenshot_big', 't_screenshot_huge');
  const row = {
    day, game_id: g.id, name: g.name, image: shot,
    fx: 0.25 + (h.readUInt8(5) / 255) * 0.5, fy: 0.25 + (h.readUInt8(6) / 255) * 0.5,
    year: g.releaseDate ? Number(g.releaseDate.slice(0, 4)) : null,
    platform: g.platforms?.[0] ?? null, genre: g.genres?.[0] ?? null, developer: g.developers?.[0] ?? null,
  };
  await pool.query(
    `INSERT INTO quiz_days (day, game_id, name, image, fx, fy, year, platform, genre, developer)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) ON CONFLICT (day) DO NOTHING`,
    [row.day, row.game_id, row.name, row.image, row.fx, row.fy, row.year, row.platform, row.genre, row.developer]);
  return (await pool.query('SELECT * FROM quiz_days WHERE day = $1', [day])).rows[0];
}

async function quizStreak(userId, day) {
  const r = await pool.query(
    `SELECT day FROM quiz_results WHERE user_id = $1 AND solved AND day <= $2 ORDER BY day DESC LIMIT 400`, [userId, day]);
  let streak = 0;
  let expect = new Date(`${day}T00:00:00Z`);
  for (const x of r.rows) {
    const d = new Date(x.day);
    const diff = Math.round((expect - Date.UTC(d.getFullYear(), d.getMonth(), d.getDate())) / 86400000);
    if (diff === 0 || (streak === 0 && diff === 1)) {
      streak++;
      expect = new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) - 86400000);
    } else break;
  }
  return streak;
}

async function quizState(userId, day) {
  const q = await quizOf(day);
  const res = (await pool.query('SELECT * FROM quiz_results WHERE user_id = $1 AND day = $2', [userId, day])).rows[0];
  const attempts = res?.attempts ?? 0;
  const finished = Boolean(res?.finished);
  const guesses = res?.guesses ?? [];
  const names = guesses.length ? new Map((await gamesChunked(guesses)).map((g) => [g.id, g.name])) : new Map();
  const hints = {};
  if (attempts >= 1 || finished) hints.year = q.year;
  if (attempts >= 2 || finished) hints.platform = q.platform;
  if (attempts >= 3 || finished) hints.genre = q.genre;
  if (attempts >= 4 || finished) hints.developer = q.developer;
  const today = (await pool.query(
    'SELECT count(*)::int AS played, count(*) FILTER (WHERE solved)::int AS solved FROM quiz_results WHERE day = $1 AND finished', [day])).rows[0];
  return {
    day, image: q.image, focus: { x: q.fx, y: q.fy }, maxAttempts: QUIZ_ATTEMPTS,
    attempts, finished, solved: Boolean(res?.solved), points: res?.points ?? 0,
    guesses: guesses.map((id) => ({ gameId: id, name: names.get(id) ?? '' })),
    hints, answer: finished ? (await gamesByIds([q.game_id]))[0] ?? { id: q.game_id, name: q.name } : null,
    streak: await quizStreak(userId, day), playedToday: today.played, solvedToday: today.solved,
  };
}

app.get('/v1/quiz/today', { preHandler: authenticate }, async (req) => {
  if (!catalogConfigured()) throw httpError(503, 'catalog_unavailable');
  return quizState(req.userId, ymd(localDate(req)));
});

app.post('/v1/quiz/today/guess', { preHandler: authenticate, config: { rateLimit: { max: 30, timeWindow: '1 minute' } } }, async (req) => {
  const gameId = Number(req.body?.gameId);
  if (!Number.isInteger(gameId) || gameId <= 0) throw httpError(400, 'invalid_game');
  const day = ymd(localDate(req));
  const q = await quizOf(day);
  const cur = (await pool.query('SELECT * FROM quiz_results WHERE user_id = $1 AND day = $2', [req.userId, day])).rows[0];
  if (cur?.finished) return quizState(req.userId, day);
  if ((cur?.guesses ?? []).includes(gameId)) return quizState(req.userId, day);
  let right = gameId === q.game_id;
  if (!right) {
    // a port or remaster with the same name counts too
    const [g] = await gamesByIds([gameId]).catch(() => []);
    right = Boolean(g && norm(g.name) === norm(q.name));
  }
  const attempts = (cur?.attempts ?? 0) + 1;
  const finished = right || attempts >= QUIZ_ATTEMPTS;
  const points = right ? QUIZ_POINTS[attempts - 1] ?? 10 : 0;
  await pool.query(
    `INSERT INTO quiz_results (user_id, day, attempts, guesses, solved, finished, points, finished_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, CASE WHEN $6 THEN now() END)
     ON CONFLICT (user_id, day) DO UPDATE SET attempts = EXCLUDED.attempts, guesses = EXCLUDED.guesses,
       solved = EXCLUDED.solved, finished = EXCLUDED.finished, points = EXCLUDED.points, finished_at = EXCLUDED.finished_at`,
    [req.userId, day, attempts, [...(cur?.guesses ?? []), gameId], right, finished, points]);
  if (right) evaluateLater(req.userId);
  return quizState(req.userId, day);
});

app.get('/v1/quiz/leaderboard', { preHandler: authenticate }, async (req) => {
  const week = req.query?.period !== 'all';
  const r = await pool.query(
    `WITH s AS (SELECT user_id, sum(points)::int AS pts, count(*) FILTER (WHERE solved)::int AS solved
                  FROM quiz_results WHERE finished ${week ? "AND day > current_date - 7" : ''} GROUP BY user_id),
          ranked AS (SELECT *, rank() OVER (ORDER BY pts DESC, solved DESC) AS rk FROM s WHERE pts > 0)
     SELECT r.*, ${NAME_SQL} AS name, u.avatar_at, coalesce(p.level, 1) AS level
       FROM ranked r JOIN users u ON u.id = r.user_id AND u.banned_at IS NULL LEFT JOIN user_points p ON p.user_id = r.user_id
      WHERE r.rk <= 50 OR r.user_id = $1 ORDER BY r.rk LIMIT 51`, [req.userId]);
  const items = r.rows.map((x) => ({
    rank: Number(x.rk), userId: x.user_id, name: x.name, avatarVersion: avatarVersion(x.avatar_at), level: x.level,
    value: x.pts, solved: x.solved, me: x.user_id === req.userId,
  }));
  return { period: week ? 'week' : 'all', items: items.filter((x) => x.rank <= 50), me: items.find((x) => x.me) ?? null };
});

// =====================================================================
// Game lists ("Best GBA RPGs", "My Dendy childhood"): players make them, others like them.
// =====================================================================

const MAX_LISTS = 50;
const MAX_ITEMS = 200;
const listId = (v) => {
  const id = Number(v);
  if (!Number.isInteger(id) || id <= 0) throw httpError(404, 'not_found');
  return id;
};
const cleanText = (v, max) => {
  const s = String(v ?? '').replace(/\s+/g, ' ').trim();
  return s ? s.slice(0, max) : null;
};

const LIST_SQL = `
  SELECT l.id, l.title, l.description, l.public, l.created_at, l.updated_at, l.user_id,
         ${NAME_SQL} AS owner_name, u.avatar_at,
         (SELECT count(*) FROM user_list_items i WHERE i.list_id = l.id)::int AS count,
         (SELECT count(*) FROM list_likes k WHERE k.list_id = l.id)::int AS likes,
         EXISTS (SELECT 1 FROM list_likes k WHERE k.list_id = l.id AND k.user_id = $1) AS liked,
         (SELECT coalesce(array_agg(game_id ORDER BY position, added_at), '{}') FROM
            (SELECT game_id, position, added_at FROM user_list_items i WHERE i.list_id = l.id ORDER BY position, added_at LIMIT 4) t) AS preview
    FROM user_lists l JOIN users u ON u.id = l.user_id AND u.banned_at IS NULL`;

const listOut = (x, me) => ({
  id: Number(x.id), title: x.title, description: x.description, public: x.public, count: x.count, likes: x.likes,
  liked: x.liked, preview: x.preview ?? [], updatedAt: x.updated_at, mine: x.user_id === me,
  owner: { id: x.user_id, name: x.owner_name, avatarVersion: avatarVersion(x.avatar_at) },
});

async function ownList(id, userId) {
  const r = await pool.query('SELECT id FROM user_lists WHERE id = $1 AND user_id = $2', [id, userId]);
  if (!r.rowCount) throw httpError(404, 'not_found');
}
const touchList = (id) => pool.query('UPDATE user_lists SET updated_at = now() WHERE id = $1', [id]);

app.get('/v1/lists/popular', { preHandler: authOptional }, async (req) => {
  const offset = intParam(req.query?.offset, 0, 2000);
  const r = await pool.query(
    `${LIST_SQL} WHERE l.public AND (SELECT count(*) FROM user_list_items i WHERE i.list_id = l.id) >= 3
     ORDER BY (SELECT count(*) FROM list_likes k WHERE k.list_id = l.id AND k.created_at > now() - interval '30 days') DESC,
              likes DESC, l.updated_at DESC LIMIT 30 OFFSET $2`, [req.userId, offset]);
  return { items: r.rows.map((x) => listOut(x, req.userId)) };
});

app.get('/v1/me/lists', { preHandler: authenticate }, async (req) => {
  const r = await pool.query(`${LIST_SQL} WHERE l.user_id = $1 ORDER BY l.updated_at DESC`, [req.userId]);
  // which of my lists already hold this game (for the "add to list" sheet)
  const gid = Number(req.query?.gameId);
  const holding = Number.isInteger(gid) && gid > 0
    ? new Set((await pool.query(
      'SELECT i.list_id FROM user_list_items i JOIN user_lists l ON l.id = i.list_id WHERE l.user_id = $1 AND i.game_id = $2',
      [req.userId, gid])).rows.map((x) => Number(x.list_id)))
    : new Set();
  return { items: r.rows.map((x) => ({ ...listOut(x, req.userId), hasGame: holding.has(Number(x.id)) })) };
});

app.get('/v1/users/:id/lists', { preHandler: authenticate }, async (req) => {
  if (!UUID_RE.test(req.params.id)) throw httpError(404, 'not_found');
  const r = await pool.query(
    `${LIST_SQL} WHERE l.user_id = $2 AND (l.public OR l.user_id = $1) ORDER BY l.updated_at DESC`, [req.userId, req.params.id]);
  return { items: r.rows.map((x) => listOut(x, req.userId)) };
});

app.get('/v1/lists/:id', { preHandler: authOptional }, async (req) => {
  const id = listId(req.params.id);
  const r = await pool.query(`${LIST_SQL} WHERE l.id = $2 AND (l.public OR l.user_id = $1)`, [req.userId, id]);
  if (!r.rowCount) throw httpError(404, 'not_found');
  const items = await pool.query(
    'SELECT game_id, note FROM user_list_items WHERE list_id = $1 ORDER BY position, added_at', [id]);
  return { ...listOut(r.rows[0], req.userId), items: items.rows.map((x) => ({ gameId: x.game_id, note: x.note })) };
});

app.post('/v1/lists', { preHandler: authenticate, config: { rateLimit: { max: 20, timeWindow: '1 minute' } } }, async (req) => {
  const title = cleanText(req.body?.title, 80);
  if (!title) throw httpError(400, 'invalid_title');
  const n = (await pool.query('SELECT count(*)::int AS n FROM user_lists WHERE user_id = $1', [req.userId])).rows[0].n;
  if (n >= MAX_LISTS) throw httpError(409, 'too_many_lists');
  const r = await pool.query(
    'INSERT INTO user_lists (user_id, title, description, public) VALUES ($1, $2, $3, $4) RETURNING id',
    [req.userId, title, cleanText(req.body?.description, 500), req.body?.public !== false]);
  const id = Number(r.rows[0].id);
  const gid = Number(req.body?.gameId);
  if (Number.isInteger(gid) && gid > 0) await pool.query('INSERT INTO user_list_items (list_id, game_id, position) VALUES ($1, $2, 0)', [id, gid]);
  evaluateLater(req.userId);
  return { id };
});

app.put('/v1/lists/:id', { preHandler: authenticate }, async (req) => {
  const id = listId(req.params.id);
  await ownList(id, req.userId);
  const title = req.body?.title === undefined ? undefined : cleanText(req.body.title, 80);
  if (title === null) throw httpError(400, 'invalid_title');
  await pool.query(
    `UPDATE user_lists SET title = coalesce($2, title),
            description = CASE WHEN $3::boolean THEN $4 ELSE description END,
            public = coalesce($5, public), updated_at = now() WHERE id = $1`,
    [id, title ?? null, req.body?.description !== undefined, cleanText(req.body?.description, 500),
      typeof req.body?.public === 'boolean' ? req.body.public : null]);
  evaluateLater(req.userId);
  return { ok: true };
});

app.delete('/v1/lists/:id', { preHandler: authenticate }, async (req) => {
  const id = listId(req.params.id);
  await ownList(id, req.userId);
  await pool.query('DELETE FROM user_lists WHERE id = $1', [id]);
  return { ok: true };
});

app.put('/v1/lists/:id/items/:gameId', { preHandler: authenticate }, async (req) => {
  const id = listId(req.params.id);
  const gid = Number(req.params.gameId);
  if (!Number.isInteger(gid) || gid <= 0) throw httpError(400, 'invalid_game');
  await ownList(id, req.userId);
  const n = (await pool.query('SELECT count(*)::int AS n, coalesce(max(position), 0) AS p FROM user_list_items WHERE list_id = $1', [id])).rows[0];
  const note = req.body?.note === undefined ? undefined : cleanText(req.body.note, 300);
  const exists = (await pool.query('SELECT 1 FROM user_list_items WHERE list_id = $1 AND game_id = $2', [id, gid])).rowCount;
  if (!exists && n.n >= MAX_ITEMS) throw httpError(409, 'list_full');
  await pool.query(
    `INSERT INTO user_list_items (list_id, game_id, position, note) VALUES ($1, $2, $3, $4)
     ON CONFLICT (list_id, game_id) DO UPDATE SET note = CASE WHEN $5::boolean THEN EXCLUDED.note ELSE user_list_items.note END`,
    [id, gid, n.p + 1, note ?? null, note !== undefined]);
  await touchList(id);
  evaluateLater(req.userId);
  return { ok: true };
});

app.delete('/v1/lists/:id/items/:gameId', { preHandler: authenticate }, async (req) => {
  const id = listId(req.params.id);
  await ownList(id, req.userId);
  await pool.query('DELETE FROM user_list_items WHERE list_id = $1 AND game_id = $2', [id, Number(req.params.gameId) || 0]);
  await touchList(id);
  return { ok: true };
});

app.put('/v1/lists/:id/order', { preHandler: authenticate }, async (req) => {
  const id = listId(req.params.id);
  await ownList(id, req.userId);
  const ids = (Array.isArray(req.body?.gameIds) ? req.body.gameIds : []).map(Number).filter((n) => Number.isInteger(n) && n > 0).slice(0, MAX_ITEMS);
  for (let i = 0; i < ids.length; i++) {
    await pool.query('UPDATE user_list_items SET position = $3 WHERE list_id = $1 AND game_id = $2', [id, ids[i], i]);
  }
  await touchList(id);
  return { ok: true };
});

app.post('/v1/lists/:id/like', { preHandler: authenticate, config: { rateLimit: { max: 60, timeWindow: '1 minute' } } }, async (req) => {
  const id = listId(req.params.id);
  const l = (await pool.query('SELECT user_id, title, public FROM user_lists WHERE id = $1', [id])).rows[0];
  if (!l || (!l.public && l.user_id !== req.userId)) throw httpError(404, 'not_found');
  const del = await pool.query('DELETE FROM list_likes WHERE list_id = $1 AND user_id = $2', [id, req.userId]);
  let liked = false;
  if (!del.rowCount) {
    await pool.query('INSERT INTO list_likes (list_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [id, req.userId]);
    liked = true;
    if (l.user_id !== req.userId) {
      const me = (await pool.query(`SELECT ${NAME_SQL} AS name FROM users u WHERE u.id = $1`, [req.userId])).rows[0];
      const dup = await pool.query(
        `SELECT 1 FROM notifications WHERE user_id = $1 AND kind = 'list_like' AND payload->>'listId' = $2
            AND payload->>'userId' = $3`, [l.user_id, String(id), req.userId]);
      if (!dup.rowCount) await notify(l.user_id, 'list_like', { listId: id, title: l.title, userId: req.userId, name: me?.name ?? '' }).catch(() => {});
    }
  }
  const n = (await pool.query('SELECT count(*)::int AS n FROM list_likes WHERE list_id = $1', [id])).rows[0].n;
  return { liked, likes: n };
});

export function startPlayJobs() {
  setTimeout(() => anniversaryNotifications().catch(() => {}), 3 * 60 * 1000).unref();
  setInterval(() => anniversaryNotifications().catch(() => {}), 30 * 60 * 1000).unref();
}

