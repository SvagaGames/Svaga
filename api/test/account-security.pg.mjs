// Disposable PostgreSQL only. Real SQL, Fastify, bcrypt and JWT; SMTP is captured in memory.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import crypto from 'node:crypto';

const dbUrl = process.env.SVAGA_ACCOUNT_TEST_DB;
test('Svaga ID PostgreSQL: history survives startup; account flows and session revocation', { skip: !dbUrl }, async (t) => {
  const url = new URL(dbUrl);
  assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname), 'integration must use loopback PostgreSQL');
  assert.equal(url.pathname, '/svaga_security_test', 'integration must use a disposable database');
  process.env.DATABASE_URL = dbUrl;
  process.env.JWT_SECRET = crypto.randomBytes(32).toString('hex');
  process.env.LOG_LEVEL = 'silent';
  process.env.CREATOR_EMAIL = '';
  process.env.SMTP_HOST = '';
  process.env.SMTP_FROM = '';
  process.env.AVATAR_DIR = await mkdtemp(join(tmpdir(), 'svaga-account-ci-'));
  const { default: Fastify } = await import('fastify');
  const { default: bcrypt } = await import('bcryptjs');
  const { default: jwt } = await import('jsonwebtoken');
  const core = await import('../src/core.js');
  const { registerAccountSecurity } = await import('../src/account-security.js');
  const { pool, app, env, issueTokens, authenticate, httpError, forgetState, sha256 } = core;
  const mailApp = Fastify();
  const delivered = [];
  mailApp.setErrorHandler((err, req, reply) => reply.code(err.statusCode || 500).send({ error: err.message }));
  registerAccountSecurity({ app: mailApp, pool, env, httpError, authenticate, bcrypt,
    mailConfigured: () => true, sendMail: async (email, subject, body) => {
      delivered.push({ email, code: body.match(/\b\d{6}\b/)[0] });
      return true;
    }, forgetState });
  t.after(async () => {
    await mailApp.close();
    await app.close();
    await pool.end();
    await rm(env.AVATAR_DIR, { recursive: true, force: true });
  });

  const sql = await readFile(new URL('../src/schema.sql', import.meta.url), 'utf8');
  const migration = await readFile(new URL('../src/migrations/account-security.sql', import.meta.url), 'utf8');
  const query = (s, values) => pool.query(s, values);
  assert.equal((await query("SELECT to_regclass('public.users') AS relation")).rows[0].relation, null, 'database must start empty');
  await query(sql);
  const makeUser = async (email, role = 'user') => (await query(
    'INSERT INTO users(email, password_hash, role, email_verified_at) VALUES($1, NULL, $2, NULL) RETURNING id', [email, role])).rows[0].id;
  const owner = await makeUser('owner@id.svaga.invalid');
  const other = await makeUser('other@id.svaga.invalid');
  const creator = await makeUser('creator@example.test', 'creator');
  // Include legacy quarterly keys AND current monthly keys; only explicit deletion may remove them.
  await query("UPDATE users SET badge='bingo', frame='rainbow', profile_bg='bingo' WHERE id=$1", [owner]);
  await query("UPDATE users SET badge='spark', frame='champion', profile_bg='season' WHERE id=$1", [other]);
  for (const id of [owner, other]) {
    await query("INSERT INTO season_progress(user_id, season, xp, level) VALUES($1,'2026Q3',123,4),($1,'2026-12',456,7)", [id]);
    await query("INSERT INTO bingo_progress(user_id, season, lines, cells) VALUES($1,'2026Q3',2,7),($1,'2026-12',3,12)", [id]);
    await query("INSERT INTO achievement_events(user_id, code, tier, sp, created_at) VALUES($1,'seasonpass',1,25,'2026-10-01'),($1,'bingo',1,50,'2026-10-02')", [id]);
    await query("INSERT INTO user_points(user_id,sp,level) VALUES($1,75,3)", [id]);
    await query("INSERT INTO notifications(user_id,kind,created_at,payload) VALUES($1,'season_level','2026-10-01','{}'),($1,'bingo_line','2026-10-02','{}')", [id]);
    await query("INSERT INTO user_games(user_id,igdb_id,status,rating,added_at,completed_at,rated_at) VALUES($1,12345,'completed',8,now(),now(),now())", [id]);
    await query("INSERT INTO life_state(user_id,state) VALUES($1,'{\"level\":5}')", [id]);
  }
  const protectedRows = async id => {
    const snapshots = {};
    for (const [table, order] of [
      ['season_progress','season'], ['bingo_progress','season'], ['achievement_events','id'],
      ['notifications','id'], ['user_points','user_id'], ['user_games','igdb_id'], ['life_state','user_id'],
    ]) snapshots[table] = (await query('SELECT * FROM '+table+' WHERE user_id=$1 ORDER BY '+order,[id])).rows;
    snapshots.cosmetics = (await query('SELECT badge, frame, profile_bg FROM users WHERE id=$1',[id])).rows;
    return snapshots;
  };
  const ownerBefore = await protectedRows(owner);
  const otherBefore = await protectedRows(other);
  await query(sql); // simulate server restart with populated tables
  await query(migration);
  await query(migration); // additive migration is repeatable
  assert.deepEqual(await protectedRows(owner), ownerBefore);
  assert.deepEqual(await protectedRows(other), otherBefore);
  // Load production authentication routes without starting listeners or background jobs.
  await import('../src/auth.js');
  const token = await issueTokens(owner), otherToken = await issueTokens(other), creatorToken = await issueTokens(creator);
  const legacy = jwt.sign({}, env.JWT_SECRET, { subject: owner, expiresIn: 3600 });
  const request = async (method, route, access, body, expected = 200, target = app) => {
    const result = await target.inject({ method, url: route,
      ...(access ? { headers: { authorization: 'Bearer '+access } } : {}),
      ...(body === undefined ? {} : { payload: body }) });
    assert.equal(result.statusCode, expected, method+' '+route+': '+result.body);
    return result.json();
  };
  const security = '/v1/me/account/security', send = '/v1/me/email/link/send-code',
    confirm = '/v1/me/email/link/confirm', set = '/v1/me/password/set', change = '/v1/me/password/change';
  assert.deepEqual(await request('GET',security,legacy), {
    email:null, emailVerified:false, hasPassword:false, mailOn:false, canDelete:true
  });
  await request('POST',set,token.accessToken,{ password:'initial-secret' },409);
  // Competing claims to the same email are serialized by PostgreSQL.
  const email = 'linked@example.test';
  await request('POST',send,token.accessToken,{ email },200,mailApp);
  const ownerCode = delivered.at(-1).code;
  await request('POST',send,otherToken.accessToken,{ email },200,mailApp);
  const otherCode = delivered.at(-1).code;
  const responses = await Promise.all([
    mailApp.inject({ method:'POST',url:confirm,headers:{authorization:'Bearer '+token.accessToken},payload:{email,code:ownerCode} }),
    mailApp.inject({ method:'POST',url:confirm,headers:{authorization:'Bearer '+otherToken.accessToken},payload:{email,code:otherCode} }),
  ]);
  assert.deepEqual(responses.map(r=>r.statusCode).sort(),[200,409]);
  const actor = responses[0].statusCode === 200 ? owner : other;
  const untouched = actor === owner ? other : owner;
  const actorToken = actor === owner ? token : otherToken;
  const actorBefore = actor === owner ? ownerBefore : otherBefore;
  const untouchedBefore = actor === owner ? otherBefore : ownerBefore;
  const linked = await request('GET',security,actorToken.accessToken);
  assert.equal(linked.email,email); assert.equal(linked.emailVerified,true);
  assert.deepEqual(await protectedRows(actor), actorBefore);

  await request('POST',set,actorToken.accessToken,{password:'initial-secret'});
  await request('GET',security,actorToken.accessToken,undefined,401);
  await request('POST','/v1/auth/refresh',null,{refreshToken:actorToken.refreshToken},401);
  let login = await request('POST','/v1/auth/login',null,{email,password:'initial-secret'});
  assert.equal(login.user.id, actor);
  const fresh = await request('POST','/v1/auth/refresh',null,{refreshToken:login.refreshToken});
  await request('POST',change,fresh.accessToken,{currentPassword:'wrong',password:'changed-secret'},400);
  await request('POST',change,fresh.accessToken,{currentPassword:'initial-secret',password:'changed-secret'});
  await request('GET',security,fresh.accessToken,undefined,401);
  await request('POST','/v1/auth/refresh',null,{refreshToken:fresh.refreshToken},401);
  await request('POST','/v1/auth/login',null,{email,password:'initial-secret'},401);
  login = await request('POST','/v1/auth/login',null,{email,password:'changed-secret'});
  // Recovery route uses a known test challenge; external SMTP delivery is intentionally not exercised.
  await query("INSERT INTO password_resets(user_id,code_hash,expires_at) VALUES($1,$2,now()+interval '15 minutes')",[actor,sha256(actor+':123456')]);
  await request('POST','/v1/auth/reset',null,{email,code:'123456',password:'recovered-secret'});
  await request('GET',security,login.accessToken,undefined,401);
  await request('POST','/v1/auth/refresh',null,{refreshToken:login.refreshToken},401);
  login = await request('POST','/v1/auth/login',null,{email,password:'recovered-secret'});
  assert.deepEqual(await protectedRows(actor),actorBefore);

  await request('DELETE','/v1/me',login.accessToken,{confirm:'DELETE',currentPassword:'wrong'},400);
  await request('DELETE','/v1/me',creatorToken.accessToken,{confirm:'DELETE'},403);
  await request('DELETE','/v1/me',login.accessToken,{confirm:'DELETE',currentPassword:'recovered-secret',userId:untouched});
  assert.equal((await query('SELECT 1 FROM users WHERE id=$1',[actor])).rowCount,0);
  for(const rows of Object.values(await protectedRows(actor))) assert.equal(rows.length,0);
  assert.deepEqual(await protectedRows(untouched),untouchedBefore);
  await request('GET',security,login.accessToken,undefined,401);
});
