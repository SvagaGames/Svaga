// Shared state and helpers: config, database pool, Fastify app, authentication, small utilities.
import Fastify from 'fastify';
import cors from '@fastify/cors';
import rateLimit from '@fastify/rate-limit';
import jwt from 'jsonwebtoken';
import crypto from 'node:crypto';
import pg from 'pg';

export const env = {
  DATABASE_URL: process.env.DATABASE_URL,
  JWT_SECRET: process.env.JWT_SECRET,
  PORT: process.env.PORT ?? '3300',
  HOST: process.env.HOST ?? '127.0.0.1',
  TWITCH_CLIENT_ID: process.env.TWITCH_CLIENT_ID ?? '',
  TWITCH_CLIENT_SECRET: process.env.TWITCH_CLIENT_SECRET ?? '',
  TRANSLATE_PROVIDER: process.env.TRANSLATE_PROVIDER ?? '',
  YANDEX_API_KEY: process.env.YANDEX_API_KEY ?? '',
  YANDEX_FOLDER_ID: process.env.YANDEX_FOLDER_ID ?? '',
  LIBRE_URL: process.env.LIBRE_URL ?? '',
  LIBRE_API_KEY: process.env.LIBRE_API_KEY ?? '',
  MYMEMORY_EMAIL: process.env.MYMEMORY_EMAIL ?? '',
  STEAM_API_KEY: (process.env.STEAM_API_KEY ?? '').trim(),
  RA_API_KEY: (process.env.RA_API_KEY ?? '').trim(),
  MOBYGAMES_API_KEY: (process.env.MOBYGAMES_API_KEY ?? '').trim(),
  TMDB_API_KEY: (process.env.TMDB_API_KEY ?? '').trim(),
  GOOGLE_BOOKS_KEY: (process.env.GOOGLE_BOOKS_KEY ?? '').trim(),
  AVATAR_DIR: process.env.AVATAR_DIR ?? '/opt/svaga/data/avatars',
  CREATOR_EMAIL: (process.env.CREATOR_EMAIL ?? '').trim().toLowerCase(),
  SMTP_HOST: process.env.SMTP_HOST ?? '',
  SMTP_PORT: process.env.SMTP_PORT ?? '465',
  SMTP_USER: process.env.SMTP_USER ?? '',
  SMTP_PASS: process.env.SMTP_PASS ?? '',
  SMTP_FROM: process.env.SMTP_FROM ?? '',
  // secret achievements: tuned by the project owner, empty = not awarded
  PIONEER_LIMIT: Number(process.env.PIONEER_LIMIT ?? '100'),
  FOUNDER_UNTIL: process.env.FOUNDER_UNTIL ?? '',      // YYYY-MM-DD: registered before this day
  ANNIVERSARY_MD: process.env.ANNIVERSARY_MD ?? '',    // MM-DD: the project's anniversary day
};

if (!env.DATABASE_URL || !env.JWT_SECRET) {
  console.error('DATABASE_URL and JWT_SECRET are required');
  process.exit(1);
}

export const pool = new pg.Pool({
  connectionString: env.DATABASE_URL, max: 10,
  connectionTimeoutMillis: 10000,   // do not hang forever when the database is busy or restarting
  idleTimeoutMillis: 30000,
  statement_timeout: 60000,         // one stuck query must not hold a connection for good
  keepAlive: true,
});
// an idle connection dropped by Postgres (restart, network) emits 'error'; without a listener that kills the whole process
pool.on('error', (e) => console.error('pg pool error:', e.message));
export const app = Fastify({ logger: process.env.LOG_LEVEL !== 'silent', trustProxy: true, forceCloseConnections: 'idle', keepAliveTimeout: 65000 });

await app.register(cors, { origin: true });
await app.register(rateLimit, { max: 240, timeWindow: '1 minute' });
app.addContentTypeParser('image/jpeg', { parseAs: 'buffer', bodyLimit: 600 * 1024 }, (req, body, done) => done(null, body));

export function httpError(status, message, extra) {
  const e = new Error(message);
  e.statusCode = status;
  if (extra) e.extra = extra;
  return e;
}

// every answer: no MIME sniffing, no framing of our pages by other sites
// request statistics for the Creator's «Server» report: per hour, the last 26 hours, plus recent 5xx times
export const reqStats = { hours: new Map(), recent: [] };
app.addHook('onResponse', async (req, reply) => {
  const now = Date.now();
  const h = now - (now % 3600000);
  const b = reqStats.hours.get(h) ?? { n: 0, e5: 0, e4: 0, slow: 0, ms: 0 };
  const ms = reply.elapsedTime ?? 0;
  b.n++; b.ms += ms;
  if (reply.statusCode >= 500) { b.e5++; reqStats.recent.push(now); } else if (reply.statusCode >= 400) b.e4++;
  if (ms > 2000) b.slow++;
  reqStats.hours.set(h, b);
  if (reqStats.hours.size > 26) for (const k of [...reqStats.hours.keys()].sort((x, y) => x - y).slice(0, reqStats.hours.size - 26)) reqStats.hours.delete(k);
  while (reqStats.recent.length && reqStats.recent[0] < now - 10 * 60000) reqStats.recent.shift();
});

app.addHook('onSend', async (req, reply) => {
  reply.header('X-Content-Type-Options', 'nosniff');
  if (!reply.hasHeader('X-Frame-Options')) reply.header('X-Frame-Options', 'DENY');
});

app.setErrorHandler((err, req, reply) => {
  const status = err.statusCode && err.statusCode < 600 ? err.statusCode : 500;
  if (status >= 500) req.log.error(err);
  reply.status(status).send({ error: status >= 500 ? 'internal_error' : err.message, ...(err.extra ?? {}) });
});

export const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
export const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
export const UUID_RE = /^[0-9a-f-]{36}$/i;
export const CUSTOM_ID_BASE = 900000000;
export const STATUSES = ['backlog', 'playing', 'completed', 'dropped', 'wont_play'];

export const intParam = (v, def, max) => {
  const n = Number.parseInt(v ?? '', 10);
  return Number.isInteger(n) && n >= 0 ? Math.min(n, max) : def;
};

export const avatarVersion = (d) => (d ? Math.floor(new Date(d).getTime() / 1000) : 0);

// ---------- tokens ----------
const ACCESS_TTL = 3600;

export function signAccess(userId, authVersion = 0, sessionId) {
  return jwt.sign({ ver: authVersion, ...(sessionId ? { sid: sessionId } : {}) }, env.JWT_SECRET, { subject: userId, expiresIn: ACCESS_TTL });
}

// When called inside a transaction, its caller has already locked the user row.
export async function issueTokens(userId, { db, authVersion, expectedVersion } = {}) {
  if (!db) {
    const conn = await pool.connect();
    try {
      await conn.query('BEGIN');
      const user = (await conn.query('SELECT auth_version, banned_at FROM users WHERE id = $1 FOR UPDATE', [userId])).rows[0];
      if (!user || (expectedVersion !== undefined && user.auth_version !== expectedVersion))
        throw httpError(401, 'unauthorized');
      if (user.banned_at) throw httpError(403, 'banned');
      const tokens = await issueTokens(userId, { db: conn, authVersion: user.auth_version });
      await conn.query('COMMIT');
      return tokens;
    } catch (error) {
      await conn.query('ROLLBACK').catch(() => {});
      throw error;
    } finally { conn.release(); }
  }
  const refresh = crypto.randomBytes(48).toString('base64url');
  const family = crypto.randomUUID();
  await db.query(`INSERT INTO refresh_tokens (user_id,token_hash,expires_at,family_id,family_started_at)
    VALUES ($1,$2,now()+interval '180 days',$3,now())`, [userId,sha256(refresh),family]);
  return sessionTokens(userId,authVersion,family,refresh);
}

// Store only hashes; a retry derives the same successor with a domain-separated HMAC.
export function nextRefreshToken(parent) {
  return crypto.createHmac('sha512',env.JWT_SECRET).update('svaga.refresh.successor.v1\\0').update(parent)
    .digest().subarray(0,48).toString('base64url');
}
export function sessionTokens(userId,authVersion,family,refresh) {
  return {accessToken:signAccess(userId,authVersion,family),refreshToken:refresh,expiresIn:ACCESS_TTL};
}

// ---------- users: ban state and role are cached for a few seconds ----------
const stateCache = new Map();
export async function userState(userId, fresh = false) {
  const hit = stateCache.get(userId);
  if (!fresh && hit && hit.exp > Date.now()) return hit.v;
  const r = await pool.query('SELECT role, banned_at, ban_reason, auth_version FROM users WHERE id = $1', [userId]);
  const v = r.rowCount
    ? { role: r.rows[0].role, banned: Boolean(r.rows[0].banned_at), reason: r.rows[0].ban_reason, authVersion: r.rows[0].auth_version }
    : null;
  stateCache.set(userId, { v, exp: Date.now() + 15000 });
  return v;
}
export const forgetState = (userId) => stateCache.delete(userId);

// ---------- activity days for the creator's pulse: one row per player, day (Moscow) and app ----------
const seenToday = new Set();
let seenDay = '';
export function appOf(req) {
  const c = String(req.headers['x-client'] || '').toLowerCase();
  if (c.startsWith('svaga-life')) return 'life';
  if (c.startsWith('svaga-archive-desktop')) return 'windows';
  if (c.startsWith('svaga-archive-android')) return 'android';
  if (c.startsWith('svaga-archive-tg')) return 'telegram';
  if (c.startsWith('svaga-archive-web')) return 'web';
  if (String(req.url).startsWith('/v1/life/')) return 'life';
  const ua = String(req.headers['user-agent'] || '');
  if (/Mozilla/.test(ua)) return 'web';
  if (/Dalvik|okhttp/i.test(ua)) return 'android';
  if (/Java/.test(ua)) return 'windows';
  return 'other';
}
function markActive(req) {
  const day = new Date(Date.now() + 3 * 3600e3).toISOString().slice(0, 10);
  if (day !== seenDay) { seenToday.clear(); seenDay = day; }
  const app = appOf(req);
  const key = `${req.userId}|${app}`;
  if (seenToday.has(key)) return;
  seenToday.add(key);
  pool.query('INSERT INTO user_days (user_id, day, app) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING', [req.userId, day, app])
    .catch(() => seenToday.delete(key));
}

export async function authenticate(req) {
  const h = req.headers.authorization || '';
  if (!h.startsWith('Bearer ')) throw httpError(401, 'unauthorized');
  let sub, ver, sid;
  try {
    const token = jwt.verify(h.slice(7), env.JWT_SECRET, { algorithms: ['HS256'] });
    sub = token.sub;
    ver = token.ver ?? 0;
    sid = token.sid;
    if (!UUID_RE.test(sub ?? '') || !Number.isInteger(ver) ||
      (sid !== undefined && (typeof sid !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(sid))))
      throw new Error('invalid token');
  } catch {
    throw httpError(401, 'unauthorized');
  }
  const st = await userState(sub, true);
  if (!st || st.authVersion !== ver) throw httpError(401, 'unauthorized');
  if (st.banned) throw httpError(403, 'banned');
  if (sid && !(await pool.query(
    'SELECT 1 FROM refresh_tokens WHERE user_id=$1 AND family_id=$2 AND used_at IS NULL AND expires_at > now() LIMIT 1',
    [sub,sid])).rowCount) throw httpError(401,'unauthorized');
  req.sessionId = sid || null;
  req.userId = sub;
  req.authVersion = ver;
  req.role = st.role;
  markActive(req);
  const tz = Number.parseInt(req.headers['x-tz-offset'] ?? '0', 10);
  req.tz = Number.isInteger(tz) && Math.abs(tz) <= 840 ? tz : 0;
}

export async function requireCreator(req) {
  await authenticate(req);
  if (req.role !== 'creator') throw httpError(403, 'forbidden');
}

export const authLimit = { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } };
export const friendLimit = { config: { rateLimit: { max: 40, timeWindow: '1 minute' } } };

// ---------- activity and notifications ----------
export async function touchActivity(userId, tz = 0) {
  await pool.query(
    `INSERT INTO activity_days (user_id, day)
     VALUES ($1, ((now() AT TIME ZONE 'UTC') + make_interval(mins => $2))::date)
     ON CONFLICT DO NOTHING`,
    [userId, tz],
  );
}

/** Extra deliveries of every notification (the Telegram bot). A failing one never breaks the caller. */
export const notifyHooks = [];

export async function notify(userId, kind, payload = {}) {
  await pool.query('INSERT INTO notifications (user_id, kind, payload) VALUES ($1, $2, $3)',
    [userId, kind, JSON.stringify(payload)]);
  for (const h of notifyHooks) Promise.resolve().then(() => h(userId, kind, payload)).catch(() => {});
}

export const NAME_SQL = "COALESCE(u.display_name, 'Player ' || substr(u.id::text, 1, 4))";

export async function displayNameOf(userId) {
  const r = await pool.query(`SELECT ${NAME_SQL} AS name FROM users u WHERE u.id = $1`, [userId]);
  return r.rows[0]?.name ?? '';
}

// ---------- mail (optional) ----------
export function mailConfigured() {
  return Boolean(env.SMTP_HOST && env.SMTP_FROM);
}

export async function sendMail(to, subject, text) {
  if (!mailConfigured()) {
    app.log.warn({ to }, 'SMTP is not configured: mail not sent');
    return false;
  }
  try {
    const { default: nodemailer } = await import('nodemailer');
    const port = Number(env.SMTP_PORT) || 465;
    const tr = nodemailer.createTransport({
      host: env.SMTP_HOST, port, secure: port === 465,
      auth: env.SMTP_USER ? { user: env.SMTP_USER, pass: env.SMTP_PASS } : undefined,
    });
    await tr.sendMail({ from: env.SMTP_FROM, to, subject, text });
    return true;
  } catch (e) {
    app.log.error({ err: e.message }, 'mail failed');
    return false;
  }
}

/** Guests (no account yet) may read the catalog: with a token it works as usual, without one req.userId is null. */
export async function authOptional(req) {
  if (req.headers.authorization) return authenticate(req);
  req.userId = null;
  req.role = 'guest';
  req.tz = 0;
}

/** The creator and the moderators the creator appointed (delete games, handle reports). */
export async function requireModerator(req) {
  await authenticate(req);
  if (req.role !== 'creator' && req.role !== 'moderator') throw httpError(403, 'forbidden');
}
