// Bug reports and ideas from every Svaga app. Only the creator reads them.
import { app, pool, httpError, authOptional, requireCreator, appOf, NAME_SQL } from './core.js';
import { tellCreators } from './telegram.js';

const APP_TITLE = { android: 'Archive Android', windows: 'Archive Windows', web: 'Archive в браузере', telegram: 'Archive в Telegram', life: 'Svaga Life', other: 'приложения' };
const KINDS = new Set(['bug', 'idea', 'other']);
const STATUSES = new Set(['new', 'planned', 'done', 'rejected']);
const str = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
// a bad actor without an account can't flood the list: 5 a minute per address, 30 a day per address
const perDay = new Map();

app.post('/v1/feedback', { preHandler: authOptional, config: { rateLimit: { max: 5, timeWindow: '1 minute' } } }, async (req) => {
  const kind = KINDS.has(req.body?.kind) ? req.body.kind : 'other';
  const body = str(req.body?.text, 3000);
  if (body.length < 5) throw httpError(400, 'too_short');
  const day = new Date().toISOString().slice(0, 10);
  const key = `${day}|${req.userId || req.ip}`;
  const n = (perDay.get(key) || 0) + 1;
  if (n > 30) throw httpError(429, 'too_many');
  if (perDay.size > 50000) perDay.clear();
  perDay.set(key, n);
  // the app's own error log, if the player agreed to attach it; drop anything that looks like a token
  const log = str(req.body?.log, 20000).replace(/(Bearer\s+|eyJ)[A-Za-z0-9._-]{10,}/g, '$1…') || null;
  const appName = appOf(req);
  const r = await pool.query(
    `INSERT INTO feedback (user_id, app, version, device, kind, body, log) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
    [req.userId ?? null, appName, str(req.body?.version, 30) || null, str(req.body?.device, 80) || null, kind, body, log]);
  const icon = kind === 'bug' ? '🐞' : kind === 'idea' ? '💡' : '✉️';
  tellCreators(`${icon} Отзыв · ${APP_TITLE[appName] || appName}: ${body.slice(0, 300)}`, '/creator').catch(() => {});
  return { ok: true, id: Number(r.rows[0].id) };
});

app.get('/v1/admin/feedback', { preHandler: requireCreator }, async (req) => {
  const status = STATUSES.has(req.query?.status) ? req.query.status : null;
  const r = await pool.query(
    `SELECT f.*, ${NAME_SQL} AS name FROM feedback f LEFT JOIN users u ON u.id = f.user_id
      WHERE ($1::text IS NULL AND f.status IN ('new', 'planned')) OR f.status = $1
      ORDER BY (f.status = 'new') DESC, f.created_at DESC LIMIT 200`, [status]);
  const counts = Object.fromEntries((await pool.query(
    'SELECT status, count(*)::int AS n FROM feedback GROUP BY status')).rows.map((x) => [x.status, x.n]));
  return {
    counts,
    items: r.rows.map((f) => ({
      id: Number(f.id), app: f.app, version: f.version, device: f.device, kind: f.kind, text: f.body, hasLog: !!f.log,
      status: f.status, note: f.note, createdAt: f.created_at, user: f.user_id ? { id: f.user_id, name: f.name } : null,
    })),
  };
});

app.get('/v1/admin/feedback/:id/log', { preHandler: requireCreator }, async (req) => {
  const id = Number(req.params.id);
  if (!Number.isSafeInteger(id)) throw httpError(400, 'invalid_id');
  const r = await pool.query('SELECT log FROM feedback WHERE id = $1', [id]);
  if (!r.rowCount) throw httpError(404, 'not_found');
  return { log: r.rows[0].log ?? '' };
});

app.post('/v1/admin/feedback/:id', { preHandler: requireCreator }, async (req) => {
  const id = Number(req.params.id);
  if (!Number.isSafeInteger(id)) throw httpError(400, 'invalid_id');
  const status = STATUSES.has(req.body?.status) ? req.body.status : null;
  if (!status) throw httpError(400, 'invalid_status');
  const r = await pool.query(
    `UPDATE feedback SET status = $2, note = COALESCE($3, note), done_at = CASE WHEN $2 IN ('done', 'rejected') THEN now() ELSE NULL END
      WHERE id = $1`, [id, status, str(req.body?.note, 500) || null]);
  if (!r.rowCount) throw httpError(404, 'not_found');
  return { ok: true };
});

app.get('/v1/admin/feedback-count', { preHandler: requireCreator }, async () => {
  const r = await pool.query("SELECT count(*)::int AS n FROM feedback WHERE status = 'new'");
  return { count: r.rows[0].n };
});

// old finished reports are not kept forever
setInterval(() => {
  pool.query("DELETE FROM feedback WHERE status IN ('done', 'rejected') AND done_at < now() - interval '180 days'").catch(() => {});
}, 24 * 3600e3).unref();
