// Starts the complete production entry point with a fresh, isolated PostgreSQL database.
// The server process receives only test configuration, never real provider credentials.
import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { readFile, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';

const dbUrl = process.env.SVAGA_ACCOUNT_TEST_DB;
const apiDir = fileURLToPath(new URL('../', import.meta.url));

test('full API startup, library synchronization, avatar cleanup and version', { skip: !dbUrl, timeout: 90000 }, async t => {
  const url = new URL(dbUrl);
  assert.equal(url.protocol, 'postgresql:');
  assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname));
  assert.equal(url.pathname, '/svaga_security_test');
  assert.equal(url.search, '', 'no alternative connection options');
  const { default: pg } = await import('pg');
  const check = new pg.Pool({ connectionString: dbUrl, connectionTimeoutMillis: 5000 });
  try {
    const { rows } = await check.query("SELECT to_regclass('public.users') AS relation");
    assert.equal(rows[0].relation, null, 'startup test requires a blank disposable database');
  } finally { await check.end(); }

  const dir = await mkdtemp(join(tmpdir(), 'svaga-full-api-ci-'));
  const pkg = JSON.parse(await readFile(join(apiDir, 'package.json'), 'utf8'));
  const lock = JSON.parse(await readFile(join(apiDir, 'package-lock.json'), 'utf8'));
  assert.equal(lock.version, pkg.version);
  assert.equal(lock.packages[''].version, pkg.version);
  const child = spawn(process.execPath, ['--input-type=module', '-e', [
    "await import('./src/server.js');",
    "const { app } = await import('./src/core.js');",
    "process.send({ port: app.server.address().port,",
    "  hasDelete: app.hasRoute({ method: 'DELETE', url: '/v1/me' }),",
    "  hasSecurity: app.hasRoute({ method: 'GET', url: '/v1/me/account/security' }),",
    "  hasCollection: app.hasRoute({ method: 'GET', url: '/v1/me/collection' }),",
    "  hasAvatar: app.hasRoute({ method: 'DELETE', url: '/v1/me/avatar' }) });",
  ].join('\n')], {
    cwd: apiDir,
    env: { PATH: process.env.PATH || '', HOME: dir, TZ: 'UTC', NODE_ENV: 'test',
      DATABASE_URL: dbUrl, JWT_SECRET: randomBytes(32).toString('hex'),
      AVATAR_DIR: dir, HOST: '127.0.0.1', PORT: '0', LOG_LEVEL: 'silent' },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  let output = '';
  for (const stream of [child.stdout, child.stderr])
    stream.on('data', chunk => { output = (output + chunk.toString()).slice(-16000); });
  const exited = new Promise(resolve => {
    child.once('exit', (code, signal) => resolve({ code, signal }));
    child.once('error', error => resolve({ error: error.message }));
  });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM');
      const kill = setTimeout(() => child.kill('SIGKILL'), 12000);
      try { await exited; } finally { clearTimeout(kill); }
    }
    await rm(dir, { recursive: true, force: true });
  });
  let ready;
  try {
    ready = await Promise.race([
      once(child, 'message', { signal: AbortSignal.timeout(55000) }).then(([msg]) => msg),
      exited.then(result => { throw Error('server exited before readiness: ' + JSON.stringify(result)); }),
    ]);
  } catch (error) { throw Error(error.message + '\n' + output, { cause: error }); }
  assert.ok(ready.port > 0);
  assert.equal(ready.hasDelete, true);
  assert.equal(ready.hasSecurity, true);
  assert.equal(ready.hasCollection, true);
  assert.equal(ready.hasAvatar, true);
  const base = 'http://127.0.0.1:' + ready.port;
  async function request(method, path, status, token, body, type = 'application/json') {
    const headers = {};
    if (token) headers.authorization = 'Bearer ' + token;
    if (body !== undefined) headers['content-type'] = type;
    const res = await fetch(base + path, {
      method, headers, signal: AbortSignal.timeout(10000),
      ...(body === undefined ? {} : { body: type === 'application/json' ? JSON.stringify(body) : body }),
    });
    const bytes = Buffer.from(await res.arrayBuffer());
    assert.equal(res.status, status, method+' '+path+': '+bytes.toString().slice(0,400));
    if (res.headers.get('content-type')?.includes('application/json')) return JSON.parse(bytes.toString());
    return bytes;
  }
  const health = await request('GET','/health',200);
  assert.equal(health.ok,true);
  assert.equal(health.version,pkg.version);
  assert.equal((await request('GET','/v1/me/account/security',401)).error,'unauthorized');
  const password = 'fixture-password-123';
  const makeUser = email => request('POST','/v1/auth/register',201,undefined,{email,password});
  const first = await makeUser('startup-one@example.test');
  const second = await makeUser('startup-two@example.test');
  const firstId = first.user.id, secondId = second.user.id;
  const firstFile = join(dir, firstId+'.jpg'), secondFile = join(dir, secondId+'.jpg');
  // The upload handler validates JPEG magic bytes and length; fixture contents contain no personal image.
  const image = Buffer.alloc(256, 0x41); image[0]=0xff; image[1]=0xd8; image[2]=0xff;
  const image2 = Buffer.from(image); image2[10]=0x42;
  await request('PUT','/v1/me/avatar',200,first.accessToken,image,'image/jpeg');
  await request('PUT','/v1/me/avatar',200,second.accessToken,image2,'image/jpeg');
  assert.deepEqual(await readFile(firstFile),image);
  assert.deepEqual(await request('GET','/v1/users/'+firstId+'/avatar',200),image);
  await request('GET','/v1/me/collection',200,first.accessToken);
  const status = await request('GET','/v1/me/account/security',200,first.accessToken);
  assert.equal(status.hasPassword,true);
  // Parallel writes from separate devices must merge disjoint fields, including the first insert.
  const parallelGame = 8675309;
  await Promise.all([
    request('PUT','/v1/library/'+parallelGame,200,first.accessToken,{status:'playing'}),
    request('PUT','/v1/library/'+parallelGame,200,first.accessToken,{rating:8}),
    request('PUT','/v1/library/'+parallelGame,200,first.accessToken,{note:'offline note'}),
    request('PUT','/v1/library/'+parallelGame,200,first.accessToken,{favorite:true}),
  ]);
  let library = (await request('GET','/v1/library',200,first.accessToken)).items;
  const merged = library.find(item => item.gameId === parallelGame);
  assert.equal(merged.status,'playing');
  assert.equal(merged.rating,8);
  assert.equal(merged.note,'offline note');
  assert.equal(merged.favorite,true);
  await request('DELETE','/v1/library/'+parallelGame,200,first.accessToken);
  assert.equal((await request('GET','/v1/library',200,first.accessToken)).items.length,0);

  // Conditional writes from two devices: exactly one can consume a row revision.
  const conditionalGame = 8675310;
  const path = '/v1/library/' + conditionalGame;
  const precondition = revision => path + '?ifRevision=' + encodeURIComponent(revision);
  assert.equal((await request('GET','/v1/library',200,first.accessToken)).conditionalWrites,true);
  const inserted = await request('PUT',precondition('missing'),200,first.accessToken,{status:'playing'});
  assert.match(inserted.revision,/^[a-f0-9]{32}$/);
  assert.equal((await request('PUT',precondition('missing'),409,first.accessToken,{status:'completed'})).error,'library_conflict');
  const concurrent = await Promise.all([7,9].map(rating => fetch(base+precondition(inserted.revision), {
    method:'PUT', headers:{authorization:'Bearer '+first.accessToken,'content-type':'application/json'},
    body:JSON.stringify({rating}), signal:AbortSignal.timeout(10000),
  })));
  assert.deepEqual(concurrent.map(r=>r.status).sort(),[200,409]);
  const bodies = await Promise.all(concurrent.map(r=>r.json()));
  const winner = bodies[concurrent.findIndex(r=>r.status===200)];
  const loser = bodies[concurrent.findIndex(r=>r.status===409)];
  assert.notEqual(winner.revision,inserted.revision);
  assert.equal(loser.error,'library_conflict');
  assert.equal(loser.currentRevision,winner.revision);
  const actual = (await request('GET','/v1/library',200,first.accessToken)).items.find(x=>x.gameId===conditionalGame);
  assert.equal(actual.rating,winner.rating);
  assert.equal(actual.revision,winner.revision);
  assert.equal((await request('DELETE',precondition(inserted.revision),409,first.accessToken)).error,'library_conflict');
  assert.equal((await request('PUT',precondition('bad'),400,first.accessToken,{note:'invalid'})).error,'invalid_library_revision');
  const unrelated = await request('PUT',path,200,first.accessToken,{note:'legacy edit'});
  assert.equal(unrelated.rating,winner.rating);
  assert.notEqual(unrelated.revision,winner.revision);
  assert.equal((await request('DELETE',precondition(winner.revision),409,first.accessToken)).error,'library_conflict');
  await request('DELETE',precondition(unrelated.revision),200,first.accessToken);
  assert.equal((await request('PUT',precondition(unrelated.revision),409,first.accessToken,{status:'playing'})).currentRevision,'missing');
  assert.equal((await request('GET','/v1/library',200,first.accessToken)).items.length,0);
  // The same game id under another account has independent preconditions.
  const other = await request('PUT',precondition('missing'),200,second.accessToken,{status:'backlog'});
  await request('DELETE',precondition(other.revision),200,second.accessToken);

  // Exercise the legacy client contract (one full array) above the old 2,000-row ceiling.
  // Seed using an isolated DB connection instead of thousands of HTTP requests.
  const fixture = new pg.Pool({connectionString:dbUrl,connectionTimeoutMillis:5000});
  try {
    await fixture.query("INSERT INTO user_games(user_id,igdb_id,status,favorite) SELECT $1,n,CASE WHEN n % 2 = 0 THEN 'playing' ELSE 'backlog' END,n % 5 = 0 FROM generate_series(10001,12505) n",[firstId]);
    await fixture.query("INSERT INTO user_games(user_id,igdb_id,status) VALUES($1,987654,'playing')",[secondId]);
  } finally { await fixture.end(); }
  library = (await request('GET','/v1/library',200,first.accessToken)).items;
  assert.equal(library.length,2505);
  assert.equal(new Set(library.map(item=>item.gameId)).size,2505);
  assert.deepEqual(library.map(item=>item.gameId).sort((a,b)=>a-b),Array.from({length:2505},(_,i)=>10001+i));
  assert.equal((await request('GET','/v1/library?status=playing',200,first.accessToken)).items.length,1252);
  assert.equal((await request('GET','/v1/library?favorite=true',200,first.accessToken)).items.length,501);
  assert.deepEqual((await request('GET','/v1/library',200,second.accessToken)).items.map(item=>item.gameId),[987654]);
  // A rejected deletion cannot remove an avatar; only the new password-protected route accepts the request.
  assert.equal((await request('DELETE','/v1/me',400,first.accessToken,{confirm:'DELETE',currentPassword:'incorrect'})).error,'invalid_credentials');
  assert.deepEqual(await readFile(firstFile),image);
  assert.deepEqual(await request('DELETE','/v1/me',200,first.accessToken,{confirm:'DELETE',currentPassword:password}),{ok:true});
  await assert.rejects(readFile(firstFile),{code:'ENOENT'});
  await request('GET','/v1/users/'+firstId+'/avatar',404);
  await request('GET','/v1/me/account/security',401,first.accessToken);
  assert.deepEqual(await readFile(secondFile),image2);
  assert.deepEqual(await request('GET','/v1/users/'+secondId+'/avatar',200),image2);
  // Simulate an orphan file left by a failed filesystem cleanup; it must not be publicly served.
  await writeFile(firstFile,image);
  await request('GET','/v1/users/'+firstId+'/avatar',404);
  // Independent avatar removal remains registered and functional.
  assert.equal((await request('DELETE','/v1/me/avatar',200,second.accessToken)).avatarVersion,0);
  await assert.rejects(readFile(secondFile),{code:'ENOENT'});
  await request('GET','/v1/me/account/security',200,second.accessToken);
  assert.deepEqual((await request('GET','/v1/library',200,second.accessToken)).items.map(item=>item.gameId),[987654]);
  assert.equal((await request('GET','/health',200)).ok,true);
});
