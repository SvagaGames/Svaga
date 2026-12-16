// Creator's pulse: how many players come back. Only totals, no names or content.
import { app, pool, requireCreator, appOf } from './core.js';

const APPS = ['android', 'windows', 'web', 'telegram', 'life', 'other'];

app.get('/v1/admin/pulse', { preHandler: requireCreator }, async () => {
  const today = (await pool.query("SELECT (now() AT TIME ZONE 'Europe/Moscow')::date::text AS d")).rows[0].d;
  const act = (await pool.query(
    `SELECT count(DISTINCT user_id) FILTER (WHERE day = $1::date)::int AS d1,
            count(DISTINCT user_id) FILTER (WHERE day > $1::date - 7)::int AS d7,
            count(DISTINCT user_id)::int AS d30
       FROM user_days WHERE day > $1::date - 30`, [today])).rows[0];
  const byApp = Object.fromEntries(APPS.map((a) => [a, 0]));
  for (const r of (await pool.query(
    'SELECT app, count(DISTINCT user_id)::int AS n FROM user_days WHERE day > $1::date - 30 GROUP BY app', [today])).rows) {
    byApp[Object.hasOwn(byApp, r.app) ? r.app : 'other'] += r.n;
  }
  const daily = (await pool.query(
    `SELECT g.d::date::text AS day, count(DISTINCT u.user_id)::int AS n
       FROM generate_series($1::date - 29, $1::date, interval '1 day') g(d)
       LEFT JOIN user_days u ON u.day = g.d::date GROUP BY g.d ORDER BY g.d`, [today])).rows
    .map((r) => ({ day: r.day, players: r.n }));
  const users = (await pool.query(
    `SELECT count(*)::int AS total, count(*) FILTER (WHERE created_at > now() - interval '7 days')::int AS week FROM users`)).rows[0];
  // weekly sign-up groups, only since days are counted (older players would look like they never came back)
  const since = (await pool.query('SELECT min(day)::text AS d FROM user_days')).rows[0].d;
  let cohorts = [];
  if (since) {
    cohorts = (await pool.query(
      `WITH c AS (
         SELECT id, (created_at AT TIME ZONE 'Europe/Moscow')::date AS born,
                date_trunc('week', created_at AT TIME ZONE 'Europe/Moscow')::date AS wk
           FROM users WHERE (created_at AT TIME ZONE 'Europe/Moscow')::date >= $1::date
            AND created_at > now() - interval '10 weeks')
       SELECT wk::text AS wk, count(*)::int AS size,
              max(born)::text AS last_born,
              count(*) FILTER (WHERE EXISTS (SELECT 1 FROM user_days d WHERE d.user_id = c.id AND d.day BETWEEN born + 1 AND born + 6))::int AS w1,
              count(*) FILTER (WHERE EXISTS (SELECT 1 FROM user_days d WHERE d.user_id = c.id AND d.day BETWEEN born + 7 AND born + 13))::int AS d7,
              count(*) FILTER (WHERE EXISTS (SELECT 1 FROM user_days d WHERE d.user_id = c.id AND d.day BETWEEN born + 30 AND born + 59))::int AS d30
         FROM c GROUP BY c.wk ORDER BY c.wk DESC`, [since])).rows.map((r) => {
      const age = Math.round((new Date(today) - new Date(r.last_born)) / 86400e3);
      return {
        week: r.wk, size: r.size,
        firstWeek: age >= 6 ? r.w1 : null, day7: age >= 13 ? r.d7 : null, day30: age >= 59 ? r.d30 : null,
      };
    });
  }
  // Svaga Life heroes saved in Svaga ID: totals for balancing XP and gold (no names)
  const life = (await pool.query(
    `SELECT count(*)::int AS heroes,
            count(*) FILTER (WHERE updated_at > now() - interval '7 days')::int AS week,
            coalesce(percentile_cont(0.5) WITHIN GROUP (ORDER BY (summary->>'level')::int), 0)::int AS median_level,
            coalesce(max((summary->>'level')::int), 0)::int AS max_level,
            coalesce(round(avg((summary->>'streak')::int), 1), 0)::float AS avg_streak,
            count(*) FILTER (WHERE (summary->>'streak')::int >= 7)::int AS streak7,
            coalesce(round(avg((summary->>'deeds')::int)), 0)::int AS avg_deeds,
            coalesce(round(avg((summary->>'bosses')::int), 1), 0)::float AS avg_bosses,
            coalesce(round(avg((summary->>'chapters')::int), 1), 0)::float AS avg_chapters
       FROM life_state WHERE summary ? 'level'`)).rows[0];
  const levels = (await pool.query(
    `SELECT CASE WHEN l < 5 THEN '1–4' WHEN l < 10 THEN '5–9' WHEN l < 20 THEN '10–19' WHEN l < 30 THEN '20–29' ELSE '30+' END AS b, count(*)::int AS n
       FROM (SELECT coalesce((summary->>'level')::int, 1) AS l FROM life_state WHERE summary ? 'level') x GROUP BY 1`)).rows;
  const order = ['1–4', '5–9', '10–19', '20–29', '30+'];
  life.levels = order.map((b) => ({ range: b, heroes: levels.find((x) => x.b === b)?.n ?? 0 }));
  life.classes = (await pool.query(
    `SELECT coalesce(nullif(summary->>'heroClass', ''), '—') AS c, count(*)::int AS n FROM life_state WHERE summary ? 'level'
      GROUP BY 1 ORDER BY 2 DESC LIMIT 8`)).rows.map((r) => ({ heroClass: r.c, heroes: r.n }));
  return { life, active: { today: act.d1, week: act.d7, month: act.d30 }, byApp, daily, users, cohorts, countingSince: since };
});

// ---------- which sections are opened: counted in memory, written once a minute, no player attached ----------
const SECTION_RE = /^[a-z][a-z0-9_]{1,30}$/;
const pending = new Map();
app.post('/v1/pulse/views', { config: { rateLimit: { max: 30, timeWindow: '1 minute' } } }, async (req) => {
  const list = Array.isArray(req.body?.sections) ? req.body.sections.slice(0, 40) : [];
  const a = appOf(req);
  for (const x of list) {
    if (typeof x !== 'string' || !SECTION_RE.test(x)) continue;
    const k = `${a}|${x}`;
    if (pending.size < 2000 || pending.has(k)) pending.set(k, (pending.get(k) || 0) + 1);
  }
  return { ok: true };
});
setInterval(async () => {
  if (!pending.size) return;
  const rows = [...pending.entries()];
  pending.clear();
  const day = new Date(Date.now() + 3 * 3600e3).toISOString().slice(0, 10);
  for (const [k, n] of rows) {
    const [a, sec] = k.split('|');
    await pool.query(
      `INSERT INTO section_views (day, app, section, n) VALUES ($1, $2, $3, $4)
       ON CONFLICT (day, app, section) DO UPDATE SET n = section_views.n + EXCLUDED.n`, [day, a, sec, n]).catch(() => {});
  }
}, 60e3).unref();

app.get('/v1/admin/pulse/sections', { preHandler: requireCreator }, async () => {
  const r = await pool.query(
    `SELECT section, app, sum(n)::int AS n FROM section_views WHERE day > (now() AT TIME ZONE 'Europe/Moscow')::date - 30
      GROUP BY section, app`);
  const by = new Map();
  for (const x of r.rows) {
    const o = by.get(x.section) || { section: x.section, total: 0, apps: {} };
    o.total += x.n; o.apps[x.app] = x.n; by.set(x.section, o);
  }
  return { items: [...by.values()].sort((a, b) => b.total - a.total) };
});
