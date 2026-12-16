// Svaga Life: the hero's save lives on the phone; this keeps a copy per Svaga ID account,
// so a new phone picks up the same hero, and friends can see each other's level.
import { app, pool, httpError, authenticate, NAME_SQL } from './core.js';
import { evaluateLater } from './achievements.js';

const MAX_BYTES = 512 * 1024;
const lifeLimit = { config: { rateLimit: { max: 60, timeWindow: '1 minute' } } };

function summaryOf(s) {
  const o = s && typeof s === 'object' ? s : {};
  const str = (v, n) => (typeof v === 'string' ? v.slice(0, n) : null);
  const int = (v) => (Number.isInteger(v) && v >= 0 && v < 1e9 ? v : 0);
  const st = o.stats && typeof o.stats === 'object' ? o.stats : {};
  const stats = {};
  for (const k of ['str', 'agi', 'int', 'spi', 'cha', 'cra']) if (Number.isInteger(st[k]) && st[k] > 0 && st[k] < 1000) stats[k] = st[k];
  const pet = o.pet && typeof o.pet === 'object' ? { emoji: str(o.pet.emoji, 8), name: str(o.pet.name, 30) } : null;
  const sk = o.skills && typeof o.skills === 'object' ? o.skills : {};
  const skills = {};
  for (const [k, v] of Object.entries(sk).slice(0, 30)) if (/^[a-z]{3}_[a-z]{2,20}$/.test(k) && Number.isInteger(v) && v >= 1 && v <= 3) skills[k] = v;
  const titles = Array.isArray(o.titles) ? o.titles.filter((t) => typeof t === 'string').slice(0, 40).map((t) => t.slice(0, 30)) : [];
  return {
    name: str(o.name, 40), heroClass: str(o.heroClass, 20), race: str(o.race, 20), title: str(o.title, 60),
    level: int(o.level), xp: int(o.xp), streak: int(o.streak), bosses: int(o.bosses),
    color: Number.isInteger(o.color) && o.color >= 0 && o.color < 16 ? o.color : 0,
    stats, pet: pet && pet.emoji ? pet : null, titles,
    chapters: int(o.chapters), places: int(o.places), ranks: int(o.ranks), deeds: int(o.deeds), home: int(o.home),
    season: typeof o.season === 'string' && /^\d{4}-(winter|spring|summer|autumn)$/.test(o.season) ? o.season : null,
    seasonXp: int(o.seasonXp),
    seasonStep: Math.min(int(o.seasonStep), 20),
    founder: o.founder === true, skills,
  };
}

/** The season by Moscow time, the same calendar as the Archive season pass and the Life festivals. */
function lifeSeason(now = new Date()) {
  const msk = new Date(now.getTime() + 3 * 3600000);
  const m = msk.getUTCMonth() + 1;
  let y = msk.getUTCFullYear();
  let code;
  let sm;
  if (m === 12) { code = 'winter'; sm = 12; } else if (m <= 2) { code = 'winter'; sm = 12; y -= 1; } else if (m <= 5) { code = 'spring'; sm = 3; } else if (m <= 8) { code = 'summer'; sm = 6; } else { code = 'autumn'; sm = 9; }
  const start = new Date(Date.UTC(y, sm - 1, 1) - 3 * 3600000);
  const end = new Date(Date.UTC(y, sm + 2, 1) - 3 * 3600000);
  return { key: `${y}-${code}`, code, year: y, start, end };
}

const row = (r) => (r ? { state: r.state, rev: r.rev, updatedAt: r.updated_at, summary: r.summary } : null);

app.get('/v1/life/state', { preHandler: authenticate, ...lifeLimit }, async (req) => {
  const r = await pool.query('SELECT state, rev, updated_at, summary FROM life_state WHERE user_id = $1', [req.userId]);
  return row(r.rows[0]) ?? { state: null, rev: 0, updatedAt: null, summary: null };
});

// Optimistic save: the phone sends the rev it last saw. If another phone saved in between,
// the answer is 409 with the server copy, and the phone decides which hero to keep.
app.put('/v1/life/state', { preHandler: authenticate, bodyLimit: MAX_BYTES + 4096, ...lifeLimit }, async (req) => {
  const { state, baseRev, summary, force } = req.body ?? {};
  if (!state || typeof state !== 'object' || Array.isArray(state)) throw httpError(400, 'invalid_state');
  if (JSON.stringify(state).length > MAX_BYTES) throw httpError(413, 'state_too_large');
  const sum = summaryOf(summary);
  const base = Number.isInteger(baseRev) ? baseRev : -1;
  const r = await pool.query(
    `INSERT INTO life_state (user_id, state, summary, rev) VALUES ($1, $2, $3, 1)
     ON CONFLICT (user_id) DO UPDATE SET state = EXCLUDED.state, summary = EXCLUDED.summary,
       rev = life_state.rev + 1, updated_at = now()
     WHERE $4 OR life_state.rev = $5
     RETURNING rev, updated_at`,
    [req.userId, state, sum, force === true, base]);
  if (r.rowCount) {
    evaluateLater(req.userId); // Svaga Life achievements in Archive
    return { rev: r.rows[0].rev, updatedAt: r.rows[0].updated_at };
  }
  const cur = await pool.query('SELECT state, rev, updated_at, summary FROM life_state WHERE user_id = $1', [req.userId]);
  throw httpError(409, 'conflict', { server: row(cur.rows[0]) });
});

app.delete('/v1/life/state', { preHandler: authenticate }, async (req) => {
  await pool.query('DELETE FROM life_state WHERE user_id = $1', [req.userId]);
  return { ok: true };
});

// Friends come from Svaga ID (the same friend list as in Svaga Archive); only those who play Life are shown.
app.get('/v1/life/friends', { preHandler: authenticate, ...lifeLimit }, async (req) => {
  const r = await pool.query(
    `SELECT u.id, ${NAME_SQL} AS display_name, l.summary, l.updated_at
       FROM friendships f
       JOIN users u ON u.id = CASE WHEN f.requester = $1 THEN f.addressee ELSE f.requester END
       JOIN life_state l ON l.user_id = u.id
      WHERE f.status = 'accepted' AND (f.requester = $1 OR f.addressee = $1) AND u.banned_at IS NULL
      ORDER BY (l.summary->>'level')::int DESC NULLS LAST, l.updated_at DESC
      LIMIT 100`, [req.userId]);
  return {
    friends: r.rows.map((x) => ({ id: x.id, displayName: x.display_name, ...summaryOf(x.summary), updatedAt: x.updated_at })),
  };
});

// The season leaderboard: me and my friends who play Life, by experience earned this season.
// A hero whose last save is from an earlier season has 0 for now.
app.get('/v1/life/season', { preHandler: authenticate, ...lifeLimit }, async (req) => {
  const season = lifeSeason();
  const r = await pool.query(
    `SELECT u.id, ${NAME_SQL} AS display_name, l.summary
       FROM users u JOIN life_state l ON l.user_id = u.id
      WHERE u.banned_at IS NULL AND (u.id = $1 OR u.id IN (
        SELECT CASE WHEN f.requester = $1 THEN f.addressee ELSE f.requester END FROM friendships f
         WHERE f.status = 'accepted' AND (f.requester = $1 OR f.addressee = $1)))`, [req.userId]);
  const items = r.rows.map((x) => {
    const s = summaryOf(x.summary);
    return {
      id: x.id, displayName: x.display_name, name: s.name, race: s.race, color: s.color, level: s.level,
      seasonXp: s.season === season.key ? s.seasonXp : 0, me: x.id === req.userId,
      seasonStep: s.season === season.key ? s.seasonStep : 0, founder: s.founder, heroClass: s.heroClass,
    };
  }).sort((a, b) => b.seasonXp - a.seasonXp || b.level - a.level).slice(0, 100);
  return { season: season.key, code: season.code, year: season.year, startsAt: season.start, endsAt: season.end, items };
});

// A friend's hero card: only for accepted friends.
app.get('/v1/life/friends/:id', { preHandler: authenticate, ...lifeLimit }, async (req) => {
  const id = String(req.params.id);
  const r = await pool.query(
    `SELECT u.id, ${NAME_SQL} AS display_name, l.summary, l.updated_at
       FROM friendships f
       JOIN users u ON u.id = CASE WHEN f.requester = $1 THEN f.addressee ELSE f.requester END
       JOIN life_state l ON l.user_id = u.id
      WHERE f.status = 'accepted' AND (f.requester = $1 OR f.addressee = $1) AND u.id::text = $2 AND u.banned_at IS NULL`,
    [req.userId, id]);
  const x = r.rows[0];
  if (!x) throw httpError(404, 'not_found');
  return { id: x.id, displayName: x.display_name, ...summaryOf(x.summary), updatedAt: x.updated_at };
});

// ---------------------------------------------------------------- party boss
// Up to five friends fight one boss together. Damage is the experience each member gained
// after joining (taken from their synced hero), so there is nothing extra to report or to cheat.

const PARTY_MAX = 5;
const PARTY_HP = [3000, 6000, 10000];

async function xpOf(userId) {
  const r = await pool.query("SELECT COALESCE((summary->>'xp')::int, 0) AS xp FROM life_state WHERE user_id = $1", [userId]);
  return r.rows[0]?.xp ?? null;
}

async function activePartyId(userId) {
  const r = await pool.query(
    `SELECT p.id FROM life_party p JOIN life_party_member m ON m.party_id = p.id
      WHERE m.user_id = $1 AND p.defeated_at IS NULL AND p.deadline > now()
      ORDER BY p.created_at DESC LIMIT 1`, [userId]);
  return r.rows[0]?.id ?? null;
}

async function partyJson(id, viewer) {
  const p = (await pool.query('SELECT * FROM life_party WHERE id = $1', [id])).rows[0];
  if (!p) return null;
  const m = await pool.query(
    `SELECT m.user_id, m.base_xp, ${NAME_SQL} AS display_name, l.summary
       FROM life_party_member m JOIN users u ON u.id = m.user_id LEFT JOIN life_state l ON l.user_id = m.user_id
      WHERE m.party_id = $1 ORDER BY m.joined_at`, [id]);
  const members = m.rows.map((x) => {
    const s = summaryOf(x.summary);
    return { id: x.user_id, displayName: x.display_name, heroName: s.name, race: s.race, level: s.level, damage: Math.max(0, s.xp - x.base_xp) };
  });
  const damage = members.reduce((a, b) => a + b.damage, 0);
  let defeatedAt = p.defeated_at;
  if (!defeatedAt && damage >= p.hp && new Date(p.deadline) > new Date()) {
    const u = await pool.query('UPDATE life_party SET defeated_at = now() WHERE id = $1 AND defeated_at IS NULL RETURNING defeated_at', [id]);
    defeatedAt = u.rows[0]?.defeated_at ?? new Date();
  }
  const status = defeatedAt ? 'defeated' : new Date(p.deadline) <= new Date() ? 'failed' : 'active';
  return {
    id: p.id, title: p.title, emoji: p.emoji, hp: p.hp, damage: Math.min(damage, p.hp), status,
    ownerId: p.owner_id, isOwner: p.owner_id === viewer, deadline: p.deadline, createdAt: p.created_at, defeatedAt, members,
  };
}

// The current party (or the last one that ended in the past two weeks, so its result can be seen and claimed).
app.get('/v1/life/party', { preHandler: authenticate, ...lifeLimit }, async (req) => {
  const r = await pool.query(
    `SELECT p.id FROM life_party p JOIN life_party_member m ON m.party_id = p.id
      WHERE m.user_id = $1 AND p.created_at > now() - interval '30 days'
      ORDER BY (p.defeated_at IS NULL AND p.deadline > now()) DESC, p.created_at DESC LIMIT 1`, [req.userId]);
  return { party: r.rowCount ? await partyJson(r.rows[0].id, req.userId) : null, hpOptions: PARTY_HP, maxMembers: PARTY_MAX };
});

app.post('/v1/life/party', { preHandler: authenticate, ...lifeLimit }, async (req) => {
  const { title, emoji, hp, days } = req.body ?? {};
  const t = typeof title === 'string' ? title.trim().slice(0, 40) : '';
  if (!t) throw httpError(400, 'invalid_title');
  if (!PARTY_HP.includes(hp)) throw httpError(400, 'invalid_hp');
  const d = Number.isInteger(days) && days >= 3 && days <= 14 ? days : 7;
  const xp = await xpOf(req.userId);
  if (xp === null) throw httpError(409, 'no_hero');
  if (await activePartyId(req.userId)) throw httpError(409, 'already_in_party');
  const e = typeof emoji === 'string' && emoji.length <= 8 && emoji.trim() ? emoji.trim() : '🐉';
  const p = await pool.query(
    `INSERT INTO life_party (owner_id, title, emoji, hp, deadline) VALUES ($1, $2, $3, $4, now() + ($5 || ' days')::interval) RETURNING id`,
    [req.userId, t, e, hp, String(d)]);
  await pool.query('INSERT INTO life_party_member (party_id, user_id, base_xp) VALUES ($1, $2, $3)', [p.rows[0].id, req.userId, xp]);
  return { party: await partyJson(p.rows[0].id, req.userId) };
});

// The owner brings a friend in; the friend's damage counts from this moment.
app.post('/v1/life/party/:id/members', { preHandler: authenticate, ...lifeLimit }, async (req) => {
  const { userId } = req.body ?? {};
  const p = (await pool.query('SELECT * FROM life_party WHERE id = $1', [req.params.id])).rows[0];
  if (!p || p.owner_id !== req.userId) throw httpError(404, 'not_found');
  if (p.defeated_at || new Date(p.deadline) <= new Date()) throw httpError(409, 'party_over');
  const f = await pool.query(
    `SELECT 1 FROM friendships WHERE status = 'accepted'
       AND ((requester = $1 AND addressee = $2) OR (requester = $2 AND addressee = $1))`, [req.userId, userId]);
  if (!f.rowCount) throw httpError(403, 'not_friends');
  const xp = await xpOf(userId);
  if (xp === null) throw httpError(409, 'no_hero');
  if (await activePartyId(userId)) throw httpError(409, 'already_in_party');
  const n = await pool.query('SELECT count(*)::int AS n FROM life_party_member WHERE party_id = $1', [p.id]);
  if (n.rows[0].n >= PARTY_MAX) throw httpError(409, 'party_full');
  await pool.query('INSERT INTO life_party_member (party_id, user_id, base_xp) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING', [p.id, userId, xp]);
  return { party: await partyJson(p.id, req.userId) };
});

app.delete('/v1/life/party/:id/members/me', { preHandler: authenticate, ...lifeLimit }, async (req) => {
  const p = (await pool.query('SELECT owner_id FROM life_party WHERE id = $1', [req.params.id])).rows[0];
  if (!p) throw httpError(404, 'not_found');
  if (p.owner_id === req.userId) {
    // the owner leaving ends an unfinished party for everyone
    await pool.query('DELETE FROM life_party WHERE id = $1 AND defeated_at IS NULL', [req.params.id]);
  } else {
    await pool.query('DELETE FROM life_party_member WHERE party_id = $1 AND user_id = $2', [req.params.id, req.userId]);
  }
  return { ok: true };
});


// Games completed in Svaga Archive become deeds of the Svaga Life hero: the app asks for them on sync and
// rewards each one once (it remembers "game:<id>"). Only games completed from 3 December 2026, so an old
// library does not turn into a flood of experience.
const LIFE_GAMES_FROM = '2026-12-03T00:00:00+03:00';
app.get('/v1/life/archive-games', { preHandler: authenticate, ...lifeLimit }, async (req) => {
  const r = await pool.query(
    `SELECT ug.igdb_id AS id, coalesce(gm.name, cg.name) AS name, ug.completed_at
       FROM user_games ug LEFT JOIN game_meta gm ON gm.game_id = ug.igdb_id LEFT JOIN custom_games cg ON cg.id = ug.igdb_id
      WHERE ug.user_id = $1 AND ug.status = 'completed' AND ug.completed_at >= $2
      ORDER BY ug.completed_at DESC LIMIT 60`, [req.userId, LIFE_GAMES_FROM]);
  return { items: r.rows.map((x) => ({ id: x.id, name: x.name ?? `#${x.id}`, completedAt: x.completed_at })) };
});
