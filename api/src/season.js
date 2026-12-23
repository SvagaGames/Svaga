// Season pass: free for everyone. Seasons are the seasons of the year, starting on 1 December 2026:
// winter (Dec–Feb), spring (Mar–May), summer (Jun–Aug), autumn (Sep–Nov), from Moscow midnight.
// XP comes from what the player does during the season plus three weekly quests;
// every 250 XP is a level, 30 levels, rewards (badges, frames, a background) stay forever.
import crypto from 'node:crypto';
import { app, pool, authenticate, notify, NAME_SQL, avatarVersion } from './core.js';
import { evaluateLater, levelFor, addSpBonus } from './achievements.js';

const MSK = 3 * 3600000;
/** The very first season starts here; before it the pass is announced but counts nothing. */
export const PASS_START = new Date(Date.UTC(2026, 11, 1) - MSK);
const NAMES = { 11: 'winter', 2: 'spring', 5: 'summer', 8: 'autumn' };

/** The season that contains d (or the first one, if d is before the start). */
export function passSeasonOf(d = new Date()) {
  const t = d < PASS_START ? PASS_START : d;
  const msk = new Date(t.getTime() + MSK);
  const m = msk.getUTCMonth();
  let y = msk.getUTCFullYear();
  let sm;
  if (m === 11) sm = 11;
  else if (m < 2) { sm = 11; y -= 1; } else sm = Math.floor((m + 1) / 3) * 3 - 1;
  const start = new Date(Date.UTC(y, sm, 1) - MSK);
  const end = new Date(Date.UTC(y, sm + 3, 1) - MSK);
  // Season 1 = winter 2026/27, then +1 every three months
  const number = ((y - 2026) * 12 + sm - 11) / 3 + 1;
  return { key: `${y}-${NAMES[sm]}`, number, start, end, started: d >= PASS_START };
}

/** The season that starts the moment this one ends: there is never a gap between seasons. */
export function nextPassSeason(season = passSeasonOf()) {
  const n = passSeasonOf(new Date(season.end.getTime() + 1000));
  return { number: n.number, season: n.key, startsAt: n.start, endsAt: n.end };
}

export const LEVEL_XP = 250;
export const MAX_LEVEL = 30;

/**
 * Every season is harder than the one before: a level costs 250 XP in season 1, then +125 each season
 * (375, 500, 625 …, at most 1500). From season 2 a day also counts only so much of each thing, so
 * marking a whole old library at once no longer fills the pass in a day.
 */
export function rulesOf(season) {
  const n = Math.max(1, season.number);
  return {
    levelXp: Math.min(1500, LEVEL_XP + (n - 1) * 125),
    perDay: n >= 2 ? { completed: 3, rated: 10, achievements: 5, comments: 5 } : null,
  };
}

/** After level 30: every 5000 more XP gives profile SP. */
export const BONUS_EVERY = 5000;
export const BONUS_SP = 250;

// what counts, how much each is worth, and a cap so one thing can't carry the whole pass
const SOURCES = [
  { kind: 'completed', xp: 100, cap: 60, sql: `SELECT count(*)::int AS n FROM user_games WHERE user_id = $1 AND status = 'completed' AND completed_at >= $2 AND completed_at < $3` },
  { kind: 'quiz', xp: 40, cap: 100, sql: `SELECT count(*)::int AS n FROM quiz_results WHERE user_id = $1 AND solved AND day >= $2::date AND day < $3::date` },
  { kind: 'days', xp: 10, cap: 100, sql: `SELECT count(*)::int AS n FROM activity_days WHERE user_id = $1 AND day >= $2::date AND day < $3::date` },
  { kind: 'achievements', xp: 50, cap: 60, sql: `SELECT count(*)::int AS n FROM achievement_events WHERE user_id = $1 AND created_at >= $2 AND created_at < $3` },
  { kind: 'rated', xp: 15, cap: 60, sql: `SELECT count(*)::int AS n FROM user_games WHERE user_id = $1 AND rating IS NOT NULL AND rated_at >= $2 AND rated_at < $3` },
  { kind: 'comments', xp: 20, cap: 30, sql: `SELECT count(*)::int AS n FROM game_comments WHERE user_id = $1 AND created_at >= $2 AND created_at < $3` },
  { kind: 'bingo', xp: 30, cap: 25, sql: `SELECT coalesce(max(cells), 0)::int AS n FROM bingo_progress WHERE user_id = $1 AND season = $4` },
];

// the same sources counted with a daily limit (Moscow days): used from season 2
const PER_DAY_SQL = {
  completed: (k) => `SELECT coalesce(sum(least(c, ${k})), 0)::int AS n FROM (SELECT count(*) AS c FROM user_games
    WHERE user_id = $1 AND status = 'completed' AND completed_at >= $2 AND completed_at < $3
    GROUP BY (completed_at AT TIME ZONE 'Europe/Moscow')::date) x`,
  rated: (k) => `SELECT coalesce(sum(least(c, ${k})), 0)::int AS n FROM (SELECT count(*) AS c FROM user_games
    WHERE user_id = $1 AND rating IS NOT NULL AND rated_at >= $2 AND rated_at < $3
    GROUP BY (rated_at AT TIME ZONE 'Europe/Moscow')::date) x`,
  achievements: (k) => `SELECT coalesce(sum(least(c, ${k})), 0)::int AS n FROM (SELECT count(*) AS c FROM achievement_events
    WHERE user_id = $1 AND created_at >= $2 AND created_at < $3
    GROUP BY (created_at AT TIME ZONE 'Europe/Moscow')::date) x`,
  comments: (k) => `SELECT coalesce(sum(least(c, ${k})), 0)::int AS n FROM (SELECT count(*) AS c FROM game_comments
    WHERE user_id = $1 AND created_at >= $2 AND created_at < $3
    GROUP BY (created_at AT TIME ZONE 'Europe/Moscow')::date) x`,
};

const QUEST_XP = 150;
const QUESTS = [
  { id: 'complete1', ru: 'Пройди игру', en: 'Complete a game', emoji: '🏁', goal: 1, sql: SOURCES[0].sql },
  { id: 'complete2', ru: 'Пройди 2 игры', en: 'Complete 2 games', emoji: '🏆', goal: 2, sql: SOURCES[0].sql },
  { id: 'quiz3', ru: 'Реши викторину 3 раза', en: 'Solve the quiz 3 times', emoji: '🧩', goal: 3, sql: SOURCES[1].sql },
  { id: 'quiz5', ru: 'Реши викторину 5 раз', en: 'Solve the quiz 5 times', emoji: '🧠', goal: 5, sql: SOURCES[1].sql },
  { id: 'days4', ru: 'Заходи 4 дня', en: 'Visit on 4 days', emoji: '📅', goal: 4, sql: SOURCES[2].sql },
  { id: 'ach1', ru: 'Получи достижение', en: 'Earn an achievement', emoji: '🏅', goal: 1, sql: SOURCES[3].sql },
  { id: 'rate3', ru: 'Оцени 3 игры', en: 'Rate 3 games', emoji: '⭐', goal: 3, sql: SOURCES[4].sql },
  { id: 'comment2', ru: 'Оставь 2 отзыва', en: 'Post 2 reviews', emoji: '💬', goal: 2, sql: SOURCES[5].sql },
  { id: 'add5', ru: 'Добавь 5 игр в библиотеку', en: 'Add 5 games to your library', emoji: '📚', goal: 5,
    sql: `SELECT count(*)::int AS n FROM user_games WHERE user_id = $1 AND added_at >= $2 AND added_at < $3` },
  { id: 'start1', ru: 'Начни новую игру', en: 'Start a new game', emoji: '🎮', goal: 1,
    sql: `SELECT count(*)::int AS n FROM user_games WHERE user_id = $1 AND status = 'playing' AND updated_at >= $2 AND updated_at < $3` },
  { id: 'list3', ru: 'Добавь 3 игры в свои списки', en: 'Add 3 games to your lists', emoji: '📝', goal: 3,
    sql: `SELECT count(*)::int AS n FROM user_list_items i JOIN user_lists l ON l.id = i.list_id WHERE l.user_id = $1 AND i.added_at >= $2 AND i.added_at < $3` },
];

// rewards on the track; the codes match cosmetics in flair.js
export const REWARDS = [
  { level: 3, kind: 'badge', code: 'spark' },
  { level: 5, kind: 'background', code: 'season' },
  { level: 10, kind: 'badge', code: 'comet' },
  { level: 15, kind: 'frame', code: 'season' },
  { level: 20, kind: 'badge', code: 'crown' },
  { level: 25, kind: 'frame', code: 'champion' },
  { level: 30, kind: 'badge', code: 'trophy' },
];

const DAY = 86400000;
/** Monday 00:00 Moscow time of the week that contains d. */
function weekOf(d) {
  const msk = new Date(d.getTime() + 3 * 3600000);
  const dow = (msk.getUTCDay() + 6) % 7;
  const start = new Date(Date.UTC(msk.getUTCFullYear(), msk.getUTCMonth(), msk.getUTCDate() - dow) - 3 * 3600000);
  return { key: start.toISOString().slice(0, 10), start, end: new Date(start.getTime() + 7 * DAY) };
}

function questsOf(week) {
  return QUESTS.map((q) => ({ q, k: crypto.createHash('sha256').update(`svaga-quest-${week.key}-${q.id}`).digest().readUInt32BE(0) }))
    .sort((a, b) => a.k - b.k).map((x) => x.q)
    // never two quests of the same family in a week (complete1 + complete2)
    .filter((q, i, all) => all.findIndex((o) => o.id.replace(/\d+$/, '') === q.id.replace(/\d+$/, '')) === i)
    .slice(0, 3);
}

const count = async (sql, args) => (await pool.query(sql, args).catch(() => ({ rows: [{ n: 0 }] }))).rows[0].n;

async function weekQuests(userId, week, season) {
  // a week that starts before the season counts from the season start
  const from = week.start < season.start ? season.start : week.start;
  const to = week.end > season.end ? season.end : week.end;
  const out = [];
  for (const q of questsOf(week)) {
    const n = await count(q.sql, [userId, from, to, season.key].slice(0, q.sql.includes('$4') ? 4 : 3));
    out.push({ id: q.id, ru: q.ru, en: q.en, emoji: q.emoji, goal: q.goal, progress: Math.min(n, q.goal), done: n >= q.goal, xp: QUEST_XP });
  }
  return out;
}

const cache = new Map();

export async function seasonPassOf(userId, { fresh = false } = {}) {
  const season = passSeasonOf();
  if (!season.started) {
    // announced, not running yet: show what is coming
    return {
      started: false, number: season.number, season: season.key, startsAt: season.start, endsAt: season.end,
      xp: 0, level: 0, levelXp: rulesOf(season).levelXp, maxLevel: MAX_LEVEL,
      sources: [], quests: [], weekEndsAt: season.start, perDay: rulesOf(season).perDay,
      bonus: { every: BONUS_EVERY, sp: BONUS_SP, got: 0, toNext: BONUS_EVERY },
      rewards: REWARDS.map((r) => ({ ...r, unlocked: false })), next: nextPassSeason(season),
    };
  }
  const hit = cache.get(userId);
  if (!fresh && hit && hit.key === season.key && hit.exp > Date.now()) return hit.v;
  const now = new Date();
  const rules = rulesOf(season);
  const sources = [];
  let xp = 0;
  for (const s of SOURCES) {
    const sql = rules.perDay?.[s.kind] ? PER_DAY_SQL[s.kind](rules.perDay[s.kind]) : s.sql;
    const n = Math.min(await count(sql, [userId, season.start, season.end, season.key].slice(0, sql.includes('$4') ? 4 : 3)), s.cap);
    sources.push({ kind: s.kind, count: n, xp: n * s.xp });
    xp += n * s.xp;
  }
  // quests of every week of the season so far
  let questsDone = 0;
  let current = [];
  for (let w = weekOf(season.start); w.start < season.end && w.start <= now; w = weekOf(new Date(w.end.getTime() + 1000))) {
    const q = await weekQuests(userId, w, season);
    questsDone += q.filter((x) => x.done).length;
    if (now >= w.start && now < w.end) current = q;
  }
  sources.push({ kind: 'quests', count: questsDone, xp: questsDone * QUEST_XP });
  xp += questsDone * QUEST_XP;

  const level = Math.min(MAX_LEVEL, Math.floor(xp / rules.levelXp));
  // past the last level: profile SP for every 5000 more XP
  const over = Math.max(0, xp - MAX_LEVEL * rules.levelXp);
  const bonuses = level >= MAX_LEVEL ? Math.floor(over / BONUS_EVERY) : 0;
  if (bonuses > 0) {
    const gotNew = await addSpBonus(userId, `pass:${season.key}`, bonuses, BONUS_SP);
    if (gotNew > 0) await notify(userId, 'season_bonus', { sp: gotNew * BONUS_SP, count: bonuses }).catch(() => {});
  }
  const prev = (await pool.query('SELECT level FROM season_progress WHERE user_id = $1 AND season = $2', [userId, season.key])).rows[0];
  const saved = await pool.query(
    `INSERT INTO season_progress (user_id, season, xp, level, updated_at) VALUES ($1, $2, $3, $4, now())
     ON CONFLICT (user_id, season) DO UPDATE SET xp = EXCLUDED.xp, level = GREATEST(season_progress.level, EXCLUDED.level), updated_at = now() RETURNING level`,
    [userId, season.key, xp, level]);
  // Recalculated XP may fall after correcting a rating timestamp; rewards already earned remain unlocked.
  const earnedLevel = saved.rows[0].level;
  if (prev && level > prev.level) {
    const reward = REWARDS.filter((r) => r.level > prev.level && r.level <= level).pop() ?? null;
    await notify(userId, 'season_level', { level, reward: reward ? `${reward.kind}:${reward.code}` : null }).catch(() => {});
    evaluateLater(userId);
  }
  const week = weekOf(now);
  const v = {
    started: true, number: season.number, season: season.key, startsAt: season.start, endsAt: season.end,
    xp, level, earnedLevel, levelXp: rules.levelXp, maxLevel: MAX_LEVEL,
    sources, quests: current, weekEndsAt: week.end, perDay: rules.perDay,
    bonus: { every: BONUS_EVERY, sp: BONUS_SP, got: bonuses, toNext: level >= MAX_LEVEL ? BONUS_EVERY - (over % BONUS_EVERY) : null },
    rewards: REWARDS.map((r) => ({ ...r, unlocked: earnedLevel >= r.level })), next: nextPassSeason(season),
  };
  cache.set(userId, { key: season.key, v, exp: Date.now() + 60 * 1000 });
  return v;
}

app.get('/v1/season', { preHandler: authenticate }, async (req) => seasonPassOf(req.userId, { fresh: req.query?.fresh === '1' }));

// top 50 of the current season (everyone or friends)
app.get('/v1/season/top', { preHandler: authenticate }, async (req) => {
  const season = passSeasonOf();
  if (!season.started) return { season: season.key, items: [] };
  const friends = req.query?.scope === 'friends';
  const r = await pool.query(
    `SELECT s.user_id, s.xp, s.level, u.avatar_at, u.badge, ${NAME_SQL} AS name
       FROM season_progress s JOIN users u ON u.id = s.user_id
      WHERE $1::uuid IS NOT NULL AND s.season = $2::text AND u.banned_at IS NULL AND s.xp > 0
        ${friends ? `AND (s.user_id = $1 OR s.user_id IN (SELECT CASE WHEN requester = $1 THEN addressee ELSE requester END
                      FROM friendships WHERE status = 'accepted' AND $1 IN (requester, addressee)))` : ''}
      ORDER BY s.xp DESC, s.updated_at LIMIT 50`, [req.userId, season.key]);
  return {
    season: season.key,
    items: r.rows.map((x, i) => ({
      rank: i + 1, userId: x.user_id, name: x.name, avatarVersion: avatarVersion(x.avatar_at), badge: x.badge ?? null,
      xp: x.xp, level: x.level, me: x.user_id === req.userId,
    })),
  };
});

/** Best season level ever (for achievements). */
export async function bestSeasonLevel(userId) {
  return (await pool.query('SELECT coalesce(max(level), 0)::int AS l FROM season_progress WHERE user_id = $1', [userId])).rows[0].l;
}

/** Once per season: a notification to everyone active in the last 60 days that the new season is open. */
async function announceSeason() {
  const season = passSeasonOf();
  if (!season.started) return;
  const st = (await pool.query("SELECT data FROM sync_state WHERE key = 'season_pass'")).rows[0];
  if (st?.data?.announced === season.key) return;
  await pool.query(
    `INSERT INTO sync_state (key, data, at) VALUES ('season_pass', $1, now())
     ON CONFLICT (key) DO UPDATE SET data = EXCLUDED.data, at = now()`, [JSON.stringify({ announced: season.key })]);
  const users = (await pool.query(
    `SELECT DISTINCT user_id FROM activity_days WHERE day >= current_date - 60`)).rows;
  for (const { user_id: id } of users) await notify(id, 'season_start', { season: season.key, number: season.number }).catch(() => {});
}

/** After achievements were taken back (schema.sql), SP and levels are recounted from what is left. */
async function fixPoints() {
  // achievements + pass bonuses; the level is also recounted (new profile levels open on the 1st of each month)
  const rows = (await pool.query(
    `SELECT x.user_id, x.sp, p.sp AS old_sp, p.level AS old_level FROM (
       SELECT p.user_id,
              (coalesce((SELECT sum(sp) FROM achievement_events e WHERE e.user_id = p.user_id), 0)
             + coalesce((SELECT sum(sp) FROM sp_bonus b WHERE b.user_id = p.user_id), 0))::int AS sp
         FROM user_points p) x JOIN user_points p ON p.user_id = x.user_id`)).rows;
  for (const r of rows) {
    const level = levelFor(r.sp);
    if (r.sp !== r.old_sp || level !== r.old_level) {
      await pool.query('UPDATE user_points SET sp = $2, level = $3, updated_at = now() WHERE user_id = $1', [r.user_id, r.sp, level]);
    }
  }
}

export function startSeasonJobs() {
  fixPoints().catch((e) => console.error('season fix points', e.message));
  // once a day: when new profile levels open (the 1st of the month) the levels are recounted
  setInterval(() => fixPoints().catch(() => {}), 3600 * 1000).unref();
  const tick = () => announceSeason().catch((e) => console.error('season announce', e.message));
  setTimeout(tick, 30 * 1000);
  setInterval(tick, 15 * 60 * 1000);
}
