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

test('full API startup, library synchronization, avatar cleanup, Creator catalog and version', { skip: !dbUrl, timeout: 120000 }, async t => {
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
  const extra=await request('POST','/v1/auth/login',200,undefined,{email:'startup-two@example.test',password});
  const refresh=token=>request('POST','/v1/auth/refresh',200,undefined,{refreshToken:token});
  const [rotation,retry]=await Promise.all([refresh(extra.refreshToken),refresh(extra.refreshToken)]);
  assert.equal(rotation.refreshToken,retry.refreshToken);
  assert.notEqual(rotation.refreshToken,extra.refreshToken);
  let sessions=(await request('GET','/v1/me/sessions',200,rotation.accessToken)).items;
  assert.equal(sessions.length,2);
  const current=sessions.find(s=>s.current);
  assert.ok(current&&!current.legacy);
  assert.ok(!('tokenHash' in current)&&!('refreshToken' in current));
  await request('DELETE','/v1/me/sessions/'+current.id,404,first.accessToken);
  const rotatedAgain=await refresh(rotation.refreshToken);
  assert.equal((await refresh(extra.refreshToken)).refreshToken,rotation.refreshToken);
  await request('POST','/v1/auth/logout',200,undefined,{refreshToken:rotation.refreshToken});
  await request('GET','/v1/me',401,rotatedAgain.accessToken);
  await request('POST','/v1/auth/refresh',401,undefined,{refreshToken:rotatedAgain.refreshToken});
  sessions=(await request('GET','/v1/me/sessions',200,second.accessToken)).items;
  assert.equal(sessions.length,1);
  assert.ok(sessions[0].current);
  const removable=await request('POST','/v1/auth/login',200,undefined,{email:'startup-two@example.test',password});
  const id=(await request('GET','/v1/me/sessions',200,removable.accessToken)).items.find(s=>s.current).id;
  await request('DELETE','/v1/me/sessions/'+id,200,second.accessToken);
  await request('GET','/v1/me',401,removable.accessToken);
  await request('POST','/v1/auth/refresh',401,undefined,{refreshToken:removable.refreshToken});
  await request('GET','/v1/me',200,second.accessToken);
  const legacyDb=new pg.Pool({connectionString:dbUrl,connectionTimeoutMillis:5000});
  try {
    const legacy=randomBytes(48).toString('base64url');
    const {createHash}=await import('node:crypto');
    const hash=createHash('sha256').update(legacy).digest('hex');
    await legacyDb.query("INSERT INTO refresh_tokens(user_id,token_hash,expires_at) VALUES($1,$2,now()+interval '1 day')",[secondId,hash]);
    const upgraded=await refresh(legacy);
    assert.equal((await refresh(legacy)).refreshToken,upgraded.refreshToken);
    await legacyDb.query("UPDATE refresh_tokens SET used_at=now()-interval '91 seconds' WHERE token_hash=$1",[hash]);
    await request('POST','/v1/auth/refresh',401,undefined,{refreshToken:legacy});
    await request('POST','/v1/auth/logout',200,undefined,{refreshToken:upgraded.refreshToken});
  } finally {await legacyDb.end();}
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
  // One card may be completed on PC and planned (including a replay) on other platforms.
  const planId=8675310, planPath='/v1/library/'+planId, planRoute=planPath+'/platform-plan';
  await request('PUT',planRoute,400,first.accessToken,{plannedOn:['PS3']});
  await request('PUT',planPath,200,first.accessToken,{status:'completed',completedOn:['PC'],rating:8,note:'one note'});
  await request('PUT',planRoute,400,first.accessToken,{plannedOn:['PS3\nPC']});
  // Simulate an existing rating from before the pass, plus known time-to-beat.
  const planDb=new pg.Pool({connectionString:dbUrl,connectionTimeoutMillis:5000});
  try {
    await planDb.query("UPDATE user_games SET rated_at='2000-01-01' WHERE user_id=$1 AND igdb_id=$2",[firstId,planId]);
    await planDb.query("INSERT INTO game_ttb(game_id,hastily) VALUES($1,7200)",[planId]);
  } finally { await planDb.end(); }
  const planned=await request('PUT',planRoute,200,first.accessToken,{plannedOn:['PS3','PC','PS3']});
  const plannedStats=await request('GET','/v1/me/stats',200,first.accessToken);
  assert.equal(plannedStats.total.completed,1);
  assert.equal(plannedStats.total.library,1);
  assert.equal(plannedStats.window.rated,0);
  const plannedAch=await request('GET','/v1/me/achievements',200,first.accessToken);
  assert.equal(plannedAch.stats.completed,1);
  assert.equal(plannedAch.stats.multiCompleted,0);
  const pass=await request('GET','/v1/season?fresh=1',200,first.accessToken);
  if(pass.started){
    assert.equal(pass.sources.find(s=>s.kind==='completed').count,1);
    assert.equal(pass.sources.find(s=>s.kind==='rated').count,0);
    // Previously unlocked rewards must remain unlocked even after recalculating XP.
    const rewardDb=new pg.Pool({connectionString:dbUrl,connectionTimeoutMillis:5000});
    try {
      await rewardDb.query("UPDATE season_progress SET level=15 WHERE user_id=$1 AND season=$2",[firstId,pass.season]);
      await rewardDb.query("INSERT INTO season_progress(user_id,season,xp,level) VALUES($1,'2000-winter',7500,30)",[firstId]);
      const retained=await request('GET','/v1/season?fresh=1',200,first.accessToken);
      assert.equal(retained.earnedLevel,15);
      assert.ok(retained.rewards.filter(r=>r.level<=15).every(r=>r.unlocked));
      assert.equal((await rewardDb.query("SELECT xp FROM season_progress WHERE user_id=$1 AND season='2000-winter'",[firstId])).rows[0].xp,7500);
    } finally {await rewardDb.end();}
  }
  assert.deepEqual(await request('GET','/v1/me/backlog-forecast',200,first.accessToken),{games:1,known:1,hours:2,exactHours:2});
  const diaryBefore=await request('GET','/v1/me/diary',200,first.accessToken);
  assert.equal(diaryBefore.total,1);
  assert.deepEqual(diaryBefore.entries[0].platforms,['PC']);
  assert.deepEqual(diaryBefore.byPlatform.map(p=>p.name),['PC']);
  assert.deepEqual(planned.plannedOn,['PS3','PC']);
  assert.deepEqual(planned.completedOnList,['PC']);
  for(const status of ['completed','backlog']){
    const rows=(await request('GET','/v1/library?status='+status,200,first.accessToken)).items;
    assert.equal(rows.filter(x=>x.gameId===planId).length,1);
    assert.equal(rows.find(x=>x.gameId===planId).status,'completed');
  }
  const before=(await request('GET','/v1/library',200,first.accessToken)).items.find(x=>x.gameId===planId);
  // An old client editing the rating must leave both platform lists untouched.
  await request('PUT',planPath,200,first.accessToken,{rating:9});
  const finished=await request('PUT',planRoute,200,first.accessToken,{completedOn:['PC','PS3'],plannedOn:['PC']});
  assert.deepEqual(finished.completedOnList,['PC','PS3']);
  assert.deepEqual(finished.plannedOn,['PC']);
  assert.equal(finished.rating,9);
  assert.equal(finished.note,'one note');
  const after=(await request('GET','/v1/library',200,first.accessToken)).items.find(x=>x.gameId===planId);
  assert.equal(after.completedAt,before.completedAt);
  const statsAfter=await request('GET','/v1/me/stats',200,first.accessToken);
  assert.equal(statsAfter.total.completed,1);
  assert.equal(statsAfter.total.library,1);
  const achAfter=await request('GET','/v1/me/achievements',200,first.accessToken);
  assert.equal(achAfter.stats.completed,1);
  assert.equal(achAfter.stats.multiCompleted,1);
  const year=await request('GET','/v1/me/year',200,first.accessToken);
  assert.equal(year.completed,1);
  assert.equal(year.games.filter(i=>i===planId).length,1);
  assert.deepEqual(year.platforms.map(p=>p.name).sort(),['PC','PS3']);
  const diaryAfter=await request('GET','/v1/me/diary',200,first.accessToken);
  assert.equal(diaryAfter.total,1);
  assert.deepEqual(diaryAfter.entries[0].platforms,['PC','PS3']);
  assert.deepEqual(diaryAfter.byPlatform.map(p=>p.name).sort(),['PC','PS3']);
  const passAfter=await request('GET','/v1/season?fresh=1',200,first.accessToken);
  if(passAfter.started){
    assert.equal(passAfter.sources.find(s=>s.kind==='completed').count,1);
    assert.equal(passAfter.sources.find(s=>s.kind==='rated').count,1);
  }
  await request('PUT',planRoute,200,first.accessToken,{plannedOn:[]});
  assert.equal((await request('GET','/v1/me/backlog-forecast',200,first.accessToken)).games,0);
  assert.equal((await request('GET','/v1/library?status=backlog',200,first.accessToken)).items.some(x=>x.gameId===planId),false);
  await request('PUT',planRoute,200,first.accessToken,{plannedOn:['PC']});
  const reset=await request('PUT',planPath,200,first.accessToken,{status:'backlog'});
  assert.deepEqual(reset.plannedOn,[]);
  assert.deepEqual(reset.completedOnList,[]);
  await request('DELETE',planPath,200,first.accessToken);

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

  // Real PostgreSQL regression tests for Creator operations. The player has only a normal account.
  const creator = await makeUser('startup-creator@example.test');
  const ct = creator.accessToken, pt = second.accessToken;
  const catalogDb = new pg.Pool({connectionString:dbUrl,connectionTimeoutMillis:5000});
  try {
    await catalogDb.query("UPDATE users SET role='creator' WHERE id=$1",[creator.user.id]);
    await catalogDb.query("INSERT INTO platform_info(id,name) VALUES(6,'PC'),(9,'PS3') ON CONFLICT DO NOTHING");
    const card = async name => (await catalogDb.query(
      "INSERT INTO custom_games(name,name_norm,summary,platforms) VALUES($1,lower($1),'Fixture description',$2::jsonb) RETURNING id",
      [name,JSON.stringify([{id:6,name:'PC'}])])).rows[0].id;
    const firstCard = await card('CI Story One'), secondCard = await card('CI Story Two');
    const editPath = '/v1/admin/catalog/cards/'+firstCard;
    await request('GET',editPath+'/editor',401);
    await request('GET',editPath+'/editor',403,pt);
    await request('GET','/v1/admin/reports/catalog-history',403,pt);
    await catalogDb.query("INSERT INTO user_games(user_id,igdb_id,status,rating,completed_on) VALUES($1,$2,'completed',9,'PC')",[secondId,firstCard]);
    await catalogDb.query("INSERT INTO game_extra_platforms(game_id,platform_id,platform_name) VALUES($1,34,'Android')",[firstCard]);
    const action = (await request('GET',editPath+'/editor',200,ct)).action;
    const original = {...action.body,...Object.fromEntries(action.fields.map(f=>[f.name,f.value]))};
    await request('PUT',editPath+'/edit',400,ct,{...original,platformIds:'2147483646'});
    await request('PUT',editPath+'/edit',200,ct,{...original,name:'CI Story Edited',platformIds:'6\n9'});
    assert.deepEqual((await catalogDb.query("SELECT name,platforms FROM custom_games WHERE id=$1",[firstCard])).rows[0].platforms.map(p=>p.id),[6,9]);
    await request('PUT',editPath+'/edit',409,ct,original);
    const history = await request('GET','/v1/admin/reports/catalog-history',200,ct);
    const undo = history.sections.flatMap(s=>s.rows).flatMap(r=>r.actions||[]).find(a=>a.path===editPath+'/undo');
    assert.ok(undo);
    await request('POST',undo.path,200,ct,undo.body);
    await request('POST',undo.path,409,ct,undo.body);
    const restored=(await catalogDb.query("SELECT name,platforms FROM custom_games WHERE id=$1",[firstCard])).rows[0];
    assert.equal(restored.name,'CI Story One');
    assert.deepEqual(restored.platforms.map(p=>p.id),[6]);
    assert.deepEqual((await catalogDb.query("SELECT status,rating,completed_on FROM user_games WHERE user_id=$1 AND igdb_id=$2",[secondId,firstCard])).rows[0],{status:'completed',rating:9,completed_on:'PC'});
    assert.equal((await catalogDb.query("SELECT 1 FROM game_extra_platforms WHERE game_id=$1 AND platform_id=34",[firstCard])).rowCount,1);
    assert.equal((await catalogDb.query("SELECT 1 FROM catalog_card_changes WHERE game_id=$1",[firstCard])).rowCount,2);
    const order={title:'CI World',games:['#'+secondCard,'#'+firstCard]};
    await request('PUT','/v1/admin/story-orders',400,ct,{...order,games:['#'+firstCard,'#'+firstCard]});
    await request('PUT','/v1/admin/story-orders',200,ct,order);
    const series=await request('GET','/v1/catalog/games/'+firstCard+'/series',200,pt);
    assert.equal(series.storySource,'creator');
    assert.deepEqual(series.story,[secondCard,firstCard]);
    await request('POST','/v1/admin/story-orders/reset',200,ct,{title:order.title});

    // Dedicated preview cannot mutate even without the legacy preview parameter.
    const source=await card('CI Duplicate'), target=await card('CI Duplicate');
    await catalogDb.query("INSERT INTO user_games(user_id,igdb_id,status,rating,completed_on) VALUES($1,$2,'completed',8,'PC')",[secondId,source]);
    await catalogDb.query("INSERT INTO user_playtime(user_id,igdb_id,seconds,sessions) VALUES($1,$2,7200,1)",[secondId,source]);
    const merge='/v1/admin/user-games/'+source+'/merge';
    await request('POST',merge+'-preview',403,pt,{intoId:target});
    const preview=await request('POST',merge+'-preview',200,ct,{intoId:target});
    assert.equal(preview.allowed,true);
    assert.equal(preview.counts.user_games,1);
    assert.equal(preview.counts.user_playtime,1);
    assert.equal((await request('POST',merge,200,ct,{intoId:target,preview:true})).allowed,true);
    assert.equal((await catalogDb.query("SELECT 1 FROM custom_games WHERE id=$1",[source])).rowCount,1);
    assert.equal((await catalogDb.query("SELECT 1 FROM user_games WHERE igdb_id=$1",[target])).rowCount,0);
    await catalogDb.query("INSERT INTO user_games(user_id,igdb_id,status) VALUES($1,$2,'backlog')",[secondId,target]);
    assert.equal((await request('POST',merge+'-preview',200,ct,{intoId:target})).reason,'merge_user_data_conflict');
    await request('POST',merge,409,ct,{intoId:target});
    assert.equal((await catalogDb.query("SELECT 1 FROM user_games WHERE igdb_id IN ($1,$2)",[source,target])).rowCount,2);
    await catalogDb.query("DELETE FROM user_games WHERE user_id=$1 AND igdb_id=$2",[secondId,target]);
    await request('POST',merge,200,ct,{intoId:target});
    assert.equal((await catalogDb.query("SELECT 1 FROM custom_games WHERE id=$1",[source])).rowCount,0);
    assert.deepEqual((await catalogDb.query("SELECT status,rating,completed_on FROM user_games WHERE user_id=$1 AND igdb_id=$2",[secondId,target])).rows[0],{status:'completed',rating:8,completed_on:'PC'});
    assert.equal(Number((await catalogDb.query("SELECT seconds FROM user_playtime WHERE user_id=$1 AND igdb_id=$2",[secondId,target])).rows[0].seconds),7200);
  } finally { await catalogDb.end(); }
  assert.equal((await request('GET','/health',200)).ok,true);
});
