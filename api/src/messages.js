// Private messages between friends: short texts, optionally with a game card attached.
// Only friends can write to each other; a block stops messages both ways; any message can be reported.
// One "message" notification per sender while it is unread, so a long chat does not flood the list.
import { app, pool, authenticate, httpError, notify, NAME_SQL, avatarVersion, UUID_RE } from './core.js';

const MAX_LEN = 2000;
const limit = { config: { rateLimit: { max: 30, timeWindow: '1 minute' } } };

const other = (req) => {
  const id = String(req.params.userId ?? '');
  if (!UUID_RE.test(id) || id === req.userId) throw httpError(404, 'not_found');
  return id;
};

async function areFriends(a, b) {
  const r = await pool.query(
    `SELECT 1 FROM friendships WHERE status = 'accepted'
      AND ((requester = $1 AND addressee = $2) OR (requester = $2 AND addressee = $1))`, [a, b]);
  return r.rowCount > 0;
}

async function blocked(a, b) {
  const r = await pool.query(
    'SELECT user_id FROM user_blocks WHERE (user_id = $1 AND blocked_id = $2) OR (user_id = $2 AND blocked_id = $1)', [a, b]);
  return { byMe: r.rows.some((x) => x.user_id === a), byThem: r.rows.some((x) => x.user_id === b) };
}

const out = (m, me) => ({
  id: Number(m.id), mine: m.sender === me, body: m.body, gameId: m.game_id ?? null,
  createdAt: m.created_at, read: Boolean(m.read_at),
});

// conversations: the last message with each person, unread count
app.get('/v1/messages', { preHandler: authenticate }, async (req) => {
  const r = await pool.query(
    `WITH mine AS (
       SELECT m.*, CASE WHEN m.sender = $1 THEN m.recipient ELSE m.sender END AS peer
         FROM messages m WHERE (m.sender = $1 OR m.recipient = $1) AND NOT m.hidden),
     last AS (SELECT DISTINCT ON (peer) * FROM mine ORDER BY peer, id DESC)
     SELECT l.*, ${NAME_SQL} AS name, u.avatar_at,
            (SELECT count(*) FROM mine x WHERE x.peer = l.peer AND x.recipient = $1 AND x.read_at IS NULL)::int AS unread
       FROM last l JOIN users u ON u.id = l.peer
      WHERE u.banned_at IS NULL
      ORDER BY l.id DESC LIMIT 100`, [req.userId]);
  return {
    items: r.rows.map((x) => ({
      userId: x.peer, name: x.name, avatarVersion: avatarVersion(x.avatar_at), unread: x.unread, last: out(x, req.userId),
    })),
    unread: r.rows.reduce((a, x) => a + x.unread, 0),
  };
});

// one conversation, newest last; ?before=<id> for older ones
app.get('/v1/messages/:userId', { preHandler: authenticate }, async (req) => {
  const peer = other(req);
  const before = Number.parseInt(req.query?.before ?? '', 10);
  const r = await pool.query(
    `SELECT * FROM messages
      WHERE ((sender = $1 AND recipient = $2) OR (sender = $2 AND recipient = $1)) AND NOT hidden
        AND ($3::bigint IS NULL OR id < $3)
      ORDER BY id DESC LIMIT 50`, [req.userId, peer, Number.isInteger(before) ? before : null]);
  const u = (await pool.query(`SELECT ${NAME_SQL} AS name, u.avatar_at FROM users u WHERE u.id = $1 AND u.banned_at IS NULL`, [peer])).rows[0];
  if (!u) throw httpError(404, 'not_found');
  const b = await blocked(req.userId, peer);
  return {
    user: { id: peer, name: u.name, avatarVersion: avatarVersion(u.avatar_at) },
    items: r.rows.reverse().map((m) => out(m, req.userId)),
    more: r.rows.length === 50,
    canWrite: !b.byMe && !b.byThem && (await areFriends(req.userId, peer)),
    blockedByMe: b.byMe,
  };
});

app.post('/v1/messages/:userId', { preHandler: authenticate, ...limit }, async (req) => {
  const peer = other(req);
  const body = String(req.body?.body ?? '').replace(/\r/g, '').trim().slice(0, MAX_LEN);
  const gameId = Number.isInteger(req.body?.gameId) && req.body.gameId > 0 ? req.body.gameId : null;
  if (!body && !gameId) throw httpError(400, 'empty_message');
  if (!(await areFriends(req.userId, peer))) throw httpError(403, 'not_friends');
  const b = await blocked(req.userId, peer);
  if (b.byMe || b.byThem) throw httpError(403, 'blocked');
  const m = (await pool.query(
    'INSERT INTO messages (sender, recipient, body, game_id) VALUES ($1, $2, $3, $4) RETURNING *',
    [req.userId, peer, body, gameId])).rows[0];
  // one notification per sender while there is something unread from them: a new message updates its text and
  // count and lifts it to the top of the list instead of adding another one
  const text = body ? body.slice(0, 80) : '🎮';
  const upd = await pool.query(
    `UPDATE notifications SET payload = payload || jsonb_build_object('text', $3::text, 'count', coalesce((payload->>'count')::int, 1) + 1),
            created_at = now()
      WHERE id = (SELECT id FROM notifications WHERE user_id = $1 AND kind = 'message' AND read_at IS NULL AND payload->>'userId' = $2
                   ORDER BY id DESC LIMIT 1)
      RETURNING id`, [peer, req.userId, text]);
  if (!upd.rowCount) {
    const name = (await pool.query(`SELECT ${NAME_SQL} AS name FROM users u WHERE u.id = $1`, [req.userId])).rows[0]?.name;
    await notify(peer, 'message', { userId: req.userId, name, text, count: 1 }).catch(() => {});
  }
  return out(m, req.userId);
});

app.post('/v1/messages/:userId/read', { preHandler: authenticate }, async (req) => {
  const peer = other(req);
  await pool.query('UPDATE messages SET read_at = now() WHERE recipient = $1 AND sender = $2 AND read_at IS NULL', [req.userId, peer]);
  await pool.query(
    `UPDATE notifications SET read_at = now() WHERE user_id = $1 AND kind = 'message' AND read_at IS NULL AND payload->>'userId' = $2`,
    [req.userId, peer]);
  return { ok: true };
});

// mark every conversation read
app.post('/v1/messages/read-all', { preHandler: authenticate }, async (req) => {
  const r = await pool.query('UPDATE messages SET read_at = now() WHERE recipient = $1 AND read_at IS NULL', [req.userId]);
  await pool.query("UPDATE notifications SET read_at = now() WHERE user_id = $1 AND kind = 'message' AND read_at IS NULL", [req.userId]);
  return { ok: true, read: r.rowCount };
});

// hide one of my messages (for both)
app.delete('/v1/messages/item/:id', { preHandler: authenticate }, async (req) => {
  await pool.query('UPDATE messages SET hidden = true WHERE id = $1 AND sender = $2', [Number(req.params.id) || 0, req.userId]);
  return { ok: true };
});

app.post('/v1/messages/item/:id/report', { preHandler: authenticate, ...limit }, async (req) => {
  const id = Number(req.params.id) || 0;
  const m = (await pool.query('SELECT 1 FROM messages WHERE id = $1 AND recipient = $2', [id, req.userId])).rows[0];
  if (!m) throw httpError(404, 'not_found');
  await pool.query(
    'INSERT INTO message_reports (message_id, reporter, reason) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING',
    [id, req.userId, String(req.body?.reason ?? '').slice(0, 300) || null]);
  return { ok: true };
});

app.put('/v1/blocks/:userId', { preHandler: authenticate }, async (req) => {
  const peer = other(req);
  await pool.query('INSERT INTO user_blocks (user_id, blocked_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [req.userId, peer]);
  return { blocked: true };
});

app.delete('/v1/blocks/:userId', { preHandler: authenticate }, async (req) => {
  await pool.query('DELETE FROM user_blocks WHERE user_id = $1 AND blocked_id = $2', [req.userId, other(req)]);
  return { blocked: false };
});

// for the creator / moderators: reported messages
app.get('/v1/admin/message-reports', { preHandler: authenticate }, async (req) => {
  if (!['creator', 'moderator'].includes(req.role)) throw httpError(403, 'forbidden');
  const r = await pool.query(
    `SELECT r.message_id, r.reason, r.created_at, m.body, m.sender, ${NAME_SQL} AS sender_name
       FROM message_reports r JOIN messages m ON m.id = r.message_id JOIN users u ON u.id = m.sender
      ORDER BY r.created_at DESC LIMIT 100`);
  return { items: r.rows };
});
