// RetroAchievements: a user links their RA username; the server reads public RA data with the project's web API key
// (RA_API_KEY from https://retroachievements.org/settings), caches it for 15 minutes and can move beaten games to the library.
import { app, pool, env, httpError, authenticate, UUID_RE, touchActivity } from './core.js';
import { igdbQuery, catalogConfigured, norm } from './catalog.js';
import { evaluate, evaluateLater } from './achievements.js';

export const raConfigured = () => Boolean(env.RA_API_KEY);
const MEDIA = 'https://media.retroachievements.org';
const pic = (p) => (p ? (p.startsWith('http') ? p : `${MEDIA}${p.startsWith('/') ? '' : '/'}${p}`) : null);

async function ra(endpoint, params) {
  const q = new URLSearchParams({ ...params, y: env.RA_API_KEY }).toString();
  const r = await fetch(`https://retroachievements.org/API/${endpoint}.php?${q}`, {
    headers: { 'User-Agent': 'SvagaArchive/0.9 (+https://svagagames.github.io/svaga-archive/)' },
  });
  if (r.status === 401 || r.status === 403) throw httpError(502, 'ra_key_invalid');
  if (r.status === 404 || r.status === 422) throw httpError(404, 'ra_user_not_found');
  if (!r.ok) throw httpError(502, 'ra_unavailable');
  return r.json();
}

const BEATEN = new Set(['beaten-softcore', 'beaten-hardcore', 'completed', 'mastered']);

async function loadSummary(user) {
  const [profile, progress, recent] = await Promise.all([
    ra('API_GetUserProfile', { u: user }),
    ra('API_GetUserCompletionProgress', { u: user, c: '500', o: '0' }),
    ra('API_GetUserRecentAchievements', { u: user, m: String(30 * 24 * 60) }).catch(() => []),
  ]);
  if (!profile || !profile.User) throw httpError(404, 'ra_user_not_found');
  const games = (progress?.Results ?? []).map((g) => ({
    raId: g.GameID, title: g.Title, console: g.ConsoleName, consoleId: g.ConsoleID, icon: pic(g.ImageIcon),
    total: g.MaxPossible ?? 0, earned: g.NumAwarded ?? 0, earnedHardcore: g.NumAwardedHardcore ?? 0,
    award: g.HighestAwardKind ?? null, lastAt: g.MostRecentAwardedDate ?? null,
  }));
  return {
    user: profile.User, avatar: pic(profile.UserPic), memberSince: profile.MemberSince ?? null,
    points: profile.TotalPoints ?? 0, softPoints: profile.TotalSoftcorePoints ?? 0, truePoints: profile.TotalTruePoints ?? 0,
    presence: profile.RichPresenceMsg || null, motto: profile.Motto || null,
    gamesCount: progress?.Total ?? games.length,
    beaten: games.filter((g) => g.award && g.award.startsWith('beaten')).length,
    mastered: games.filter((g) => g.award === 'mastered' || g.award === 'completed').length,
    games,
    recent: (Array.isArray(recent) ? recent : []).slice(0, 30).map((a) => ({
      id: a.AchievementID, title: a.Title, description: a.Description, points: a.Points, hardcore: Boolean(a.HardcoreMode),
      badge: pic(a.BadgeURL ?? (a.BadgeName ? `/Badge/${a.BadgeName}.png` : null)), game: a.GameTitle, gameIcon: pic(a.GameIcon),
      console: a.ConsoleName, at: a.Date,
    })),
  };
}

async function summaryOf(userId, force = false) {
  const r = await pool.query('SELECT ra_user, cache, cached_at FROM user_ra WHERE user_id = $1', [userId]);
  const row = r.rows[0];
  if (!row) return null;
  if (!force && row.cache && row.cached_at && Date.now() - new Date(row.cached_at).getTime() < 15 * 60000) return row.cache;
  try {
    const s = await loadSummary(row.ra_user);
    await pool.query('UPDATE user_ra SET cache = $2, cached_at = now() WHERE user_id = $1', [userId, JSON.stringify(s)]);
    return s;
  } catch (e) {
    if (row.cache) return { ...row.cache, stale: true };
    throw e;
  }
}

/** Games, beaten, mastered and achievements by console, for the details screen. */
function byConsole(games) {
  const m = new Map();
  for (const g of games ?? []) {
    const c = m.get(g.console) ?? { console: g.console, games: 0, beaten: 0, mastered: 0, earned: 0, total: 0 };
    c.games++; c.earned += g.earned; c.total += g.total;
    if (g.award && g.award.startsWith('beaten')) c.beaten++;
    if (g.award === 'mastered' || g.award === 'completed') { c.beaten++; c.mastered++; }
    m.set(g.console, c);
  }
  return [...m.values()].sort((a, b) => b.earned - a.earned || b.games - a.games);
}
const withDetails = (s) => (s ? { ...s, byConsole: byConsole(s.games), achievementsEarned: (s.games ?? []).reduce((a, g) => a + g.earned, 0) } : s);

app.get('/v1/me/ra', { preHandler: authenticate }, async (req) => {
  if (!raConfigured()) return { configured: false, linked: false };
  const s = await summaryOf(req.userId, req.query?.refresh === 'true');
  return { configured: true, linked: Boolean(s), summary: withDetails(s) };
});

// One game in detail: every achievement, which are earned (and when), points and how rare each is.
const gameCache = new Map();
async function gameDetails(raUser, raId) {
  const key = `${raUser}:${raId}`;
  const c = gameCache.get(key);
  if (c && c.exp > Date.now()) return c.v;
  const g = await ra('API_GetGameInfoAndUserProgress', { u: raUser, g: String(raId), a: '1' });
  if (!g || !g.Title) throw httpError(404, 'not_found');
  const players = g.NumDistinctPlayers ?? g.NumDistinctPlayersCasual ?? 0;
  const achievements = Object.values(g.Achievements ?? {}).map((a) => ({
    id: a.ID, title: a.Title, description: a.Description, points: a.Points ?? 0, truePoints: a.TrueRatio ?? 0,
    badge: pic(a.BadgeName ? `/Badge/${a.BadgeName}.png` : null),
    earned: Boolean(a.DateEarned || a.DateEarnedHardcore), hardcore: Boolean(a.DateEarnedHardcore),
    at: a.DateEarnedHardcore || a.DateEarned || null,
    rarity: players > 0 ? Math.round(((a.NumAwarded ?? 0) / players) * 1000) / 10 : null,
    order: a.DisplayOrder ?? 0,
  })).sort((x, y) => Number(y.earned) - Number(x.earned) || x.order - y.order || x.id - y.id);
  const v = {
    raId: g.ID ?? raId, title: g.Title, console: g.ConsoleName, icon: pic(g.ImageIcon), released: g.Released ?? null,
    developer: g.Developer ?? null, genre: g.Genre ?? null, players,
    total: achievements.length, earned: achievements.filter((a) => a.earned).length,
    earnedHardcore: achievements.filter((a) => a.hardcore).length,
    points: achievements.reduce((n, a) => n + a.points, 0), pointsEarned: achievements.filter((a) => a.earned).reduce((n, a) => n + a.points, 0),
    award: g.HighestAwardKind ?? null, achievements,
  };
  gameCache.set(key, { v, exp: Date.now() + 15 * 60000 });
  if (gameCache.size > 500) gameCache.delete(gameCache.keys().next().value);
  return v;
}

async function raUserOf(viewer, ownerId) {
  if (ownerId !== viewer) {
    const u = await pool.query('SELECT library_public FROM users WHERE id = $1', [ownerId]);
    if (!u.rowCount || !u.rows[0].library_public) throw httpError(404, 'not_found');
  }
  const r = await pool.query('SELECT ra_user FROM user_ra WHERE user_id = $1', [ownerId]);
  if (!r.rowCount) throw httpError(404, 'not_found');
  return r.rows[0].ra_user;
}

app.get('/v1/me/ra/games/:raId', { preHandler: authenticate, config: { rateLimit: { max: 60, timeWindow: '1 minute' } } }, async (req) => {
  if (!raConfigured()) throw httpError(503, 'ra_not_configured');
  const raId = Number(req.params.raId);
  if (!Number.isInteger(raId) || raId <= 0) throw httpError(404, 'not_found');
  return gameDetails(await raUserOf(req.userId, req.userId), raId);
});

app.get('/v1/users/:id/ra/games/:raId', { preHandler: authenticate, config: { rateLimit: { max: 60, timeWindow: '1 minute' } } }, async (req) => {
  if (!raConfigured()) throw httpError(503, 'ra_not_configured');
  if (!UUID_RE.test(req.params.id)) throw httpError(404, 'not_found');
  const raId = Number(req.params.raId);
  if (!Number.isInteger(raId) || raId <= 0) throw httpError(404, 'not_found');
  return gameDetails(await raUserOf(req.userId, req.params.id), raId);
});

app.put('/v1/me/ra', { preHandler: authenticate, config: { rateLimit: { max: 10, timeWindow: '1 hour' } } }, async (req) => {
  if (!raConfigured()) throw httpError(503, 'ra_not_configured');
  const user = String(req.body?.username ?? '').trim();
  if (!/^[A-Za-z0-9_.-]{2,32}$/.test(user)) throw httpError(400, 'invalid_username');
  const s = await loadSummary(user);
  await pool.query(
    `INSERT INTO user_ra (user_id, ra_user, linked_at, cache, cached_at) VALUES ($1, $2, now(), $3, now())
     ON CONFLICT (user_id) DO UPDATE SET ra_user = EXCLUDED.ra_user, linked_at = now(), cache = EXCLUDED.cache, cached_at = now()`,
    [req.userId, s.user, JSON.stringify(s)]);
  evaluateLater(req.userId);
  return { configured: true, linked: true, summary: withDetails(s) };
});

app.delete('/v1/me/ra', { preHandler: authenticate }, async (req) => {
  await pool.query('DELETE FROM user_ra WHERE user_id = $1', [req.userId]);
  return { ok: true };
});

app.get('/v1/users/:id/ra', { preHandler: authenticate }, async (req) => {
  if (!UUID_RE.test(req.params.id)) throw httpError(404, 'not_found');
  if (!raConfigured()) return { configured: false, linked: false };
  const u = await pool.query('SELECT library_public FROM users WHERE id = $1', [req.params.id]);
  if (!u.rowCount) throw httpError(404, 'not_found');
  if (!u.rows[0].library_public && req.params.id !== req.userId) return { configured: true, linked: false, hidden: true };
  const s = await summaryOf(req.params.id).catch(() => null);
  if (!s) return { configured: true, linked: false };
  return { configured: true, linked: true, summary: { ...withDetails(s), games: s.games.slice(0, 60) } };
});

// ---------- move RA games to the library ----------
// RA console id -> IGDB platform id
const CONSOLES = {
  1: 29, 2: 4, 3: 19, 4: 33, 5: 24, 6: 22, 7: 18, 8: 86, 9: 78, 10: 30, 11: 64, 12: 7, 13: 61, 14: 120, 15: 35, 16: 21,
  17: 62, 18: 20, 21: 8, 25: 59, 27: 52, 28: 87, 29: 27, 33: 84, 37: 25, 38: 75, 39: 32, 40: 23, 41: 38, 43: 50, 44: 68,
  45: 67, 46: 70, 51: 60, 53: 57, 76: 150,
};
// "Legend of Zelda, The: A Link to the Past" -> "The Legend of Zelda: A Link to the Past"
const raTitle = (t) => String(t).replace(/^(.*?), (The|A|An)(?=[:\s-]|$)/, '$2 $1').replace(/\s*\[.*?\]\s*/g, ' ').trim();

async function matchGame(g) {
  if (/~(hack|homebrew|prototype|demo|unlicensed|test kit)~/i.test(g.title) || /\[subset/i.test(g.title)) return null;
  const title = raTitle(g.title.replace(/~[^~]*~/g, ''));
  const q = title.replace(/["\\;*~]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60);
  if (!q) return null;
  const plat = CONSOLES[g.consoleId];
  const list = await igdbQuery('games',
    `search "${q}"; fields id,name,alternative_names.name; ${plat ? `where platforms = (${plat});` : ''} limit 8;`, 7 * 86400).catch(() => []);
  const want = norm(title);
  const hit = list.find((x) => norm(x.name) === want)
    ?? list.find((x) => (x.alternative_names ?? []).some((a) => norm(a.name) === want))
    ?? (plat ? list.find((x) => {
      const n = norm(x.name);
      return n && (n.startsWith(want) || want.startsWith(n)) && Math.min(n.length, want.length) / Math.max(n.length, want.length) > 0.75;
    }) : null);
  return hit?.id ?? null;
}

app.post('/v1/me/ra/import', { preHandler: authenticate, config: { rateLimit: { max: 4, timeWindow: '1 hour' } } }, async (req) => {
  if (!raConfigured()) throw httpError(503, 'ra_not_configured');
  if (!catalogConfigured()) throw httpError(503, 'catalog_not_configured');
  const s = await summaryOf(req.userId, true);
  if (!s) throw httpError(400, 'ra_not_linked');
  let added = 0, updated = 0;
  const unmatched = [];
  for (const g of s.games.slice(0, 300)) {
    if (!g.earned) continue;
    const id = await matchGame(g);
    if (!id) { unmatched.push(`${g.title} (${g.console})`); continue; }
    const status = g.award && BEATEN.has(g.award) ? 'completed' : 'playing';
    const prev = (await pool.query('SELECT status FROM user_games WHERE user_id = $1 AND igdb_id = $2', [req.userId, id])).rows[0];
    if (!prev) {
      await pool.query(
        `INSERT INTO user_games (user_id, igdb_id, status, favorite, updated_at, added_at, completed_at)
         VALUES ($1, $2, $3, false, now(), now(), $4)`, [req.userId, id, status, status === 'completed' ? new Date() : null]);
      added++;
    } else if (status === 'completed' && prev.status !== 'completed') {
      await pool.query(
        `UPDATE user_games SET status = 'completed', completed_at = COALESCE(completed_at, now()), updated_at = now()
          WHERE user_id = $1 AND igdb_id = $2`, [req.userId, id]);
      updated++;
    }
  }
  touchActivity(req.userId, req.tz).catch(() => {});
  const fresh = await evaluate(req.userId).catch(() => []);
  return { added, updated, unmatched: unmatched.slice(0, 50), achievements: fresh };
});
