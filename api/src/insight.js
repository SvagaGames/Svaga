// 1.2: how long to beat (IGDB time-to-beat), backlog forecast, taste compatibility between two players.
import { app, pool, httpError, authenticate, UUID_RE, CUSTOM_ID_BASE, authOptional } from './core.js';
import { igdbQuery, catalogConfigured } from './catalog.js';

// =====================================================================
// Time to beat: hours for the main story, main + extras and 100%. Kept in game_ttb (null row = IGDB has nothing).
// =====================================================================

async function fetchTtb(ids) {
  const need = ids.filter((id) => Number.isInteger(id) && id > 0 && id < CUSTOM_ID_BASE);
  if (!need.length || !catalogConfigured()) return;
  for (let i = 0; i < need.length; i += 200) {
    const part = need.slice(i, i + 200);
    const rows = await igdbQuery('game_time_to_beats',
      `fields game_id,hastily,normally,completely,count; where game_id = (${part.join(',')}); limit 500;`, 7 * 86400).catch(() => null);
    if (!rows) continue;
    const by = new Map(rows.map((r) => [r.game_id, r]));
    for (const id of part) {
      const r = by.get(id);
      await pool.query(
        `INSERT INTO game_ttb (game_id, hastily, normally, completely, votes, fetched_at) VALUES ($1, $2, $3, $4, $5, now())
         ON CONFLICT (game_id) DO UPDATE SET hastily = EXCLUDED.hastily, normally = EXCLUDED.normally,
           completely = EXCLUDED.completely, votes = EXCLUDED.votes, fetched_at = now()`,
        [id, r?.hastily ?? null, r?.normally ?? null, r?.completely ?? null, r?.count ?? 0]).catch(() => {});
    }
  }
}

const hours = (s) => (s ? Math.round((s / 3600) * 10) / 10 : null);
const ttbOut = (r) => (r ? { main: hours(r.hastily), extra: hours(r.normally), full: hours(r.completely), votes: r.votes ?? 0 } : null);

app.get('/v1/games/:id/ttb', { preHandler: authOptional }, async (req) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) throw httpError(404, 'not_found');
  let r = (await pool.query("SELECT * FROM game_ttb WHERE game_id = $1 AND fetched_at > now() - interval '30 days'", [id])).rows[0];
  if (!r) {
    await fetchTtb([id]);
    r = (await pool.query('SELECT * FROM game_ttb WHERE game_id = $1', [id])).rows[0];
  }
  const t = ttbOut(r);
  return { ttb: t && (t.main || t.extra || t.full) ? t : null };
});

/** The backlog in hours: "main story" time of every game in Backlog and Playing that IGDB knows. */
app.get('/v1/me/backlog-forecast', { preHandler: authenticate }, async (req) => {
  const ids = (await pool.query(
    "SELECT igdb_id FROM user_games WHERE user_id = $1 AND (status IN ('backlog', 'playing') OR (status = 'completed' AND planned_on IS NOT NULL))", [req.userId])).rows.map((x) => x.igdb_id);
  const known = new Set((await pool.query(
    "SELECT game_id FROM game_ttb WHERE game_id = ANY($1) AND fetched_at > now() - interval '30 days'", [ids])).rows.map((x) => x.game_id));
  const missing = ids.filter((id) => !known.has(id)).slice(0, 400);
  if (missing.length) await fetchTtb(missing);
  const r = (await pool.query(
    `SELECT count(*)::int AS games, count(coalesce(t.hastily, t.normally))::int AS known,
            coalesce(sum(coalesce(t.hastily, t.normally)), 0)::bigint AS secs
       FROM unnest($1::int[]) g(id) LEFT JOIN game_ttb t ON t.game_id = g.id`, [ids])).rows[0];
  const known2 = r.known || 0;
  const avg = known2 ? Number(r.secs) / known2 : 0;
  // games without data count at the average of the ones with data
  const total = Math.round((Number(r.secs) + avg * (r.games - known2)) / 3600);
  return { games: r.games, known: known2, hours: total, exactHours: Math.round(Number(r.secs) / 3600) };
});

// slowly fill time-to-beat for games in libraries, so achievements and forecasts have data
async function ttbBackfill() {
  if (!catalogConfigured()) return;
  const r = await pool.query(
    `SELECT DISTINCT ug.igdb_id FROM user_games ug LEFT JOIN game_ttb t ON t.game_id = ug.igdb_id
      WHERE ug.igdb_id < $1 AND (t.game_id IS NULL OR t.fetched_at < now() - interval '60 days') LIMIT 400`, [CUSTOM_ID_BASE]);
  await fetchTtb(r.rows.map((x) => x.igdb_id));
}

// =====================================================================
// Taste compatibility: how close two libraries are.
// =====================================================================

/** 0..100: shared games, agreement of ratings and of statuses, weighted by how much both have. */
export async function compatOf(a, b) {
  const rows = (await pool.query(
    `SELECT x.igdb_id, x.status AS sa, x.rating AS ra, x.favorite AS fa, y.status AS sb, y.rating AS rb, y.favorite AS fb
       FROM user_games x JOIN user_games y ON y.igdb_id = x.igdb_id AND y.user_id = $2
      WHERE x.user_id = $1 AND (x.status IS NOT NULL OR x.favorite) AND (y.status IS NOT NULL OR y.favorite)`, [a, b])).rows;
  const sizes = (await pool.query(
    `SELECT user_id, count(*)::int AS n FROM user_games WHERE user_id = ANY($1) AND (status IS NOT NULL OR favorite) GROUP BY user_id`,
    [[a, b]])).rows;
  const na = sizes.find((x) => x.user_id === a)?.n ?? 0;
  const nb = sizes.find((x) => x.user_id === b)?.n ?? 0;
  if (!na || !nb) return { percent: 0, shared: 0, rows };
  // overlap relative to the smaller library (a big library should not punish a small one)
  const overlap = rows.length / Math.min(na, nb);
  const rated = rows.filter((r) => r.ra && r.rb);
  const ratingAgree = rated.length ? 1 - rated.reduce((s, r) => s + Math.abs(r.ra - r.rb), 0) / (rated.length * 9) : null;
  const loved = (r, side) => (side === 'a' ? r.fa || r.ra >= 8 : r.fb || r.rb >= 8);
  const bothLove = rows.filter((r) => loved(r, 'a') && loved(r, 'b')).length;
  const loveA = rows.filter((r) => loved(r, 'a')).length;
  const loveB = rows.filter((r) => loved(r, 'b')).length;
  const loveAgree = loveA + loveB ? (2 * bothLove) / (loveA + loveB) : null;
  let score = Math.min(1, overlap * 2.2) * 0.45;
  score += (ratingAgree ?? 0.6) * 0.35;
  score += (loveAgree ?? 0.3) * 0.2;
  // few shared games = little evidence: pull towards the middle
  const confidence = Math.min(1, rows.length / 10);
  const percent = Math.round((score * confidence + 0.35 * (1 - confidence)) * 100);
  return { percent: Math.max(0, Math.min(99, percent)), shared: rows.length, rows };
}

app.get('/v1/users/:id/compat', { preHandler: authenticate }, async (req) => {
  const other = req.params.id;
  if (!UUID_RE.test(other) || other === req.userId) throw httpError(404, 'not_found');
  const u = (await pool.query('SELECT library_public FROM users WHERE id = $1 AND banned_at IS NULL', [other])).rows[0];
  if (!u) throw httpError(404, 'not_found');
  if (!u.library_public) return { hidden: true };
  const c = await compatOf(req.userId, other);
  const lovedBoth = c.rows.filter((r) => (r.fa || r.ra >= 8) && (r.fb || r.rb >= 8)).map((r) => r.igdb_id).slice(0, 12);
  // their best games that I don't have at all
  const theirs = (await pool.query(
    `SELECT igdb_id FROM user_games t WHERE t.user_id = $2 AND (t.favorite OR t.rating >= 8 OR t.status = 'completed')
        AND NOT EXISTS (SELECT 1 FROM user_games m WHERE m.user_id = $1 AND m.igdb_id = t.igdb_id)
      ORDER BY t.favorite DESC, t.rating DESC NULLS LAST, t.updated_at DESC LIMIT 12`, [req.userId, other])).rows.map((x) => x.igdb_id);
  const mine = (await pool.query(
    `SELECT igdb_id FROM user_games m WHERE m.user_id = $1 AND (m.favorite OR m.rating >= 8)
        AND NOT EXISTS (SELECT 1 FROM user_games t WHERE t.user_id = $2 AND t.igdb_id = m.igdb_id)
      ORDER BY m.favorite DESC, m.rating DESC NULLS LAST LIMIT 12`, [req.userId, other])).rows.map((x) => x.igdb_id);
  return { hidden: false, percent: c.percent, shared: c.shared, lovedBoth, theyHave: theirs, iHave: mine };
});

export function startInsightJobs() {
  setTimeout(() => ttbBackfill().catch(() => {}), 4 * 60 * 1000).unref();
  setInterval(() => ttbBackfill().catch(() => {}), 6 * 3600 * 1000).unref();
}
