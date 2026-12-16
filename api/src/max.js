// MAX Mini App integration. MAX WebAppData is verified only on the server.
import crypto from 'node:crypto';
import { app, pool, httpError, authenticate, authLimit, issueTokens, userState } from './core.js';

const TOKEN = (process.env.MAX_BOT_TOKEN ?? '').trim();
export const MAX_APP_URL = (process.env.MAX_APP_URL ?? '').trim();
export const MAX_BOT_USERNAME = (process.env.MAX_BOT_USERNAME ?? '').trim().replace(/^@/, '');
export const maxConfigured = () => Boolean(TOKEN);

const safeEqualHex = (a, b) => {
  if (typeof a !== 'string' || typeof b !== 'string' || !/^[0-9a-f]{64}$/i.test(a) || !/^[0-9a-f]{64}$/i.test(b)) return false;
  return crypto.timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
};

/** Validate the exact WebAppData string supplied by window.WebApp.initData. */
export function verifyMaxInitData(initData, maxAgeSec = 86400) {
  if (!TOKEN || typeof initData !== 'string' || initData.length > 8192) return null;
  let params;
  try { params = [...new URLSearchParams(initData).entries()]; } catch { return null; }
  const counts = new Map();
  for (const [key] of params) counts.set(key, (counts.get(key) ?? 0) + 1);
  if ([...counts.values()].some((count) => count !== 1)) return null;
  const hashes = params.filter(([key]) => key === 'hash');
  if (hashes.length !== 1) return null;
  const receivedHash = hashes[0][1];
  const authDate = Number(params.find(([key]) => key === 'auth_date')?.[1]);
  const now = Math.floor(Date.now() / 1000);
  if (!Number.isSafeInteger(authDate) || authDate <= 0 || authDate > now + 60 || now - authDate > maxAgeSec) return null;

  const launchParams = params
    .filter(([key]) => key !== 'hash')
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([key, value]) => `${key}=${value}`)
    .join('\n');
  const secretKey = crypto.createHmac('sha256', 'WebAppData').update(TOKEN).digest();
  const computedHash = crypto.createHmac('sha256', secretKey).update(launchParams).digest('hex');
  if (!safeEqualHex(receivedHash, computedHash)) return null;

  let user;
  try { user = JSON.parse(params.find(([key]) => key === 'user')?.[1] ?? ''); } catch { return null; }
  if (!user?.id || !/^\d+$/.test(String(user.id))) return null;
  const name = [user.first_name, user.last_name].filter(Boolean).join(' ').trim().slice(0, 80)
    || (user.username ? `@${String(user.username).slice(0, 40)}` : null);
  return {
    id: String(user.id),
    name,
    username: user.username ? String(user.username).slice(0, 40) : null,
    lang: String(user.language_code ?? '').startsWith('ru') ? 'ru' : 'en',
  };
}

async function linkedUser(maxId) {
  return (await pool.query("SELECT user_id FROM identities WHERE provider = 'max' AND subject = $1", [maxId])).rows[0]?.user_id ?? null;
}

async function saveLink(userId, user) {
  await pool.query(
    `INSERT INTO identities (provider, subject, user_id, name) VALUES ('max', $1, $2, $3)
     ON CONFLICT (provider, subject) DO UPDATE SET name = EXCLUDED.name`,
    [user.id, userId, user.username ? `@${user.username}` : user.name]);
  await pool.query(
    `INSERT INTO max_links (user_id, max_id, lang) VALUES ($1, $2, $3)
     ON CONFLICT (user_id) DO UPDATE SET max_id = EXCLUDED.max_id, lang = EXCLUDED.lang`,
    [userId, user.id, user.lang]);
}

async function signedIn(userId) {
  const state = await userState(userId);
  if (!state) throw httpError(401, 'unauthorized');
  if (state.banned) throw httpError(403, 'banned');
  const user = (await pool.query('SELECT id, email, display_name, role FROM users WHERE id = $1', [userId])).rows[0];
  return { status: 'ok', user: { id: user.id, email: user.email, displayName: user.display_name, role: user.role }, ...(await issueTokens(user.id)) };
}

app.get('/v1/max/info', async () => ({
  enabled: maxConfigured(),
  appUrl: MAX_APP_URL || null,
  botUsername: MAX_BOT_USERNAME || null,
}));

app.post('/v1/auth/max', authLimit, async (req) => {
  if (!TOKEN) throw httpError(503, 'max_off');
  const maxUser = verifyMaxInitData(req.body?.initData);
  if (!maxUser) throw httpError(401, 'invalid_init_data');
  let userId = await linkedUser(maxUser.id);
  if (!userId) {
    if (req.body?.create !== true) return { status: 'unlinked', name: maxUser.name, username: maxUser.username };
    const created = await pool.query(
      `INSERT INTO users (email, password_hash, display_name, role, ach_initialized)
       VALUES ($1, NULL, $2, 'user', true) RETURNING id`,
      [`max-${maxUser.id}@id.svaga.invalid`, maxUser.name]);
    userId = created.rows[0].id;
    await saveLink(userId, maxUser);
  }
  return signedIn(userId);
});

app.post('/v1/max/link', { preHandler: authenticate, ...authLimit }, async (req) => {
  if (!TOKEN) throw httpError(503, 'max_off');
  const maxUser = verifyMaxInitData(req.body?.initData);
  if (!maxUser) throw httpError(401, 'invalid_init_data');
  const owner = await linkedUser(maxUser.id);
  if (owner && owner !== req.userId) throw httpError(409, 'taken');
  const existing = (await pool.query("SELECT subject FROM identities WHERE provider = 'max' AND user_id = $1", [req.userId])).rows[0];
  if (existing && existing.subject !== maxUser.id) {
    await pool.query("DELETE FROM identities WHERE provider = 'max' AND user_id = $1", [req.userId]);
  }
  await saveLink(req.userId, maxUser);
  return { ok: true };
});

app.get('/v1/max/me', { preHandler: authenticate }, async (req) => {
  const row = (await pool.query(
    `SELECT i.name FROM identities i WHERE i.provider = 'max' AND i.user_id = $1`, [req.userId])).rows[0];
  return { enabled: maxConfigured(), linked: Boolean(row), name: row?.name ?? null };
});

app.delete('/v1/max/link', { preHandler: authenticate, ...authLimit }, async (req) => {
  await pool.query("DELETE FROM identities WHERE provider = 'max' AND user_id = $1", [req.userId]);
  await pool.query('DELETE FROM max_links WHERE user_id = $1', [req.userId]);
  return { ok: true };
});
