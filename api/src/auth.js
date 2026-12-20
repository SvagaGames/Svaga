// Registration, login, token refresh, password reset, "me", admin tools for the Creator account.
import bcrypt from 'bcryptjs';
import crypto from 'node:crypto';
import { unlink } from 'node:fs/promises';
import { join } from 'node:path';
import {
  app, pool, env, httpError, sha256, EMAIL_RE, UUID_RE, authenticate, requireCreator, authLimit, issueTokens, nextRefreshToken, sessionTokens,
  userState, forgetState, avatarVersion, notify, sendMail, mailConfigured, NAME_SQL,
} from './core.js';
import { grantSecret, pointsOf } from './achievements.js';
import { registerAccountSecurity, transaction, revokeAccountSessions, realEmail, validNewPassword } from './account-security.js';

registerAccountSecurity({ app, pool, env, httpError, authenticate, bcrypt, mailConfigured, sendMail, forgetState });

const DUMMY_HASH = bcrypt.hashSync('svaga-dummy-password', 10);
const refreshLimit = { config: { rateLimit: { max: 40, timeWindow: '1 minute' } } };
const forgotLimit = { config: { rateLimit: { max: 5, timeWindow: '1 minute' } } };

const userJson = (u) => ({ id: u.id, email: u.email, displayName: u.display_name, role: u.role, ...(u.email_verified_at !== undefined ? { emailVerified: !!u.email_verified_at } : {}) });

app.post('/v1/auth/register', authLimit, async (req, reply) => {
  const { email, password, displayName } = req.body ?? {};
  const mail = typeof email === 'string' ? email.trim().toLowerCase() : '';
  if (!realEmail(mail)) throw httpError(400, 'invalid_email');
  if (!validNewPassword(password)) {
    throw httpError(400, 'invalid_password');
  }
  const name = typeof displayName === 'string' ? displayName.trim().slice(0, 40) || null : null;
  const hash = await bcrypt.hash(password, 11);
  let user;
  try {
    // with mail working, the Creator's role comes only after the address is confirmed
    const verifyLater = mailConfigured();
    const r = await pool.query(
      `INSERT INTO users (email, password_hash, display_name, role, ach_initialized, email_verified_at)
       VALUES ($1, $2, $3, CASE WHEN $1 = $4 AND NOT $5 THEN 'creator' ELSE 'user' END, true, CASE WHEN $5 THEN NULL ELSE now() END)
       RETURNING id, email, display_name, role, email_verified_at`,
      [mail, hash, name, env.CREATOR_EMAIL || null, verifyLater],
    );
    user = r.rows[0];
  } catch (e) {
    if (e.code === '23505') throw httpError(409, 'email_taken');
    throw e;
  }
  if (!user.email_verified_at) await sendConfirm(user.id, mail).catch((e) => app.log.warn(e, 'confirm mail failed'));
  reply.status(201);
  return { user: userJson(user), ...(await issueTokens(user.id)) };
});

// ---------- e-mail confirmation: a 6-digit code in a letter ----------
async function sendConfirm(userId, mail) {
  const code = String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
  await pool.query(
    `INSERT INTO email_confirms (user_id, code_hash, email, expires_at) VALUES ($1, $2, $3, now() + interval '24 hours')
     ON CONFLICT (user_id) DO UPDATE SET code_hash = EXCLUDED.code_hash, email = EXCLUDED.email, attempts = 0,
       expires_at = EXCLUDED.expires_at, created_at = now()`,
    [userId, codeHash(userId, `confirm:${code}`), mail]);
  await sendMail(mail, 'Svaga ID: подтвердите почту',
    `Код подтверждения почты: ${code}\n\nВведите его в Svaga Archive или Svaga Life (Настройки → Svaga ID). Код действует 24 часа.\n`
    + 'Если вы не создавали аккаунт Svaga, просто проигнорируйте письмо.');
}

app.post('/v1/me/email/send-code', { preHandler: authenticate, config: { rateLimit: { max: 3, timeWindow: '1 minute' } } }, async (req) => {
  const u = (await pool.query('SELECT email, email_verified_at FROM users WHERE id = $1', [req.userId])).rows[0];
  if (!u) throw httpError(401, 'unauthorized');
  if (u.email_verified_at) return { ok: true, verified: true };
  if (!mailConfigured()) throw httpError(503, 'mail_off');
  if (u.email.endsWith('@id.svaga.invalid')) throw httpError(400, 'invalid_email');
  const recent = await pool.query("SELECT 1 FROM email_confirms WHERE user_id = $1 AND created_at > now() - interval '60 seconds'", [req.userId]);
  if (recent.rowCount) throw httpError(429, 'too_soon');
  await sendConfirm(req.userId, u.email);
  return { ok: true, verified: false };
});

app.post('/v1/me/email/confirm', { preHandler: authenticate, config: { rateLimit: { max: 10, timeWindow: '1 minute' } } }, async (req) => {
  const code = typeof req.body?.code === 'string' ? req.body.code.trim() : '';
  if (!/^\d{6}$/.test(code)) throw httpError(400, 'invalid_code');
  const c = (await pool.query('SELECT code_hash, email, attempts FROM email_confirms WHERE user_id = $1 AND expires_at > now()', [req.userId])).rows[0];
  const u = (await pool.query('SELECT email FROM users WHERE id = $1', [req.userId])).rows[0];
  if (!c || !u || c.attempts >= 5 || c.email !== u.email) throw httpError(400, 'invalid_code');
  const given = Buffer.from(codeHash(req.userId, `confirm:${code}`));
  const want = Buffer.from(c.code_hash);
  if (given.length !== want.length || !crypto.timingSafeEqual(given, want)) {
    await pool.query('UPDATE email_confirms SET attempts = attempts + 1 WHERE user_id = $1', [req.userId]);
    throw httpError(400, 'invalid_code');
  }
  await pool.query(
    `UPDATE users SET email_verified_at = now(),
       role = CASE WHEN email = $2 AND role = 'user' THEN 'creator' ELSE role END WHERE id = $1`,
    [req.userId, env.CREATOR_EMAIL || null]);
  await pool.query('DELETE FROM email_confirms WHERE user_id = $1', [req.userId]);
  return { ok: true, verified: true };
});

app.post('/v1/auth/login', authLimit, async (req) => {
  const { email, password } = req.body ?? {};
  const mail = typeof email === 'string' ? email.trim().toLowerCase() : '';
  const r = await pool.query(
    'SELECT id, email, display_name, role, password_hash, banned_at, ban_reason, auth_version FROM users WHERE email = $1', [mail]);
  const user = r.rows[0];
  const ok = await bcrypt.compare(typeof password === 'string' ? password : '', user?.password_hash ? user.password_hash : DUMMY_HASH);
  if (!user || !user.password_hash || !ok) throw httpError(401, 'invalid_credentials');
  if (user.banned_at) throw httpError(403, 'banned', { reason: user.ban_reason ?? null });
  return { user: userJson(user), ...(await issueTokens(user.id, { expectedVersion: user.auth_version })) };
});

// Retry a parent within the existing 90-second window without forking a family.
app.post('/v1/auth/refresh', refreshLimit, async req => {
  const {refreshToken}=req.body??{};
  if(typeof refreshToken!=='string'||!refreshToken.length||refreshToken.length>200) throw httpError(400,'invalid_token');
  const hash=sha256(refreshToken);
  const candidate=(await pool.query('SELECT user_id FROM refresh_tokens WHERE token_hash=$1 AND expires_at>now()',[hash])).rows[0];
  if(!candidate) throw httpError(401,'invalid_token');
  return transaction(pool,async db=>{
    const user=(await db.query('SELECT auth_version,banned_at FROM users WHERE id=$1 FOR UPDATE',[candidate.user_id])).rows[0];
    if(!user) throw httpError(401,'invalid_token');
    if(user.banned_at) throw httpError(403,'banned');
    const row=(await db.query(`SELECT id,family_id,family_started_at,created_at,used_at,
      (used_at IS NULL OR used_at>=now()-interval '90 seconds') AS retryable
      FROM refresh_tokens WHERE user_id=$1 AND token_hash=$2 AND expires_at>now() FOR UPDATE`,[candidate.user_id,hash])).rows[0];
    if(!row||!row.retryable) throw httpError(401,'invalid_token');
    const family=row.family_id||row.id, successor=nextRefreshToken(refreshToken), childHash=sha256(successor);
    if(row.used_at&&row.family_id){
      const child=(await db.query('SELECT id FROM refresh_tokens WHERE user_id=$1 AND family_id=$2 AND token_hash=$3 AND expires_at>now()',
        [candidate.user_id,family,childHash])).rows[0];
      if(!child) throw httpError(401,'invalid_token');
    }else{
      const started=row.family_started_at||row.created_at;
      await db.query('UPDATE refresh_tokens SET used_at=COALESCE(used_at,now()),family_id=$2,family_started_at=$3 WHERE id=$1',[row.id,family,started]);
      await db.query(`INSERT INTO refresh_tokens(user_id,token_hash,expires_at,family_id,family_started_at)
        VALUES($1,$2,now()+interval '180 days',$3,$4)`,[candidate.user_id,childHash,family,started]);
    }
    return sessionTokens(candidate.user_id,user.auth_version,family,successor);
  });
});

app.post('/v1/auth/logout',async req=>{
  const {refreshToken}=req.body??{};
  if(typeof refreshToken!=='string'||!refreshToken.length||refreshToken.length>200) return {ok:true};
  const hash=sha256(refreshToken);
  const candidate=(await pool.query('SELECT user_id FROM refresh_tokens WHERE token_hash=$1',[hash])).rows[0];
  if(!candidate) return {ok:true};
  return transaction(pool,async db=>{
    const user=(await db.query('SELECT id FROM users WHERE id=$1 FOR UPDATE',[candidate.user_id])).rows[0];
    if(user){
      const row=(await db.query('SELECT id,family_id FROM refresh_tokens WHERE user_id=$1 AND token_hash=$2 FOR UPDATE',[candidate.user_id,hash])).rows[0];
      if(row) await db.query('DELETE FROM refresh_tokens WHERE user_id=$1 AND (family_id=$2 OR (family_id IS NULL AND id=$2))',[candidate.user_id,row.family_id||row.id]);
    }
    return {ok:true};
  });
});

const SESSION_UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
app.get('/v1/me/sessions',{preHandler:authenticate},async req=>{
  const {rows}=await pool.query(`SELECT COALESCE(family_id,id) AS id,
    MIN(COALESCE(family_started_at,created_at)) AS started_at,MAX(created_at) AS refreshed_at,
    MAX(expires_at) AS expires_at,BOOL_AND(family_id IS NULL) AS legacy
    FROM refresh_tokens WHERE user_id=$1 AND used_at IS NULL AND expires_at>now()
    GROUP BY COALESCE(family_id,id) ORDER BY MAX(created_at) DESC`,[req.userId]);
  return {items:rows.map(row=>({id:row.id,startedAt:row.started_at,refreshedAt:row.refreshed_at,
    expiresAt:row.expires_at,legacy:row.legacy,current:row.id===req.sessionId}))};
});
app.delete('/v1/me/sessions/:id',{preHandler:authenticate},async req=>{
  if(!SESSION_UUID.test(req.params.id)) throw httpError(404,'not_found');
  return transaction(pool,async db=>{
    const user=(await db.query('SELECT auth_version,banned_at FROM users WHERE id=$1 FOR UPDATE',[req.userId])).rows[0];
    if(!user||user.auth_version!==req.authVersion) throw httpError(401,'unauthorized');
    if(user.banned_at) throw httpError(403,'banned');
    const removed=await db.query('DELETE FROM refresh_tokens WHERE user_id=$1 AND (family_id=$2 OR (family_id IS NULL AND id=$2))',[req.userId,req.params.id]);
    if(!removed.rowCount) throw httpError(404,'not_found');
    return {ok:true};
  });
});

// ---------- forgot password: a 6-digit code, delivered by e-mail (or handed over by the Creator) ----------
const codeHash = (userId, code) => sha256(`${userId}:${code}`);

async function createResetCode(userId) {
  const code = String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
  await pool.query(
    `INSERT INTO password_resets (user_id, code_hash, expires_at, attempts)
     VALUES ($1, $2, now() + interval '15 minutes', 0)
     ON CONFLICT (user_id) DO UPDATE SET code_hash = EXCLUDED.code_hash, expires_at = EXCLUDED.expires_at,
       attempts = 0, created_at = now()`,
    [userId, codeHash(userId, code)]);
  return code;
}

app.post('/v1/auth/forgot', forgotLimit, async (req) => {
  const mail = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
  if (!realEmail(mail)) throw httpError(400, 'invalid_email');
  const r = await pool.query('SELECT id, banned_at FROM users WHERE email = $1', [mail]);
  if (r.rowCount && !r.rows[0].banned_at) {
    const recent = await pool.query(
      "SELECT 1 FROM password_resets WHERE user_id = $1 AND created_at > now() - interval '60 seconds'", [r.rows[0].id]);
    if (!recent.rowCount) {
      const code = await createResetCode(r.rows[0].id);
      await sendMail(mail, 'Svaga Archive: код для смены пароля',
        `Код для смены пароля: ${code}\nОн действует 15 минут. Если это были не вы, просто проигнорируйте письмо.`);
    }
  }
  // the same answer whether or not the address exists
  return { ok: true, mail: mailConfigured() };
});

app.post('/v1/auth/reset', authLimit, async (req) => {
  const { email, code, password } = req.body ?? {};
  const mail = typeof email === 'string' ? email.trim().toLowerCase() : '';
  if (!validNewPassword(password)) throw httpError(400, 'invalid_password');
  if (!realEmail(mail) || typeof code !== 'string' || !/^\d{6}$/.test(code.trim())) throw httpError(400, 'invalid_code');
  const result = await transaction(pool, async (db) => {
    const u = (await db.query('SELECT id, banned_at FROM users WHERE email = $1 FOR UPDATE', [mail])).rows[0];
    if (!u || u.banned_at) return null;
    const id = u.id;
    const pr = (await db.query('SELECT code_hash, attempts FROM password_resets WHERE user_id = $1 AND expires_at > now() FOR UPDATE', [id])).rows[0];
    if (!pr || pr.attempts >= 5) return null;
    const given = Buffer.from(codeHash(id, code.trim()));
    const want = Buffer.from(pr.code_hash);
    if (given.length !== want.length || !crypto.timingSafeEqual(given, want)) {
      await db.query('UPDATE password_resets SET attempts = attempts + 1 WHERE user_id = $1', [id]);
      return null;
    }
    await db.query('UPDATE users SET password_hash = $2, email_verified_at = coalesce(email_verified_at, now()) WHERE id = $1', [id, await bcrypt.hash(password, 11)]);
    await db.query('DELETE FROM password_resets WHERE user_id = $1', [id]);
    await db.query('DELETE FROM email_confirms WHERE user_id = $1', [id]);
    await db.query('DELETE FROM account_email_links WHERE user_id = $1', [id]);
    await revokeAccountSessions(db, id);
    return id;
  });
  if (!result) throw httpError(400, 'invalid_code');
  forgetState(result);
  return { ok: true };
});

// ---------- me ----------
app.get('/v1/me', { preHandler: authenticate }, async (req) => {
  const r = await pool.query(
    `SELECT u.id, u.email, u.display_name, u.created_at, u.avatar_at, u.role, u.library_public,
            u.featured_achievements, u.notify_comeback, u.email_verified_at FROM users u WHERE u.id = $1`, [req.userId]);
  if (!r.rowCount) throw httpError(401, 'unauthorized');
  const u = r.rows[0];
  const pts = await pointsOf(req.userId);
  return {
    id: u.id, email: u.email, displayName: u.display_name, createdAt: u.created_at,
    avatarVersion: avatarVersion(u.avatar_at), role: u.role, libraryPublic: u.library_public,
    featured: u.featured_achievements, sp: pts.sp, level: pts.level, notifyComeback: u.notify_comeback,
    emailVerified: !!u.email_verified_at || u.email.endsWith('@id.svaga.invalid'), mailOn: mailConfigured(),
  };
});

app.patch('/v1/me', { preHandler: authenticate }, async (req) => {
  const body = req.body ?? {};
  const out = {};
  if ('displayName' in body) {
    if (typeof body.displayName !== 'string') throw httpError(400, 'invalid_name');
    const name = body.displayName.trim().slice(0, 40);
    await pool.query('UPDATE users SET display_name = $2 WHERE id = $1', [req.userId, name || null]);
    out.displayName = name || null;
  }
  if ('libraryPublic' in body) {
    if (typeof body.libraryPublic !== 'boolean') throw httpError(400, 'invalid_value');
    await pool.query('UPDATE users SET library_public = $2 WHERE id = $1', [req.userId, body.libraryPublic]);
    out.libraryPublic = body.libraryPublic;
  }
  if ('notifyComeback' in body) {
    if (typeof body.notifyComeback !== 'boolean') throw httpError(400, 'invalid_value');
    await pool.query('UPDATE users SET notify_comeback = $2 WHERE id = $1', [req.userId, body.notifyComeback]);
    out.notifyComeback = body.notifyComeback;
  }
  if (!Object.keys(out).length) throw httpError(400, 'invalid_name');
  return out;
});

// ---------- Creator tools ----------
const targetId = (req) => {
  if (!UUID_RE.test(req.params.id)) throw httpError(404, 'not_found');
  return req.params.id;
};

async function loadTarget(req) {
  const id = targetId(req);
  if (id === req.userId) throw httpError(400, 'cannot_target_self');
  const r = await pool.query('SELECT id, role, email FROM users WHERE id = $1', [id]);
  if (!r.rowCount) throw httpError(404, 'not_found');
  if (r.rows[0].role === 'creator') throw httpError(403, 'forbidden');
  return r.rows[0];
}

app.get('/v1/admin/users', { preHandler: requireCreator }, async (req) => {
  const q = String(req.query?.q ?? '').trim().slice(0, 60).replace(/[\\%_]/g, (c) => `\\${c}`);
  const r = await pool.query(
    `SELECT u.id, u.email, u.role, u.created_at, u.banned_at, u.ban_reason, ${NAME_SQL} AS name, u.avatar_at
       FROM users u
      WHERE ($1 = '' OR lower(u.email) LIKE '%' || lower($1) || '%' OR lower(${NAME_SQL}) LIKE '%' || lower($1) || '%')
      ORDER BY (u.banned_at IS NULL), u.created_at DESC LIMIT 60`, [q]);
  return {
    items: r.rows.map((u) => ({
      id: u.id, email: u.email, name: u.name, role: u.role, createdAt: u.created_at,
      banned: Boolean(u.banned_at), banReason: u.ban_reason, avatarVersion: avatarVersion(u.avatar_at),
    })),
  };
});

app.post('/v1/admin/users/:id/ban', { preHandler: requireCreator }, async (req) => {
  const t = await loadTarget(req);
  const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim().slice(0, 300) : '';
  await pool.query('UPDATE users SET banned_at = now(), ban_reason = $2 WHERE id = $1', [t.id, reason || null]);
  await pool.query('DELETE FROM refresh_tokens WHERE user_id = $1', [t.id]);
  forgetState(t.id);
  return { ok: true };
});

app.post('/v1/admin/users/:id/unban', { preHandler: requireCreator }, async (req) => {
  const t = await loadTarget(req);
  await pool.query('UPDATE users SET banned_at = NULL, ban_reason = NULL WHERE id = $1', [t.id]);
  forgetState(t.id);
  return { ok: true };
});

app.delete('/v1/admin/users/:id', { preHandler: requireCreator }, async (req) => {
  const t = await loadTarget(req);
  await pool.query('DELETE FROM users WHERE id = $1', [t.id]);
  await unlink(join(env.AVATAR_DIR, `${t.id}.jpg`)).catch(() => {});
  forgetState(t.id);
  return { ok: true };
});

app.post('/v1/admin/users/:id/reset-code', { preHandler: requireCreator }, async (req) => {
  const t = await loadTarget(req);
  return { code: await createResetCode(t.id), email: t.email, validMinutes: 15 };
});

app.post('/v1/admin/users/:id/grant', { preHandler: requireCreator }, async (req) => {
  const t = await loadTarget(req);
  const code = String(req.body?.code ?? '');
  const ok = await grantSecret(t.id, code);
  if (!ok) throw httpError(400, 'invalid_code');
  return { ok: true };
});

// the creator appoints moderators (they delete games and handle reports)
app.put('/v1/admin/users/:id/role', { preHandler: requireCreator }, async (req) => {
  const t = await loadTarget(req);
  const role = req.body?.role === 'moderator' ? 'moderator' : 'user';
  await pool.query('UPDATE users SET role = $2 WHERE id = $1', [t.id, role]);
  forgetState(t.id);
  return { ok: true, role };
});

app.delete('/v1/admin/comments/:id', { preHandler: requireCreator }, async (req) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) throw httpError(400, 'invalid_comment');
  await pool.query('DELETE FROM game_comments WHERE id = $1', [id]);
  return { ok: true };
});
