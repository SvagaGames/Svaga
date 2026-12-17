import test from 'node:test';
import assert from 'node:assert/strict';
import { registerAccountSecurity, realEmail, validNewPassword, codeDigest, equalDigest } from '../src/account-security.js';
import { readFile } from 'node:fs/promises';

const failure = (statusCode, code) => Object.assign(new Error(code), { statusCode, code });
function fixture({ email = 'telegram-42@id.svaga.invalid', verified = true, pass = null, role = 'user' } = {}) {
  const state = { user: { id: 'owner', email, email_verified_at: verified ? 'now' : null, password_hash: pass, role,
    banned_at: null, auth_version: 0 }, otherEmail: 'taken@example.test', challenge: null, refresh: 3, loginGrants: 3 };
  let saved, mailCode, mailOn = true, delivered = true;
  const calls = [], routes = new Map();
  const app = Object.fromEntries(['get', 'post', 'delete'].map(method => [method, (path, opts, handler) => routes.set(method + ' ' + path, { opts, handler })]));
  const row = (...rows) => ({ rows, rowCount: rows.length });
  const db = { release() {}, async query(query, args = []) {
    const q = query.replace(/\s+/g, ' ').trim(); calls.push({ q, args });
    if (q === 'BEGIN') { saved = structuredClone(state); return row(); }
    if (q === 'COMMIT') return row();
    if (q === 'ROLLBACK') { Object.assign(state, saved); return row(); }
    if (q.startsWith('SELECT id, email,')) return state.user ? row(structuredClone(state.user)) : row();
    if (q.startsWith('SELECT email, email_verified_at, password_hash IS NOT NULL')) return state.user ? row({ ...state.user, has_password: !!state.user.password_hash }) : row();
    if (q.startsWith('SELECT pg_advisory')) return row();
    if (q.startsWith('SELECT 1 FROM users')) return args[0] === state.otherEmail ? row({}) : row();
    if (q.startsWith('SELECT 1 FROM account_email_links')) return state.challenge?.recent ? row({}) : row();
    if (q.startsWith('INSERT INTO account_email_links')) { state.challenge = { email: args[1], code_hash: args[2], attempts: 0, recent: true }; return row(); }
    if (q.startsWith('SELECT email, code_hash, attempts FROM account_email_links')) return state.challenge && !state.challenge.expired ? row(structuredClone(state.challenge)) : row();
    if (q.startsWith('UPDATE account_email_links SET attempts')) { state.challenge.attempts++; return row(); }
    if (q.startsWith('UPDATE users SET email =')) { state.user.email = args[1]; state.user.email_verified_at = 'now'; return row(); }
    if (q.startsWith('UPDATE users SET password_hash')) { state.user.password_hash = args[1]; return row(); }
    if (q.startsWith('UPDATE users SET auth_version')) { state.user.auth_version++; return row(); }
    if (q.startsWith('DELETE FROM account_email_links')) { state.challenge = null; return row(); }
    if (q.startsWith('DELETE FROM refresh_tokens')) { state.refresh = 0; return row(); }
    if (q.startsWith('DELETE FROM oauth_codes') || q.startsWith('DELETE FROM device_logins') || q.startsWith('DELETE FROM oauth_states')) { state.loginGrants = 0; return row(); }
    if (q.startsWith('DELETE FROM email_confirms') || q.startsWith('DELETE FROM password_resets')) return row();
    if (q.startsWith('DELETE FROM users')) { state.user = null; return row(); }
    throw Error('Unexpected SQL: ' + q);
  }};
  const pool = { connect: async () => db, query: db.query };
  const authenticate = () => {};
  registerAccountSecurity({
    app, pool, env: { JWT_SECRET: 'test-only-key', AVATAR_DIR: '/nonexistent-svaga-test' }, httpError: failure,
    authenticate, bcrypt: { compare: async (p, hash) => 'hash:' + p === hash, hash: async p => 'hash:' + p },
    mailConfigured: () => mailOn, sendMail: async (to, subject, message) => { mailCode = message.match(/\d{6}/)?.[0]; return delivered; },
    forgetState() {},
  });
  const run = (method, path, body = {}, version = state.user?.auth_version ?? 0) => {
    const route = routes.get(method + ' ' + path);
    assert.equal(route.opts.preHandler, authenticate);
    return route.handler({ userId: 'owner', authVersion: version, body });
  };
  return { state, calls, run, code: () => mailCode, mail: v => { mailOn = v; }, deliver: v => { delivered = v; } };
}
const send = '/v1/me/email/link/send-code', confirm = '/v1/me/email/link/confirm';
const set = '/v1/me/password/set', change = '/v1/me/password/change';
test('synthetic emails are never treated as verified real mail; bcrypt input is bounded by bytes', () => {
  assert.equal(realEmail('max-123@id.svaga.invalid'), false);
  assert.equal(realEmail('real@example.test'), true);
  assert.equal(validNewPassword('пароль'.repeat(12)), false);
  assert.equal(validNewPassword('a'.repeat(72)), true);
  assert.equal(validNewPassword('a'.repeat(73)), false);
  assert.equal(equalDigest(codeDigest('x', 'a', 'm', '123456'), codeDigest('x', 'b', 'm', '123456')), false);
});
test('status hides placeholder emails and reports password/deletion capabilities', async () => {
  const f = fixture();
  assert.deepEqual(await f.run('get','/v1/me/account/security'), { email:null,emailVerified:false,hasPassword:false,mailOn:true,canDelete:true });
});
test('link code binds email to existing ID, is case-normalized and one-time', async () => {
  const f = fixture();
  await f.run('post', send, { email: '  Garik@EXAMPLE.TEST ' });
  assert.equal(f.state.user.email, 'telegram-42@id.svaga.invalid');
  assert.notEqual(f.state.challenge.code_hash, f.code());
  const result = await f.run('post', confirm, { email:'garik@example.test', code:f.code() });
  assert.equal(result.email, 'garik@example.test');
  assert.equal(f.state.user.id, 'owner');
  assert.equal(f.state.challenge, null);
  assert.equal(f.state.refresh, 3);
  await assert.rejects(f.run('post', confirm, { code:f.code() }), { code:'email_already_verified' });
  await assert.rejects(f.run('post', send, { email:'different@example.test' }), { code:'email_already_verified' });
});
test('link refuses collisions, including a claim appearing after sending the code', async () => {
  const f = fixture();
  await assert.rejects(f.run('post', send, { email:'taken@example.test' }), { code:'email_taken' });
  await f.run('post', send, { email:'new@example.test' });
  f.state.otherEmail = 'new@example.test';
  await assert.rejects(f.run('post', confirm, { code:f.code() }), { code:'email_taken' });
  assert.equal(f.state.user.email, 'telegram-42@id.svaga.invalid');
});
test('wrong/expired codes cannot link an account; attempts persist after rejection', async () => {
  const f = fixture();
  await f.run('post', send, { email:'new@example.test' });
  await assert.rejects(f.run('post', send, { email:'new@example.test' }), { code:'too_soon' });
  const wrong = f.code() === '000001' ? '000002' : '000001';
  for (let n=0; n<5; n++) await assert.rejects(f.run('post', confirm, { code:wrong }), { code:'invalid_code' });
  assert.equal(f.state.challenge.attempts, 5);
  await assert.rejects(f.run('post', confirm, { code:f.code() }), { code:'invalid_code' });
  f.state.challenge.expired = true;
  await assert.rejects(f.run('post', confirm, { code:f.code() }), { code:'invalid_code' });
});
test('mail-off and failed delivery never claim a successful email link', async () => {
  const f = fixture(); f.mail(false);
  await assert.rejects(f.run('post', send, { email:'x@example.test' }), { code:'mail_off' });
  f.mail(true); f.deliver(false);
  await assert.rejects(f.run('post', send, { email:'x@example.test' }), { code:'mail_off' });
  assert.equal(f.state.challenge, null);
});
test('unverified password account requires its current password before sending link code', async () => {
  const f = fixture({ email:'old@example.test', verified:false, pass:'hash:old-secret' });
  await assert.rejects(f.run('post', send, { email:'new@example.test' }), { code:'invalid_credentials' });
  await f.run('post', send, { email:'new@example.test', currentPassword:'old-secret' });
  assert.ok(f.code());
});
test('first password requires verified real email, preserves user ID and revokes sessions', async () => {
  const f = fixture();
  await assert.rejects(f.run('post', set, { password:'new-secret' }), { code:'email_not_verified' });
  await f.run('post', send, { email:'new@example.test' });
  await f.run('post', confirm, { code:f.code() });
  assert.deepEqual(await f.run('post', set, { password:'new-secret' }), { ok:true, reauthenticate:true });
  assert.equal(f.state.user.password_hash, 'hash:new-secret');
  assert.equal(f.state.user.auth_version, 1);
  assert.equal(f.state.refresh, 0);
  assert.equal(f.state.loginGrants, 0);
  assert.equal(f.state.user.id, 'owner');
  await assert.rejects(f.run('post', set, { password:'another-secret' }), { code:'password_already_set' });
});
test('change requires current password; stale sessions cannot perform another security operation', async () => {
  const f = fixture({ email:'old@example.test', pass:'hash:old-secret' });
  await assert.rejects(f.run('post', change, { currentPassword:'wrong', password:'new-secret' }), { code:'invalid_credentials' });
  assert.equal(f.state.refresh, 3);
  await f.run('post', change, { currentPassword:'old-secret', password:'new-secret' });
  assert.equal(f.state.user.auth_version, 1);
  assert.equal(f.state.refresh, 0);
  await assert.rejects(f.run('post', change, { currentPassword:'new-secret',password:'other-secret' }, 0), { code:'unauthorized' });
});
test('delete requires explicit confirmation and current password when present; owner only', async () => {
  const f = fixture({ email:'real@example.test', pass:'hash:old-secret' });
  await assert.rejects(f.run('delete','/v1/me',{}), { code:'confirmation_required' });
  await assert.rejects(f.run('delete','/v1/me',{ confirm:'DELETE' }), { code:'invalid_credentials' });
  await f.run('delete','/v1/me',{ confirm:'DELETE', currentPassword:'old-secret', userId:'someone-else' });
  assert.equal(f.state.user,null);
  assert.equal(f.calls.find(x=>x.q==='DELETE FROM users WHERE id = $1').args[0],'owner');
});
test('passwordless account can delete with explicit confirmation; creator protected', async () => {
  const f = fixture();
  assert.deepEqual(await f.run('delete','/v1/me',{ confirm:'DELETE' }),{ ok:true });
  const creator = fixture({ role:'creator' });
  await assert.rejects(creator.run('delete','/v1/me',{ confirm:'DELETE' }),{ code:'creator_account' });
  assert.ok(creator.state.user);
});
test('migration is additive and separate from historical schema; auth verifies token version', async () => {
  const migration = await readFile(new URL('../src/migrations/account-security.sql', import.meta.url),'utf8');
  assert.match(migration,/ADD COLUMN IF NOT EXISTS auth_version/);
  assert.match(migration,/CREATE TABLE IF NOT EXISTS account_email_links/);
  assert.doesNotMatch(migration,/\b(?:DELETE FROM|TRUNCATE|DROP TABLE|UPDATE users)\b/i);
  const core = await readFile(new URL('../src/core.js',import.meta.url),'utf8');
  assert.match(core,/st.authVersion !== ver/);
  assert.match(core,/userState\(sub, true\)/);
  const auth = await readFile(new URL('../src/auth.js',import.meta.url),'utf8');
  assert.match(auth,/expectedVersion: user.auth_version/);
  assert.match(auth,/revokeAccountSessions\(db, id\)/);
});

test('startup schema never clears historical seasons, bingo, rewards or cosmetics', async () => {
  const schema = await readFile(new URL('../src/schema.sql', import.meta.url), 'utf8');
  assert.doesNotMatch(schema, /\b(?:DELETE\s+FROM|TRUNCATE\s+(?:TABLE\s+)?)\s*(?:season_progress|bingo_progress|achievement_events|notifications)\b/i);
  assert.doesNotMatch(schema, /\bUPDATE\s+users\s+SET\s+(?:badge|frame|profile_bg)\s*=/i);
});

test('only the account security module owns DELETE /v1/me and version metadata agrees', async () => {
  const extras = await readFile(new URL('../src/extras.js', import.meta.url),'utf8');
  const auth = await readFile(new URL('../src/account-security.js', import.meta.url),'utf8');
  const pkg = JSON.parse(await readFile(new URL('../package.json',import.meta.url),'utf8'));
  const lock = JSON.parse(await readFile(new URL('../package-lock.json',import.meta.url),'utf8'));
  assert.doesNotMatch(extras,/app\.delete\(\s*['"]\/v1\/me['"]/);
  assert.equal([...auth.matchAll(/app\.delete\(\s*['"]\/v1\/me['"]/g)].length,1);
  assert.equal(pkg.version,lock.version);
  assert.equal(pkg.version,lock.packages[''].version);
});
