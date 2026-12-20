import dns from 'node:dns';
import net from 'node:net';
// Some providers (Yandex) answer with IPv6 first; the server has no IPv6 route -> "fetch failed". Prefer IPv4.
dns.setDefaultResultOrder('ipv4first');
if (net.setDefaultAutoSelectFamily) net.setDefaultAutoSelectFamily(true);
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { app, pool, env, mailConfigured } from './core.js';
import './auth.js';
import './social.js';
import './playtime.js';
import './feed.js';
import { steamConfigured } from './extras.js';
import { raConfigured } from './ra.js';
import { scheduleMobileSync } from './mobile.js';
import './emulator.js';
import { seedChallenges } from './challenges.js';
import { startCommunityJobs } from './community.js';
import { startPlayJobs } from './play.js';
import { startFlairJobs } from './flair.js';
import { startInsightJobs } from './insight.js';
import { startSeasonJobs } from './season.js';
import './life.js';
import './year.js';
import './web.js';
import './speedrun.js';
import './messages.js';
import './moderation.js';
import './invites.js';
import { startDrops } from './drops.js';
import { startHoliday } from './holiday.js';
import { startCommunityStats } from './stats.js';
import './events.js';
import './pulse.js';
import './feedback.js';
import './reports.js';
import { startQuests } from './quests.js';
import { startTelegram, telegramConfigured } from './telegram.js';
import { maxConfigured } from './max.js';
import { tmdbConfigured } from './media.js';
import './mediaplus.js';
import './mediaextra.js';
import { diskConfigured } from './vault.js';
import { providersEnabled } from './svagaid.js';
import { syncDefinitions } from './achievements.js';
import { catalogConfigured, translationConfigured, refreshPlatformCounts, applyMobileSeed } from './catalog.js';
import { ensureAvatarDir } from './social.js';

import { registerMultiverseCatalog } from './multiverse-catalog.js';
await registerMultiverseCatalog(app, process.env.MULTIVERSE_CATALOG_FILE);

const here = dirname(fileURLToPath(import.meta.url));
const apiVersion = JSON.parse(readFileSync(join(here, '../package.json'), 'utf8')).version;

app.get('/health', async () => {
  await pool.query('SELECT 1');
  return {
    ok: true, service: 'svaga-archive-api', version: apiVersion,
    catalog: catalogConfigured(), translation: translationConfigured(), mail: mailConfigured(), oauth: providersEnabled(),
    steam: steamConfigured(), retroachievements: raConfigured(), mobygames: Boolean(env.MOBYGAMES_API_KEY), movies: tmdbConfigured(), vault: diskConfigured(), telegram: telegramConfigured(), max: maxConfigured(),
  };
});

await pool.query(readFileSync(join(here, 'schema.sql'), 'utf8'));
await pool.query(readFileSync(join(here, 'migrations/account-security.sql'), 'utf8'));
await ensureAvatarDir();
await syncDefinitions();
await seedChallenges();
if (env.CREATOR_EMAIL) {
  const r = await pool.query("UPDATE users SET role = 'creator' WHERE lower(email) = $1 AND role <> 'creator'", [env.CREATOR_EMAIL]);
  if (r.rowCount) app.log.info('creator role assigned');
}

setInterval(() => {
  pool.query("DELETE FROM igdb_cache WHERE expires_at < now() - interval '7 days'").catch(() => {});
  pool.query('DELETE FROM refresh_tokens WHERE expires_at < now() OR used_at < now() - interval \'1 day\'').catch(() => {});
  pool.query("DELETE FROM password_resets WHERE expires_at < now() - interval '1 day'").catch(() => {});
  pool.query("DELETE FROM notifications WHERE created_at < now() - interval '120 days'").catch(() => {});
}, 3600 * 1000).unref();
setTimeout(() => refreshPlatformCounts(), 20000).unref();
setTimeout(() => applyMobileSeed().catch(() => {}), 60000).unref();
scheduleMobileSync().catch(() => {});
startCommunityJobs();
startPlayJobs();
startFlairJobs();
startInsightJobs();
startSeasonJobs();
startCommunityStats();
startDrops();
startHoliday();
startQuests();
startTelegram();
setInterval(() => refreshPlatformCounts(), 24 * 3600 * 1000).unref();

let stopping = false;
async function shutdown(code) {
  if (stopping) return;
  stopping = true;
  const t = setTimeout(() => process.exit(code), 10000); // do not wait for hung connections forever
  t.unref();
  try { await app.close(); } catch (e) { console.error('close', e.message); }
  try { await pool.end(); } catch { /* already closed */ }
  process.exit(code);
}
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => shutdown(0));
// a forgotten await in a background job must not take the API down; a real crash restarts through systemd
process.on('unhandledRejection', (e) => console.error('unhandledRejection:', e instanceof Error ? e.stack : e));
process.on('uncaughtException', (e) => { console.error('uncaughtException:', e.stack ?? e); shutdown(1); });

await app.listen({ port: Number(env.PORT), host: env.HOST });
