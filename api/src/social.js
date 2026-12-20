// Library, comments, likes, people/friends, profiles, avatars.
import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  app, pool, env, httpError, authenticate, requireCreator, friendLimit, intParam, avatarVersion,
  touchActivity, notify, displayNameOf, NAME_SQL, UUID_RE, STATUSES, authOptional } from './core.js';
import { flairOf } from './flair.js';
import { evaluate, evaluateLater, pointsOf, levelFor, levelFloor } from './achievements.js';

// Platforms a game was completed on: stored newline-separated in user_games.completed_on.
// The API returns completedOnList (array) plus completedOn (joined string, for older app builds).
const onList = (v) => (v ? String(v).split('\n').map((x) => x.trim()).filter(Boolean) : []);
const onJoined = (v) => (onList(v).join(', ') || null);
const gameIdOf = (v) => {
  const id = Number(v);
  if (!Number.isInteger(id) || id <= 0) throw httpError(400, 'invalid_game');
  return id;
};
const userIdOf = (req) => {
  if (!UUID_RE.test(req.params.id)) throw httpError(404, 'not_found');
  return req.params.id;
};

// ---------- library ----------
// Opaque row token: transaction version plus full database timestamp precision.
// No schema migration or client clock is required.
const libraryRevisionSql = "md5(xmin::text || ':' || extract(epoch from updated_at)::text)";
function libraryPrecondition(req, row) {
  const expected = req.query?.ifRevision;
  if (expected === undefined) return; // legacy clients keep their current contract
  if (typeof expected !== 'string' || !/^(missing|[a-f0-9]{32})$/.test(expected))
    throw httpError(400, 'invalid_library_revision');
  const currentRevision = row?.revision ?? 'missing';
  if (expected !== currentRevision)
    throw httpError(409, 'library_conflict', { currentRevision });
}
const libRow = (x) => ({
  gameId: x.igdb_id, status: x.status, rating: x.rating, note: x.note, favorite: x.favorite, revision: x.revision,
  updatedAt: x.updated_at, addedAt: x.added_at, completedAt: x.completed_at, completedOn: onJoined(x.completed_on), completedOnList: onList(x.completed_on),
});

// Serialize partial edits to the same game, even when its library row does not exist yet.
async function withLibraryWriteLock(userId, gameId, work) {
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', ['library:' + userId + ':' + gameId]);
    const result = await work(db);
    await db.query('COMMIT');
    return result;
  } catch (error) {
    await db.query('ROLLBACK').catch(() => {});
    throw error;
  } finally { db.release(); }
}

app.get('/v1/library', { preHandler: authenticate }, async (req) => {
  const { status, favorite } = req.query ?? {};
  const where = ['user_id = $1'];
  const params = [req.userId];
  if (status) {
    if (!STATUSES.includes(status)) throw httpError(400, 'invalid_status');
    params.push(status);
    where.push(`status = $${params.length}`);
  }
  if (favorite === 'true') where.push('favorite = true');
  const r = await pool.query(
    `SELECT igdb_id, status, rating, note, favorite, updated_at, added_at, completed_at, completed_on, ${libraryRevisionSql} AS revision
       FROM user_games WHERE ${where.join(' AND ')} ORDER BY updated_at DESC, igdb_id DESC`, params);
  return { items: r.rows.map(libRow), conditionalWrites: true };
});

app.put('/v1/library/:gameId', { preHandler: authenticate }, async (req) => {
  const gameId = gameIdOf(req.params.gameId);
  const body = req.body ?? {};
  const result = await withLibraryWriteLock(req.userId, gameId, async (db) => {
    const prev = (await db.query(
      `SELECT status, rating, note, favorite, added_at, completed_at, rated_at, completed_on, ${libraryRevisionSql} AS revision FROM user_games WHERE user_id=$1 AND igdb_id=$2 FOR UPDATE`,
      [req.userId, gameId])).rows[0];
    libraryPrecondition(req, prev);
    const cur = prev ?? { status: null, rating: null, note: null, favorite: false, added_at: null, completed_at: null, rated_at: null, completed_on: null };
    let { status, rating, note, favorite } = cur;
    if ('status' in body) {
      if (body.status !== null && !STATUSES.includes(body.status)) throw httpError(400, 'invalid_status');
      status = body.status;
    }
    if ('rating' in body) {
      if (body.rating !== null && !(Number.isInteger(body.rating) && body.rating >= 1 && body.rating <= 10)) throw httpError(400, 'invalid_rating');
      rating = body.rating;
    }
    if ('note' in body) {
      if (body.note !== null && (typeof body.note !== 'string' || body.note.length > 2000)) throw httpError(400, 'invalid_note');
      note = body.note;
    }
    if ('favorite' in body) {
      if (typeof body.favorite !== 'boolean') throw httpError(400, 'invalid_favorite');
      favorite = body.favorite;
    }
    // the platform the game was completed on: games look very different on different systems
    let completedOn = cur.completed_on;
    if ('completedOn' in body) {
      const raw = body.completedOn === null ? [] : Array.isArray(body.completedOn) ? body.completedOn : [body.completedOn];
      if (raw.length > 12 || raw.some((x) => typeof x !== 'string' || !x.trim() || x.length > 80)) {
        throw httpError(400, 'invalid_completed_on');
      }
      const uniq = [...new Set(raw.map((x) => x.trim().replace(/\n/g, ' ')))];
      completedOn = uniq.length ? uniq.join('\n') : null;
    }
    if (status !== 'completed') completedOn = null;
    // the client may report when an offline change was really made
    const at = Number(body.at);
    const when = Number.isFinite(at) && at > 0 && at <= Date.now() + 60000 && at > Date.now() - 30 * 86400000 ? new Date(at) : new Date();
    const inLib = status !== null || favorite;
    const addedAt = cur.added_at ?? (inLib ? when : null);
    const completedAt = status === 'completed' ? (cur.status === 'completed' && cur.completed_at ? cur.completed_at : when) : null;
    const ratedAt = rating !== null ? (cur.rating === rating && cur.rated_at ? cur.rated_at : when) : null;
    const saved = await db.query(
      `INSERT INTO user_games (user_id, igdb_id, status, rating, note, favorite, updated_at, added_at, completed_at, rated_at, completed_on)
       VALUES ($1,$2,$3,$4,$5,$6, now(), $7, $8, $9, $10)
       ON CONFLICT (user_id, igdb_id) DO UPDATE
         SET status=EXCLUDED.status, rating=EXCLUDED.rating, note=EXCLUDED.note, favorite=EXCLUDED.favorite,
             updated_at=now(), added_at=EXCLUDED.added_at, completed_at=EXCLUDED.completed_at, rated_at=EXCLUDED.rated_at,
             completed_on=EXCLUDED.completed_on
       RETURNING ${libraryRevisionSql} AS revision`,
      [req.userId, gameId, status, rating, note, favorite, addedAt, completedAt, ratedAt, completedOn]);
    return { gameId, status, rating, note, favorite, completedOn: onJoined(completedOn), completedOnList: onList(completedOn), revision: saved.rows[0].revision };
  });
  touchActivity(req.userId, req.tz).catch(() => {});
  const fresh = await evaluate(req.userId).catch(() => []);
  return { ...result, achievements: fresh };
});

app.delete('/v1/library/:gameId', { preHandler: authenticate }, async (req) => {
  const gameId = gameIdOf(req.params.gameId);
  await withLibraryWriteLock(req.userId, gameId, async db => {
    if (req.query?.ifRevision !== undefined) {
      const prev = (await db.query(
        `SELECT ${libraryRevisionSql} AS revision FROM user_games WHERE user_id=$1 AND igdb_id=$2 FOR UPDATE`,
        [req.userId, gameId])).rows[0];
      libraryPrecondition(req, prev);
    }
    await db.query('DELETE FROM user_games WHERE user_id=$1 AND igdb_id=$2', [req.userId, gameId]);
  });
  return { ok: true };
});

// ---------- comments ----------
const commentSelect = `
  SELECT c.id, c.game_id, c.user_id, c.body, c.created_at, u.avatar_at, u.badge, ug.rating, ${NAME_SQL} AS name,
         gm.name AS game_name, cg.name AS custom_name,
         (SELECT count(*) FROM comment_likes l WHERE l.comment_id = c.id)::int AS likes,
         EXISTS (SELECT 1 FROM comment_likes l WHERE l.comment_id = c.id AND l.user_id = $1) AS liked
    FROM game_comments c
    JOIN users u ON u.id = c.user_id
    LEFT JOIN user_games ug ON ug.user_id = c.user_id AND ug.igdb_id = c.game_id
    LEFT JOIN game_meta gm ON gm.game_id = c.game_id
    LEFT JOIN custom_games cg ON cg.id = c.game_id`;
const toComment = (x) => ({
  id: Number(x.id), gameId: x.game_id, gameName: x.game_name ?? x.custom_name ?? null,
  userId: x.user_id, name: x.name, avatarVersion: avatarVersion(x.avatar_at), badge: x.badge ?? null,
  body: x.body, createdAt: x.created_at, rating: x.rating, likes: x.likes, liked: x.liked,
});

app.get('/v1/games/:id/comments', { preHandler: authOptional }, async (req) => {
  const gameId = gameIdOf(req.params.id);
  const offset = intParam(req.query?.offset, 0, 2000);
  const r = await pool.query(`${commentSelect} WHERE c.game_id = $2 ORDER BY c.created_at DESC LIMIT 30 OFFSET $3`,
    [req.userId, gameId, offset]);
  return { items: r.rows.map(toComment) };
});

// all comments of the community
app.get('/v1/comments', { preHandler: authenticate }, async (req) => {
  const offset = intParam(req.query?.offset, 0, 2000);
  const r = await pool.query(`${commentSelect} WHERE u.banned_at IS NULL ORDER BY c.created_at DESC LIMIT 30 OFFSET $2`,
    [req.userId, offset]);
  return { items: r.rows.map(toComment) };
});

app.get('/v1/me/comments', { preHandler: authenticate }, async (req) => {
  const offset = intParam(req.query?.offset, 0, 2000);
  const r = await pool.query(`${commentSelect} WHERE c.user_id = $1 ORDER BY c.created_at DESC LIMIT 30 OFFSET $2`,
    [req.userId, offset]);
  return { items: r.rows.map(toComment) };
});

app.get('/v1/users/:id/comments', { preHandler: authenticate }, async (req) => {
  const id = userIdOf(req);
  const offset = intParam(req.query?.offset, 0, 2000);
  const r = await pool.query(`${commentSelect} WHERE c.user_id = $2 ORDER BY c.created_at DESC LIMIT 30 OFFSET $3`,
    [req.userId, id, offset]);
  return { items: r.rows.map(toComment) };
});

app.post('/v1/games/:id/comments', {
  preHandler: authenticate, config: { rateLimit: { max: 10, timeWindow: '1 minute' } },
}, async (req, reply) => {
  const gameId = gameIdOf(req.params.id);
  const body = typeof req.body?.body === 'string' ? req.body.body.trim() : '';
  if (body.length < 1 || body.length > 1000) throw httpError(400, 'invalid_comment');
  const r = await pool.query(
    'INSERT INTO game_comments (game_id, user_id, body) VALUES ($1, $2, $3) RETURNING id, created_at', [gameId, req.userId, body]);
  touchActivity(req.userId, req.tz).catch(() => {});
  evaluateLater(req.userId);
  reply.status(201);
  return { id: Number(r.rows[0].id), createdAt: r.rows[0].created_at };
});

app.delete('/v1/comments/:id', { preHandler: authenticate }, async (req) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) throw httpError(400, 'invalid_comment');
  await pool.query('DELETE FROM game_comments WHERE id = $1 AND user_id = $2', [id, req.userId]);
  return { ok: true };
});

const commentIdOf = (req) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) throw httpError(400, 'invalid_comment');
  return id;
};
const likeCount = async (id) => (await pool.query('SELECT count(*)::int AS n FROM comment_likes WHERE comment_id = $1', [id])).rows[0].n;
const likeLimit = { config: { rateLimit: { max: 60, timeWindow: '1 minute' } } };

app.post('/v1/comments/:id/like', { preHandler: authenticate, ...likeLimit }, async (req) => {
  const id = commentIdOf(req);
  const c = await pool.query('SELECT user_id, game_id FROM game_comments WHERE id = $1', [id]);
  if (!c.rowCount) throw httpError(404, 'not_found');
  const ins = await pool.query('INSERT INTO comment_likes (comment_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [id, req.userId]);
  const owner = c.rows[0].user_id;
  if (ins.rowCount && owner !== req.userId) {
    notify(owner, 'comment_like', { commentId: id, gameId: c.rows[0].game_id, userId: req.userId, name: await displayNameOf(req.userId) })
      .catch(() => {});
    evaluateLater(owner);
  }
  touchActivity(req.userId, req.tz).catch(() => {});
  return { liked: true, likes: await likeCount(id) };
});

app.delete('/v1/comments/:id/like', { preHandler: authenticate, ...likeLimit }, async (req) => {
  const id = commentIdOf(req);
  await pool.query('DELETE FROM comment_likes WHERE comment_id = $1 AND user_id = $2', [id, req.userId]);
  return { liked: false, likes: await likeCount(id) };
});

app.get('/v1/games/:id/stats', { preHandler: authOptional }, async (req) => {
  const gameId = gameIdOf(req.params.id);
  // the same game can be known under several ids (versions): count the ones given in ?ids= together
  const extra = String(req.query?.ids ?? '').split(',').map(Number).filter((n) => Number.isInteger(n) && n > 0).slice(0, 20);
  const ids = [...new Set([gameId, ...extra])];
  const r = (await pool.query(
    `SELECT avg(rating)::float AS avg, count(rating)::int AS cnt,
            (count(*) FILTER (WHERE status IS NOT NULL OR favorite))::int AS lib,
            (count(*) FILTER (WHERE status = 'completed'))::int AS done,
            (count(*) FILTER (WHERE status = 'playing'))::int AS playing,
            (count(*) FILTER (WHERE status = 'backlog'))::int AS backlog,
            (count(*) FILTER (WHERE status = 'dropped'))::int AS dropped
       FROM user_games WHERE igdb_id = ANY($1)`, [ids])).rows[0];
  return {
    avgRating: r.avg ? Math.round(r.avg * 10) / 10 : null, ratingCount: r.cnt, inLibrary: r.lib, completed: r.done,
    playing: r.playing, backlog: r.backlog, dropped: r.dropped,
  };
});

// ---------- players and friends ----------
/** The accepted friends of a user, as a sub-select with one column «fid». */
const FRIENDS_OF = (who) => `(SELECT CASE WHEN f.requester = ${who} THEN f.addressee ELSE f.requester END AS fid
    FROM friendships f WHERE f.status = 'accepted' AND (f.requester = ${who} OR f.addressee = ${who}))`;
const personSelect = (me) => `
  SELECT u.id, ${NAME_SQL} AS name, u.avatar_at, u.badge, u.created_at, u.role, u.library_public,
    (SELECT count(*) FROM user_games g WHERE g.user_id = u.id AND (g.status IS NOT NULL OR g.favorite))::int AS lib,
    (SELECT count(*) FROM user_games g WHERE g.user_id = u.id AND g.status = 'completed')::int AS done,
    COALESCE((SELECT p.level FROM user_points p WHERE p.user_id = u.id), 1) AS level,
    CASE
      WHEN EXISTS (SELECT 1 FROM friendships f WHERE f.status = 'accepted'
                   AND ((f.requester = ${me} AND f.addressee = u.id) OR (f.requester = u.id AND f.addressee = ${me}))) THEN 'friends'
      WHEN EXISTS (SELECT 1 FROM friendships f WHERE f.status = 'pending' AND f.requester = ${me} AND f.addressee = u.id) THEN 'outgoing'
      WHEN EXISTS (SELECT 1 FROM friendships f WHERE f.status = 'pending' AND f.requester = u.id AND f.addressee = ${me}) THEN 'incoming'
      ELSE 'none' END AS relation,
    (SELECT f.created_at FROM friendships f WHERE (f.requester = ${me} AND f.addressee = u.id) OR (f.requester = u.id AND f.addressee = ${me}) LIMIT 1) AS req_at,
    (SELECT f.accepted_at FROM friendships f WHERE f.status = 'accepted'
       AND ((f.requester = ${me} AND f.addressee = u.id) OR (f.requester = u.id AND f.addressee = ${me})) LIMIT 1) AS friends_at,
    (SELECT count(*) FROM ${FRIENDS_OF('u.id')} a JOIN ${FRIENDS_OF(me)} b ON a.fid = b.fid)::int AS mutual
  FROM users u`;
const toPerson = (x) => ({
  id: x.id, name: x.name, avatarVersion: avatarVersion(x.avatar_at), createdAt: x.created_at,
  library: x.lib, completed: x.done, relation: x.relation, level: x.level, creator: x.role === 'creator', badge: x.badge ?? null,
  mutual: x.mutual ?? 0, requestedAt: x.relation === 'incoming' || x.relation === 'outgoing' ? x.req_at : null,
  friendsSince: x.relation === 'friends' ? (x.friends_at ?? x.req_at) : null,
});

// All players: newest first (by registration), shuffled (a stable order for the same «seed», so pages
// do not repeat) or by name. ?q= finds a name anywhere in it.
const PAGE = 40;
app.get('/v1/users', { preHandler: authenticate }, async (req) => {
  const q = String(req.query?.q ?? '').trim().slice(0, 40).replace(/[\\%_]/g, (c) => `\\${c}`);
  const offset = intParam(req.query?.offset, 0, 100000);
  const sort = ['new', 'random', 'name', 'old'].includes(req.query?.sort) ? req.query.sort : 'name';
  const seed = String(req.query?.seed ?? '').replace(/[^a-z0-9]/gi, '').slice(0, 16) || 'svaga';
  const order = {
    new: 'u.created_at DESC, u.id',
    old: 'u.created_at, u.id',
    random: 'md5(u.id::text || $4), u.id',
    name: `lower(${NAME_SQL}), u.created_at DESC`,
  }[sort];
  const where = `u.id <> $1 AND u.banned_at IS NULL AND ($2 = '' OR lower(${NAME_SQL}) LIKE '%' || lower($2) || '%')`;
  const r = await pool.query(
    `${personSelect('$1')} WHERE ${where} ORDER BY ${order} LIMIT ${PAGE} OFFSET $3`,
    sort === 'random' ? [req.userId, q, offset, seed] : [req.userId, q, offset]);
  const total = (await pool.query(`SELECT count(*)::int AS n FROM users u WHERE ${where}`, [req.userId, q])).rows[0].n;
  return { items: r.rows.map(toPerson), total, nextOffset: offset + r.rows.length, hasMore: offset + r.rows.length < total };
});

app.get('/v1/friends', { preHandler: authenticate }, async (req) => {
  const r = await pool.query(
    `${personSelect('$1')}
      WHERE u.id <> $1 AND u.banned_at IS NULL AND EXISTS (SELECT 1 FROM friendships f
            WHERE (f.requester = $1 AND f.addressee = u.id) OR (f.requester = u.id AND f.addressee = $1))
      ORDER BY lower(${NAME_SQL})`, [req.userId]);
  const all = r.rows.map(toPerson);
  return {
    friends: all.filter((p) => p.relation === 'friends'),
    incoming: all.filter((p) => p.relation === 'incoming'),
    outgoing: all.filter((p) => p.relation === 'outgoing'),
  };
});

app.post('/v1/friends/:id', { preHandler: authenticate, ...friendLimit }, async (req) => {
  const other = userIdOf(req);
  if (other === req.userId) throw httpError(400, 'invalid_user');
  const exists = await pool.query('SELECT 1 FROM users WHERE id = $1 AND banned_at IS NULL', [other]);
  if (!exists.rowCount) throw httpError(404, 'not_found');
  const name = await displayNameOf(req.userId);
  const accepted = await pool.query(
    "UPDATE friendships SET status = 'accepted', accepted_at = now() WHERE requester = $1 AND addressee = $2 AND status = 'pending' RETURNING 1", [other, req.userId]);
  if (accepted.rowCount) {
    notify(other, 'friend_accepted', { userId: req.userId, name }).catch(() => {});
    evaluateLater(other); evaluateLater(req.userId);
    return { relation: 'friends' };
  }
  const ins = await pool.query(
    "INSERT INTO friendships (requester, addressee, status) VALUES ($1, $2, 'pending') ON CONFLICT DO NOTHING RETURNING 1", [req.userId, other]);
  if (ins.rowCount) notify(other, 'friend_request', { userId: req.userId, name }).catch(() => {});
  touchActivity(req.userId, req.tz).catch(() => {});
  const rel = await pool.query(`${personSelect('$1')} WHERE u.id = $2`, [req.userId, other]);
  return { relation: rel.rows[0]?.relation ?? 'outgoing' };
});

app.post('/v1/friends/:id/accept', { preHandler: authenticate, ...friendLimit }, async (req) => {
  const other = userIdOf(req);
  const r = await pool.query(
    "UPDATE friendships SET status = 'accepted', accepted_at = now() WHERE requester = $1 AND addressee = $2 AND status = 'pending' RETURNING 1", [other, req.userId]);
  if (!r.rowCount) throw httpError(404, 'not_found');
  notify(other, 'friend_accepted', { userId: req.userId, name: await displayNameOf(req.userId) }).catch(() => {});
  touchActivity(req.userId, req.tz).catch(() => {});
  evaluateLater(other); evaluateLater(req.userId);
  return { relation: 'friends' };
});

app.delete('/v1/friends/:id', { preHandler: authenticate, ...friendLimit }, async (req) => {
  const other = userIdOf(req);
  // declining an incoming request tells the sender
  const declined = await pool.query(
    "DELETE FROM friendships WHERE requester = $1 AND addressee = $2 AND status = 'pending' RETURNING 1", [other, req.userId]);
  if (declined.rowCount) {
    notify(other, 'friend_declined', { userId: req.userId, name: await displayNameOf(req.userId) }).catch(() => {});
  } else {
    await pool.query('DELETE FROM friendships WHERE (requester = $1 AND addressee = $2) OR (requester = $2 AND addressee = $1)', [req.userId, other]);
  }
  return { relation: 'none' };
});

// a player's friends (for the profile)
app.get('/v1/users/:id/friends', { preHandler: authenticate }, async (req) => {
  const id = userIdOf(req);
  const r = await pool.query(
    `${personSelect('$1')} WHERE u.banned_at IS NULL AND u.id IN (SELECT fid FROM ${FRIENDS_OF('$2')} x)
      ORDER BY lower(${NAME_SQL}) LIMIT 300`, [req.userId, id]);
  return { items: r.rows.map((x) => { const p = toPerson(x); if (p.id === req.userId) p.relation = 'self'; return p; }) };
});

// ---------- profiles ----------
app.get('/v1/users/:id/profile', { preHandler: authenticate }, async (req) => {
  const id = userIdOf(req);
  const r = await pool.query(`${personSelect('$1')} WHERE u.id = $2 AND u.banned_at IS NULL`, [req.userId, id]);
  if (!r.rowCount) throw httpError(404, 'not_found');
  const row = r.rows[0];
  const person = toPerson(row);
  if (id === req.userId) person.relation = 'self';
  const pts = await pointsOf(id);
  const ach = (await pool.query('SELECT count(DISTINCT code)::int AS n FROM achievement_events WHERE user_id = $1', [id])).rows[0].n;
  // libraries are public unless their owner has closed them
  const open = id === req.userId || row.library_public;
  let library = null;
  if (open) {
    const lib = await pool.query(
      `SELECT igdb_id, status, rating, favorite, updated_at, completed_on FROM user_games
        WHERE user_id = $1 AND (status IS NOT NULL OR favorite) ORDER BY updated_at DESC LIMIT 500`, [id]);
    library = lib.rows.map((x) => ({
      gameId: x.igdb_id, status: x.status, rating: x.rating, favorite: x.favorite, updatedAt: x.updated_at, completedOn: onJoined(x.completed_on), completedOnList: onList(x.completed_on),
    }));
  }
  const fcodes = (await pool.query('SELECT featured_achievements AS f FROM users WHERE id = $1', [id])).rows[0].f ?? [];
  let featured = [];
  if (fcodes.length) {
    const ev = await pool.query(
      'SELECT code, max(tier)::int AS tier FROM achievement_events WHERE user_id = $1 AND code = ANY($2) GROUP BY code', [id, fcodes]);
    const tiers = new Map(ev.rows.map((e) => [e.code, e.tier]));
    featured = fcodes.filter((c) => tiers.has(c)).map((c) => ({ code: c, tier: tiers.get(c) }));
  }
  const friendsCount = (await pool.query(`SELECT count(*)::int AS n FROM ${FRIENDS_OF('$1')} x`, [id])).rows[0].n;
  const mutualRows = id === req.userId ? [] : (await pool.query(
    `SELECT u.id, ${NAME_SQL} AS name, u.avatar_at FROM users u
      WHERE u.banned_at IS NULL AND u.id IN (SELECT a.fid FROM ${FRIENDS_OF('$1')} a JOIN ${FRIENDS_OF('$2')} b ON a.fid = b.fid)
      ORDER BY lower(${NAME_SQL}) LIMIT 8`, [id, req.userId])).rows;
  // when the player was last here, roughly: today, this week, this month or long ago
  const last = (await pool.query(
    `SELECT (current_date - max(day))::int AS d FROM user_days WHERE user_id = $1`, [id]).catch(() => ({ rows: [] }))).rows[0]?.d;
  const lastSeen = last == null ? null : last <= 0 ? 'today' : last <= 7 ? 'week' : last <= 31 ? 'month' : 'long';
  return {
    friendsCount, mutualFriends: mutualRows.map((m) => ({ id: m.id, name: m.name, avatarVersion: avatarVersion(m.avatar_at) })),
    lastSeen: id === req.userId ? 'today' : lastSeen,
    person, achievements: ach, library, libraryPublic: row.library_public, ...(await flairOf(id)),
    sp: pts.sp, level: pts.level, levelFrom: levelFloor(pts.level), levelTo: levelFloor(pts.level + 1), featured,
  };
});

// ---------- avatars ----------
const AVATAR_DIR = env.AVATAR_DIR;
export async function ensureAvatarDir() {
  await mkdir(AVATAR_DIR, { recursive: true }).catch((e) => app.log.warn({ err: e.message }, 'cannot create avatar dir'));
}

app.put('/v1/me/avatar', {
  preHandler: authenticate, config: { rateLimit: { max: 10, timeWindow: '1 minute' } },
}, async (req) => {
  const buf = req.body;
  if (!Buffer.isBuffer(buf) || buf.length < 200 || buf[0] !== 0xff || buf[1] !== 0xd8 || buf[2] !== 0xff) throw httpError(400, 'invalid_image');
  await writeFile(join(AVATAR_DIR, `${req.userId}.jpg`), buf);
  const r = await pool.query('UPDATE users SET avatar_at = now() WHERE id = $1 RETURNING avatar_at', [req.userId]);
  return { avatarVersion: avatarVersion(r.rows[0].avatar_at) };
});

app.delete('/v1/me/avatar', { preHandler: authenticate }, async (req) => {
  await unlink(join(AVATAR_DIR, `${req.userId}.jpg`)).catch(() => {});
  await pool.query('UPDATE users SET avatar_at = NULL WHERE id = $1', [req.userId]);
  return { avatarVersion: 0 };
});

app.get('/v1/users/:id/avatar', { config: { rateLimit: { max: 600, timeWindow: '1 minute' } } }, async (req, reply) => {
  if (!UUID_RE.test(req.params.id)) throw httpError(404, 'not_found');
  let buf;
  try { buf = await readFile(join(AVATAR_DIR, `${req.params.id}.jpg`)); } catch { throw httpError(404, 'not_found'); }
  // A file left behind after account deletion (e.g. disk permissions) must not be served.
  if (!(await pool.query('SELECT 1 FROM users WHERE id = $1', [req.params.id])).rowCount) throw httpError(404, 'not_found');
  reply.header('Cache-Control', 'public, max-age=86400').type('image/jpeg');
  return buf;
});

export { requireCreator, levelFor };
