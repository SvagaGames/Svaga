// Security-sensitive operations are scoped to the authenticated Svaga ID, never a user id from the body.
import crypto from 'node:crypto';
import { unlink } from 'node:fs/promises';
import { join } from 'node:path';

export function realEmail(value) {
  return typeof value === 'string' && value.length <= 254
    && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)
    && !value.toLowerCase().endsWith('@id.svaga.invalid');
}
export const normalizeEmail = (value) => typeof value === 'string' ? value.trim().toLowerCase() : '';
export const validNewPassword = (value) => typeof value === 'string' && value.length >= 8 && Buffer.byteLength(value, 'utf8') <= 72;
export const hasVerifiedEmail = (user) => realEmail(user?.email) && Boolean(user.email_verified_at);
export const validCode = (value) => typeof value === 'string' && /^\d{6}$/.test(value.trim());
export const codeDigest = (secret, id, email, code) => crypto.createHmac('sha256', secret)
  .update(JSON.stringify(['account-email-link', id, email, code])).digest('hex');
export function equalDigest(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const left = Buffer.from(a), right = Buffer.from(b);
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}
export async function transaction(pool, fn) {
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    const result = await fn(db);
    await db.query('COMMIT');
    return result;
  } catch (error) {
    await db.query('ROLLBACK').catch(() => {});
    throw error;
  } finally { db.release(); }
}
export async function revokeAccountSessions(db, userId) {
  await db.query('UPDATE users SET auth_version = auth_version + 1 WHERE id = $1', [userId]);
  await db.query('DELETE FROM refresh_tokens WHERE user_id = $1', [userId]);
  await db.query('DELETE FROM oauth_codes WHERE user_id = $1', [userId]);
  await db.query('DELETE FROM device_logins WHERE user_id = $1', [userId]);
  await db.query('DELETE FROM oauth_states WHERE user_id = $1', [userId]);
}

export function registerAccountSecurity({ app, pool, env, httpError, authenticate, bcrypt, mailConfigured, sendMail, forgetState }) {
  const opts = (max) => ({ preHandler: authenticate, config: { rateLimit: { max, timeWindow: '1 minute' } } });
  const lock = async (db, req) => {
    const u = (await db.query('SELECT id, email, email_verified_at, password_hash, role, banned_at, auth_version FROM users WHERE id = $1 FOR UPDATE', [req.userId])).rows[0];
    if (!u || u.auth_version !== req.authVersion) throw httpError(401, 'unauthorized');
    if (u.banned_at) throw httpError(403, 'banned');
    return u;
  };
  const passwordProof = async (u, supplied) => {
    if (!u.password_hash) return;
    if (typeof supplied !== 'string' || supplied.length > 128 || !(await bcrypt.compare(supplied, u.password_hash)))
      throw httpError(400, 'invalid_credentials');
  };
  const checkNewPassword = (p) => { if (!validNewPassword(p)) throw httpError(400, 'invalid_password'); };
  const checkAvailableEmail = async (db, id, email) => {
    // Serialize competing claim confirmations. The users.email unique constraint is the final guard.
    await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [email]);
    if ((await db.query('SELECT 1 FROM users WHERE lower(email) = $1 AND id <> $2', [email, id])).rowCount)
      throw httpError(409, 'email_taken');
  };

  app.get('/v1/me/account/security', opts(30), async (req) => {
    const u = (await pool.query('SELECT email, email_verified_at, password_hash IS NOT NULL AS has_password, role FROM users WHERE id = $1', [req.userId])).rows[0];
    if (!u) throw httpError(401, 'unauthorized');
    return { email: realEmail(u.email) ? u.email : null, emailVerified: hasVerifiedEmail(u),
      hasPassword: Boolean(u.has_password), mailOn: mailConfigured(), canDelete: u.role !== 'creator' };
  });

  app.post('/v1/me/email/link/send-code', opts(5), async (req) => {
    const email = normalizeEmail(req.body?.email);
    if (!realEmail(email)) throw httpError(400, 'invalid_email');
    if (!mailConfigured()) throw httpError(503, 'mail_off');
    const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
    const hash = codeDigest(env.JWT_SECRET, req.userId, email, code);
    await transaction(pool, async (db) => {
      const u = await lock(db, req);
      if (hasVerifiedEmail(u)) throw httpError(409, 'email_already_verified');
      await passwordProof(u, req.body?.currentPassword);
      await checkAvailableEmail(db, u.id, email);
      if ((await db.query("SELECT 1 FROM account_email_links WHERE user_id = $1 AND created_at > now() - interval '60 seconds'", [u.id])).rowCount)
        throw httpError(429, 'too_soon');
      await db.query(`INSERT INTO account_email_links (user_id, email, code_hash, expires_at)
        VALUES ($1, $2, $3, now() + interval '15 minutes')
        ON CONFLICT (user_id) DO UPDATE SET email = EXCLUDED.email, code_hash = EXCLUDED.code_hash,
          expires_at = EXCLUDED.expires_at, attempts = 0, created_at = now()`, [u.id, email, hash]);
    });
    const sent = await sendMail(email, 'Svaga ID: привязка почты',
      `Код привязки почты: ${code}\nДействует 15 минут. Никому не сообщайте код. Если вы не запрашивали привязку, проигнорируйте письмо.`);
    if (!sent) {
      await pool.query('DELETE FROM account_email_links WHERE user_id = $1 AND code_hash = $2', [req.userId, hash]);
      throw httpError(503, 'mail_off');
    }
    return { ok: true, validMinutes: 15 };
  });

  app.post('/v1/me/email/link/confirm', opts(10), async (req) => {
    const code = req.body?.code;
    if (!validCode(code)) throw httpError(400, 'invalid_code');
    const result = await transaction(pool, async (db) => {
      const u = await lock(db, req);
      if (hasVerifiedEmail(u)) throw httpError(409, 'email_already_verified');
      const c = (await db.query('SELECT email, code_hash, attempts FROM account_email_links WHERE user_id = $1 AND expires_at > now() FOR UPDATE', [u.id])).rows[0];
      if (!c || c.attempts >= 5 || (req.body?.email != null && normalizeEmail(req.body.email) !== c.email)) return null;
      if (!equalDigest(codeDigest(env.JWT_SECRET, u.id, c.email, code.trim()), c.code_hash)) {
        await db.query('UPDATE account_email_links SET attempts = attempts + 1 WHERE user_id = $1', [u.id]);
        return null; // commit the failed attempt before reporting it
      }
      await checkAvailableEmail(db, u.id, c.email);
      try {
        await db.query('UPDATE users SET email = $2, email_verified_at = now() WHERE id = $1', [u.id, c.email]);
      } catch (e) {
        if (e.code === '23505') throw httpError(409, 'email_taken');
        throw e;
      }
      await db.query('DELETE FROM account_email_links WHERE user_id = $1', [u.id]);
      await db.query('DELETE FROM email_confirms WHERE user_id = $1', [u.id]);
      await db.query('DELETE FROM password_resets WHERE user_id = $1', [u.id]);
      return { ok: true, email: c.email, verified: true, emailVerified: true };
    });
    if (!result) throw httpError(400, 'invalid_code');
    return result;
  });

  app.post('/v1/me/password/set', opts(5), async (req) => {
    const password = req.body?.password;
    checkNewPassword(password);
    await transaction(pool, async (db) => {
      const u = await lock(db, req);
      if (!hasVerifiedEmail(u)) throw httpError(409, 'email_not_verified');
      if (u.password_hash) throw httpError(409, 'password_already_set');
      await db.query('UPDATE users SET password_hash = $2 WHERE id = $1', [u.id, await bcrypt.hash(password, 11)]);
      await db.query('DELETE FROM password_resets WHERE user_id = $1', [u.id]);
      await revokeAccountSessions(db, u.id);
    });
    forgetState(req.userId);
    return { ok: true, reauthenticate: true };
  });

  app.post('/v1/me/password/change', opts(5), async (req) => {
    const { currentPassword, password } = req.body ?? {};
    checkNewPassword(password);
    await transaction(pool, async (db) => {
      const u = await lock(db, req);
      if (!u.password_hash) throw httpError(409, 'password_not_set');
      await passwordProof(u, currentPassword);
      await db.query('UPDATE users SET password_hash = $2 WHERE id = $1', [u.id, await bcrypt.hash(password, 11)]);
      await db.query('DELETE FROM password_resets WHERE user_id = $1', [u.id]);
      await db.query('DELETE FROM account_email_links WHERE user_id = $1', [u.id]);
      await revokeAccountSessions(db, u.id);
    });
    forgetState(req.userId);
    return { ok: true, reauthenticate: true };
  });

  // Explicitly a shared Svaga ID deletion, not an Archive-only reset. The UI must warn about all connected apps.
  app.delete('/v1/me', opts(3), async (req) => {
    if (req.body?.confirm !== 'DELETE') throw httpError(400, 'confirmation_required');
    await transaction(pool, async (db) => {
      const u = await lock(db, req);
      if (u.role === 'creator') throw httpError(403, 'creator_account');
      await passwordProof(u, req.body?.currentPassword);
      await db.query('DELETE FROM oauth_states WHERE user_id = $1', [u.id]);
      await db.query('DELETE FROM users WHERE id = $1', [u.id]);
    });
    forgetState(req.userId);
    await unlink(join(env.AVATAR_DIR, `${req.userId}.jpg`)).catch((error) => {
      if (error.code !== 'ENOENT') req.log?.warn({ err: error, userId: req.userId }, 'deleted account avatar cleanup failed');
    });
    return { ok: true };
  });
}
