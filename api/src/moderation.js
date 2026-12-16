// Moderation for the creator, in one queue: reported messages and comments, new Russian translations
// to check, and how many player-added games wait in their own queue. Players report comments here.
import { app, pool, authenticate, requireModerator, httpError, NAME_SQL } from './core.js';

const limit = { config: { rateLimit: { max: 20, timeWindow: '1 minute' } } };
const KINDS = { comment: 'game_comments', news_comment: 'news_comments' };

async function report(req, kind) {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) throw httpError(400, 'invalid_id');
  const row = (await pool.query(`SELECT user_id FROM ${KINDS[kind]} WHERE id = $1`, [id])).rows[0];
  if (!row) throw httpError(404, 'not_found');
  if (row.user_id === req.userId) throw httpError(400, 'own_content');
  await pool.query(
    `INSERT INTO content_reports (kind, target_id, reporter, reason) VALUES ($1, $2, $3, $4)
     ON CONFLICT (kind, target_id, reporter) DO NOTHING`,
    [kind, id, req.userId, String(req.body?.reason ?? '').slice(0, 300) || null]);
  return { ok: true };
}

app.post('/v1/comments/:id/report', { preHandler: authenticate, ...limit }, (req) => report(req, 'comment'));
app.post('/v1/news-comments/:id/report', { preHandler: authenticate, ...limit }, (req) => report(req, 'news_comment'));

const person = (id, name) => ({ id, name });

app.get('/v1/admin/mod-queue', { preHandler: requireModerator }, async () => {
  const msgs = (await pool.query(
    `SELECT m.id, m.body, m.game_id, m.created_at, m.sender, ${NAME_SQL} AS author, count(r.*)::int AS reports,
            array_remove(array_agg(DISTINCT r.reason), NULL) AS reasons, max(r.created_at) AS last
       FROM message_reports r JOIN messages m ON m.id = r.message_id JOIN users u ON u.id = m.sender
      WHERE r.resolved_at IS NULL AND NOT m.hidden
      GROUP BY m.id, u.id ORDER BY last DESC LIMIT 100`)).rows;
  const comments = (await pool.query(
    `SELECT r.kind, r.target_id AS id, coalesce(gc.body, nc.body) AS body, coalesce(gc.created_at, nc.created_at) AS created_at,
            gc.game_id, nc.news_id, u.id AS author_id, ${NAME_SQL} AS author, count(*)::int AS reports,
            array_remove(array_agg(DISTINCT r.reason), NULL) AS reasons, max(r.created_at) AS last
       FROM content_reports r
       LEFT JOIN game_comments gc ON r.kind = 'comment' AND gc.id = r.target_id
       LEFT JOIN news_comments nc ON r.kind = 'news_comment' AND nc.id = r.target_id
       JOIN users u ON u.id = coalesce(gc.user_id, nc.user_id)
      WHERE r.resolved_at IS NULL
      GROUP BY r.kind, r.target_id, gc.body, nc.body, gc.created_at, nc.created_at, gc.game_id, nc.news_id, u.id
      ORDER BY last DESC LIMIT 100`)).rows;
  const translations = (await pool.query(
    `SELECT t.id, t.game_id, t.studio, t.platform_name, t.version, t.url, t.created_at, u.id AS author_id, ${NAME_SQL} AS author,
            coalesce(gm.name, cg.name) AS game_name
       FROM ru_translations t JOIN users u ON u.id = t.added_by
       LEFT JOIN game_meta gm ON gm.game_id = t.game_id LEFT JOIN custom_games cg ON cg.id = t.game_id
      WHERE t.reviewed_at IS NULL AND u.role <> 'creator'
      ORDER BY t.created_at DESC LIMIT 100`)).rows;
  const games = (await pool.query(
    'SELECT count(*)::int AS n FROM custom_games WHERE created_by IS NOT NULL AND source IS NULL AND reviewed_at IS NULL')).rows[0].n;
  const items = [
    ...msgs.map((m) => ({
      kind: 'message', id: Number(m.id), body: m.body, gameId: m.game_id, createdAt: m.created_at,
      author: person(m.sender, m.author), reports: m.reports, reasons: m.reasons, at: m.last,
    })),
    ...comments.map((c) => ({
      kind: c.kind, id: Number(c.id), body: c.body, gameId: c.game_id ?? null, newsId: c.news_id ? Number(c.news_id) : null,
      createdAt: c.created_at, author: person(c.author_id, c.author), reports: c.reports, reasons: c.reasons, at: c.last,
    })),
    ...translations.map((t) => ({
      kind: 'translation', id: Number(t.id), body: [t.studio, t.platform_name, t.version].filter(Boolean).join(' · '),
      url: t.url, gameId: t.game_id, gameName: t.game_name, createdAt: t.created_at, author: person(t.author_id, t.author),
      reports: 0, reasons: [], at: t.created_at,
    })),
  ].sort((a, b) => new Date(b.at) - new Date(a.at));
  return { items, pendingGames: games, total: items.length + games };
});

// keep: the report is closed (or the translation marked checked); remove: the thing is hidden / deleted
app.post('/v1/admin/mod/:kind/:id', { preHandler: requireModerator }, async (req) => {
  const { kind } = req.params;
  const id = Number(req.params.id);
  const remove = req.body?.action === 'remove';
  if (!Number.isInteger(id) || id <= 0) throw httpError(400, 'invalid_id');
  if (kind === 'message') {
    if (remove) await pool.query('UPDATE messages SET hidden = true WHERE id = $1', [id]);
    await pool.query('UPDATE message_reports SET resolved_at = now() WHERE message_id = $1 AND resolved_at IS NULL', [id]);
  } else if (Object.hasOwn(KINDS, kind)) {
    if (remove) await pool.query(`DELETE FROM ${KINDS[kind]} WHERE id = $1`, [id]);
    await pool.query('UPDATE content_reports SET resolved_at = now() WHERE kind = $1 AND target_id = $2 AND resolved_at IS NULL', [kind, id]);
  } else if (kind === 'translation') {
    if (remove) await pool.query('DELETE FROM ru_translations WHERE id = $1', [id]);
    else await pool.query('UPDATE ru_translations SET reviewed_at = now() WHERE id = $1', [id]);
  } else {
    throw httpError(400, 'invalid_kind');
  }
  return { ok: true };
});

/** For the badge on the creator's menu. */
app.get('/v1/admin/mod-count', { preHandler: requireModerator }, async () => {
  const r = (await pool.query(
    `SELECT (SELECT count(DISTINCT message_id) FROM message_reports WHERE resolved_at IS NULL)
          + (SELECT count(*) FROM (SELECT DISTINCT kind, target_id FROM content_reports WHERE resolved_at IS NULL) x)
          + (SELECT count(*) FROM ru_translations t JOIN users u ON u.id = t.added_by WHERE t.reviewed_at IS NULL AND u.role <> 'creator')
          + (SELECT count(*) FROM custom_games WHERE created_by IS NOT NULL AND source IS NULL AND reviewed_at IS NULL) AS n`)).rows[0];
  return { count: Number(r.n) };
});
