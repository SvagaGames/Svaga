// Achievements (up to 10 tiers, Svaga Points, levels), notifications center and personal statistics.
import { app, pool, env, httpError, authenticate, notify, intParam, UUID_RE } from './core.js';
import { challengeFresh, challengeItems } from './challenges.js';

// ---------- definitions ----------
// 1.0.3: up to 10 tiers (I–V as before, then VI–X); a category whose counter has a natural ceiling keeps fewer
export const TIERS = 10;
export const TIER_SP = [10, 25, 50, 100, 250, 400, 600, 800, 1000, 1500];
const SECRET_SP = 50;

// the next five goals grow from the last two by the same step, rounded to «nice» numbers
const NICE = [1, 1.2, 1.5, 2, 2.5, 3, 4, 5, 6, 7, 8, 9];
function nice(x) {
  const p = 10 ** Math.floor(Math.log10(x));
  const m = NICE.find((n) => n * p >= x - 1e-9) ?? 10;
  return Math.round(m * p);
}
function extend(goals) {
  const out = [...goals];
  const ratio = Math.min(1.6, Math.max(1.4, goals[4] / Math.max(1, goals[3])));
  while (out.length < 10) {
    const last = out[out.length - 1];
    out.push(Math.max(last + 1, nice(last * ratio)));
  }
  return out;
}
// counters with a ceiling: more tiers would be impossible to reach
// and day/time counters get hand-picked steps (up to a few years), not a growth curve
const CEILING = {
  decades: [2, 3, 4, 5, 6, 7, 8], seasonLevel: [5, 10, 15, 20, 30], lifeChapters: [1, 2, 3, 4, 5, 6, 7],
  lifeTitles: [1, 3, 6, 10, 15, 20, 25, 30], lifeSeason: [1, 2, 3, 4, 5, 6], lifeFounder: [1],
  streak: [7, 30, 90, 180, 365, 500, 730, 1000, 1460, 2000],
  accountDays: [30, 90, 180, 365, 730, 1095, 1460, 1825, 2555, 3650],
  quizStreak: [3, 7, 14, 30, 60, 100, 180, 365, 500, 730],
  quizSolved: [1, 7, 30, 100, 365, 500, 730, 1000, 1500, 2000],
  monthsActive: [3, 6, 12, 24, 36, 48, 60, 84, 96, 120],
  activeDays: [10, 50, 100, 250, 500, 750, 1000, 1500, 2000, 3000],
  weekBest: [2, 3, 5, 7, 10, 12, 15, 20, 25, 30],
  hours: [1, 10, 50, 100, 500, 1000, 2000, 3000, 5000, 10000],
  lifeLevel: [2, 5, 10, 20, 30, 40, 50, 60, 75, 100],
  platformsCompleted: [3, 5, 10, 15, 25, 30, 40, 50, 60, 75],
};
const same = (metric, goals) => (CEILING[metric] ?? extend(goals)).map((goal) => ({ metric, goal }));
export const CATEGORIES = [
  { code: 'collector', tiers: same('library', [10, 25, 50, 100, 250]) },
  { code: 'conqueror', tiers: same('completed', [1, 5, 15, 30, 100]) },
  {
    code: 'explorer',
    tiers: [
      { metric: 'maxPerPlatform', goal: 5 }, { metric: 'platforms', goal: 5 }, { metric: 'platforms', goal: 10 },
      { metric: 'generations', goal: 2 }, { metric: 'generations', goal: 5 },
    ],
  },
  { code: 'friendship', tiers: same('friends', [1, 5, 10, 25, 50]) },
  { code: 'social', tiers: same('comments', [5, 25, 50, 100, 250]) },
  { code: 'popular', tiers: same('likes', [5, 25, 100, 250, 500]) },
  { code: 'activity', tiers: same('streak', [7, 30, 90, 180, 365]) },
  { code: 'expert', tiers: same('rated', [1, 10, 50, 100, 500]) },
  // 1.3: many more ways to earn Svaga Points
  { code: 'player', tiers: same('playing', [1, 3, 5, 10, 20]) },
  { code: 'planner', tiers: same('backlog', [10, 25, 50, 100, 250]) },
  { code: 'favorite', tiers: same('favorites', [1, 5, 15, 30, 60]) },
  { code: 'quitter', tiers: same('dropped', [1, 5, 15, 30, 60]) },
  { code: 'masterpiece', tiers: same('rated10', [1, 5, 10, 25, 50]) },
  { code: 'harsh', tiers: same('ratedLow', [1, 5, 10, 25, 50]) },
  { code: 'chronicler', tiers: same('notes', [1, 5, 15, 30, 60]) },
  { code: 'marathon', tiers: same('hours', [1, 10, 50, 100, 500]) },
  { code: 'shelf', tiers: same('copies', [1, 10, 25, 50, 100]) },
  { code: 'cib', tiers: same('cib', [1, 5, 10, 25, 50]) },
  { code: 'oldschool', tiers: same('completedRetro', [1, 5, 15, 30, 60]) },
  { code: 'archaeologist', tiers: same('libraryAncient', [5, 15, 30, 60, 120]) },
  { code: 'mobile', tiers: same('mobileGames', [1, 5, 15, 30, 60]) },
  { code: 'archivist', tiers: same('gamesAdded', [1, 3, 10, 25, 50]) },
  { code: 'cartographer', tiers: same('platformsAdded', [1, 5, 15, 30, 60]) },
  { code: 'localizer', tiers: same('translationsAdded', [1, 3, 10, 25, 50]) },
  { code: 'generous', tiers: same('likesGiven', [5, 25, 100, 250, 500]) },
  { code: 'veteran', tiers: same('accountDays', [30, 90, 180, 365, 730]) },
  { code: 'retrohunter', tiers: same('raPoints', [100, 500, 1000, 2500, 5000]) },
  // 0.12: daily quiz and game lists
  { code: 'quizmaster', tiers: same('quizSolved', [1, 7, 30, 100, 365]) },
  { code: 'curator', tiers: same('listsMade', [1, 3, 5, 10, 25]) },
  // 1.1: retro bingo lines over all seasons
  { code: 'bingo', tiers: same('bingoLines', [1, 5, 12, 24, 48]) },
  // 1.2
  { code: 'decades', tiers: same('decades', [2, 3, 4, 5, 6]) },
  { code: 'globetrotter', tiers: same('platformsCompleted', [3, 5, 10, 15, 25]) },
  { code: 'quizstreak', tiers: same('quizStreak', [3, 7, 14, 30, 60]) },
  { code: 'sharpshooter', tiers: same('quizFirst', [1, 3, 10, 25, 50]) },
  { code: 'tastemaker', tiers: same('listLikes', [1, 10, 50, 100, 250]) },
  { code: 'speedrunner', tiers: same('weekBest', [2, 3, 5, 7, 10]) },
  { code: 'steady', tiers: same('monthsActive', [3, 6, 12, 24, 36]) },
  { code: 'superfan', tiers: same('franchiseMax', [3, 5, 8, 12, 20]) },
  { code: 'longhaul', tiers: same('longGames', [1, 3, 5, 10, 20]) },
  { code: 'seasonpass', tiers: same('seasonLevel', [5, 10, 15, 20, 30]) },
  // 1.0 (December): the hundred
  { code: 'picky', tiers: same('wontPlay', [3, 10, 25, 50, 100]) },
  { code: 'multiplatform', tiers: same('multiCompleted', [1, 3, 5, 10, 25]) },
  { code: 'witness', tiers: same('completedOnSet', [1, 10, 25, 50, 100]) },
  { code: 'sealed', tiers: same('sealedCopies', [1, 3, 5, 10, 25]) },
  { code: 'bookworm', tiers: same('manuals', [1, 5, 15, 30, 60]) },
  { code: 'listfiller', tiers: same('listItems', [10, 50, 100, 250, 500]) },
  { code: 'eighties', tiers: same('completed80s', [1, 3, 10, 25, 50]) },
  { code: 'newwave', tiers: same('completedModern', [1, 5, 15, 30, 60]) },
  { code: 'rureader', tiers: same('libraryRu', [1, 5, 15, 30, 60]) },
  { code: 'regular', tiers: same('activeDays', [10, 50, 100, 250, 500]) },
  { code: 'critic', tiers: same('completedRated', [1, 10, 25, 50, 100]) },
  { code: 'devoted', tiers: same('devotedGames', [1, 3, 5, 10, 25]) },
  // Svaga Life: the hero in the companion app (from its cloud save)
  { code: 'lifehero', tiers: same('lifeLevel', [2, 5, 10, 20, 30]) },
  { code: 'lifedeeds', tiers: same('lifeDeeds', [10, 100, 500, 1000, 3000]) },
  { code: 'lifebosses', tiers: same('lifeBosses', [1, 3, 10, 25, 50]) },
  { code: 'lifestory', tiers: same('lifeChapters', [1, 2, 3, 4, 6]) },
  { code: 'lifetitles', tiers: same('lifeTitles', [1, 3, 6, 10, 15]) },
  { code: 'lifeseason', tiers: same('lifeSeason', [1, 2, 3, 4, 5]) },
  { code: 'lifebridge', tiers: same('lifeBridge', [1, 5, 15, 30, 60]) },
  { code: 'lifefounder', tiers: same('lifeFounder', [1]) },
];
export const SECRETS = [
  'pioneer', 'founder', 'svaga_explorer', 'supporter', 'anniversary',
  'full_house', 'perfectionist', 'ra_link', 'steam_link', 'svaga_fan', 'hidden_gem',
  'soulmate', 'time_capsule', 'old_soul', 'console_wars', 'blackout', 'dressed_up',
  'triple_threat', 'same_day', 'region_hunter', 'full_list', 'polyglot', 'chatterbox',
];
const MANUAL_SECRETS = new Set(['supporter']);

// 100 levels: the first ten are unchanged, then every level costs a little more (5000 SP growing by 500 each level).
// After level 100 every next level costs the same as the last step.
export const LEVELS = (() => {
  const l = [0, 100, 250, 500, 1000, 2000, 3500, 5500, 8000, 12000];
  for (let i = 10; i < 100; i++) l.push(l[i - 1] + 5000 + (i - 10) * 500);
  return l;
})();
const LAST_STEP = LEVELS[99] - LEVELS[98];

/** Months since December 2026 in Moscow time (0 = December 2026): new profile levels and cosmetics each month. */
export function dropMonth(d = new Date()) {
  const msk = new Date(d.getTime() + 3 * 3600 * 1000);
  return Math.max(0, (msk.getUTCFullYear() - 2026) * 12 + msk.getUTCMonth() - 11);
}
export const monthKeyOf = (m) => {
  const y = 2026 + Math.floor((11 + m) / 12);
  return `${y}-${String(((11 + m) % 12) + 1).padStart(2, '0')}`;
};
/** 100 levels at the start; every month on the 1st ten more open. */
export const LEVEL_BASE_CAP = 100;
export const levelCap = (d = new Date()) => LEVEL_BASE_CAP + 10 * dropMonth(d);

export function levelFor(sp) {
  let level = 1;
  for (let i = 0; i < LEVELS.length; i++) if (sp >= LEVELS[i]) level = i + 1;
  if (sp >= LEVELS[LEVELS.length - 1]) level = LEVELS.length + Math.floor((sp - LEVELS[LEVELS.length - 1]) / LAST_STEP);
  return Math.min(level, levelCap());
}
export function levelFloor(level) {
  return level <= LEVELS.length ? LEVELS[level - 1] : LEVELS[LEVELS.length - 1] + (level - LEVELS.length) * LAST_STEP;
}

export async function syncDefinitions() {
  for (const c of CATEGORIES) {
    await pool.query(
      `INSERT INTO achievements (code, category, secret) VALUES ($1, $1, false)
       ON CONFLICT (code) DO UPDATE SET category = EXCLUDED.category, secret = false`, [c.code]);
    for (let i = 0; i < c.tiers.length; i++) {
      await pool.query(
        `INSERT INTO achievement_levels (code, tier, goal, sp) VALUES ($1, $2, $3, $4)
         ON CONFLICT (code, tier) DO UPDATE SET goal = EXCLUDED.goal, sp = EXCLUDED.sp`,
        [c.code, i + 1, c.tiers[i].goal, TIER_SP[i]]);
    }
  }
  for (const code of SECRETS) {
    await pool.query(
      `INSERT INTO achievements (code, category, secret) VALUES ($1, 'secret', true)
       ON CONFLICT (code) DO UPDATE SET secret = true`, [code]);
    await pool.query(
      `INSERT INTO achievement_levels (code, tier, goal, sp) VALUES ($1, 1, 1, $2)
       ON CONFLICT (code, tier) DO UPDATE SET sp = EXCLUDED.sp`, [code, SECRET_SP]);
  }
}

// ---------- metrics ----------
export async function metricsOf(userId) {
  const m = (await pool.query(
    `SELECT
       (SELECT count(*) FROM user_games WHERE user_id = $1 AND (status IS NOT NULL OR favorite))::int AS library,
       (SELECT count(*) FROM user_games WHERE user_id = $1 AND status = 'completed')::int AS completed,
       (SELECT count(*) FROM user_games WHERE user_id = $1 AND rating IS NOT NULL)::int AS rated,
       (SELECT count(*) FROM user_games WHERE user_id = $1 AND favorite)::int AS favorites,
       (SELECT count(*) FROM friendships WHERE status = 'accepted' AND $1 IN (requester, addressee))::int AS friends,
       (SELECT count(*) FROM game_comments WHERE user_id = $1)::int AS comments,
       (SELECT count(*) FROM comment_likes l JOIN game_comments c ON c.id = l.comment_id
         WHERE c.user_id = $1 AND l.user_id <> $1)::int AS likes`, [userId])).rows[0];

  const days = (await pool.query('SELECT day::text AS d FROM activity_days WHERE user_id = $1 ORDER BY day', [userId])).rows;
  let best = 0, run = 0, prev = null;
  for (const { d } of days) {
    const t = Date.parse(`${d}T00:00:00Z`);
    run = prev !== null && t - prev === 86400000 ? run + 1 : 1;
    best = Math.max(best, run);
    prev = t;
  }

  const per = new Map();
  const rows = (await pool.query(
    `SELECT gm.platform_ids FROM user_games ug JOIN game_meta gm ON gm.game_id = ug.igdb_id
      WHERE ug.user_id = $1 AND (ug.status IS NOT NULL OR ug.favorite)`, [userId])).rows;
  for (const r of rows) for (const p of new Set(r.platform_ids)) per.set(p, (per.get(p) ?? 0) + 1);
  let generations = 0;
  if (per.size) {
    const g = await pool.query(
      'SELECT count(DISTINCT generation)::int AS n FROM platform_info WHERE id = ANY($1) AND generation IS NOT NULL',
      [[...per.keys()]]);
    generations = g.rows[0].n;
  }
  const x = (await pool.query(
    `SELECT
       (SELECT count(*) FROM user_games WHERE user_id = $1 AND status = 'playing')::int AS playing,
       (SELECT count(*) FROM user_games WHERE user_id = $1 AND status = 'backlog')::int AS backlog,
       (SELECT count(*) FROM user_games WHERE user_id = $1 AND status = 'dropped')::int AS dropped,
       (SELECT count(*) FROM user_games WHERE user_id = $1 AND rating = 10)::int AS rated10,
       (SELECT count(*) FROM user_games WHERE user_id = $1 AND rating <= 3)::int AS rated_low,
       (SELECT count(*) FROM user_games WHERE user_id = $1 AND length(coalesce(note, '')) >= 10)::int AS notes,
       (SELECT coalesce(sum(seconds), 0) / 3600 FROM user_playtime WHERE user_id = $1)::int AS hours,
       (SELECT coalesce(sum(sessions), 0) FROM user_playtime WHERE user_id = $1)::int AS sessions,
       (SELECT count(*) FROM user_collection WHERE user_id = $1)::int AS copies,
       (SELECT count(*) FROM user_collection WHERE user_id = $1 AND ((has_cart AND has_box AND has_manual) OR sealed))::int AS cib,
       (SELECT count(*) FROM user_games ug
          LEFT JOIN game_meta gm ON gm.game_id = ug.igdb_id
          LEFT JOIN custom_games cg ON cg.id = ug.igdb_id
         WHERE ug.user_id = $1 AND ug.status = 'completed'
           AND coalesce(gm.release_year, extract(year FROM cg.release_date)::int) < 2000)::int AS completed_retro,
       (SELECT count(*) FROM user_games ug
          LEFT JOIN game_meta gm ON gm.game_id = ug.igdb_id
          LEFT JOIN custom_games cg ON cg.id = ug.igdb_id
         WHERE ug.user_id = $1 AND (ug.status IS NOT NULL OR ug.favorite)
           AND coalesce(gm.release_year, extract(year FROM cg.release_date)::int) < 1995)::int AS library_ancient,
       (SELECT count(*) FROM user_games ug WHERE ug.user_id = $1 AND (ug.status IS NOT NULL OR ug.favorite) AND (
           EXISTS (SELECT 1 FROM game_extra_platforms e WHERE e.game_id = ug.igdb_id AND e.platform_id IN (8000001, 8000002))
           OR EXISTS (SELECT 1 FROM custom_games cg WHERE cg.id = ug.igdb_id
                        AND (cg.platforms @> '[{"id": 8000001}]' OR cg.platforms @> '[{"id": 8000002}]'))))::int AS mobile_games,
       (SELECT count(*) FROM custom_games WHERE created_by = $1)::int AS games_added,
       (SELECT count(*) FROM game_extra_platforms WHERE added_by = $1)::int AS platforms_added,
       (SELECT count(*) FROM ru_translations WHERE added_by = $1)::int AS translations_added,
       (SELECT count(*) FROM comment_likes l JOIN game_comments c ON c.id = l.comment_id
         WHERE l.user_id = $1 AND c.user_id <> $1)::int AS likes_given,
       (SELECT (now()::date - created_at::date) FROM users WHERE id = $1)::int AS account_days,
       (SELECT coalesce((cache->>'points')::int, 0) FROM user_ra WHERE user_id = $1) AS ra_points,
       (SELECT count(*) FROM quiz_results WHERE user_id = $1 AND solved)::int AS quiz_solved,
       (SELECT count(*) FROM user_lists l WHERE l.user_id = $1 AND l.public
           AND (SELECT count(*) FROM user_list_items i WHERE i.list_id = l.id) >= 5)::int AS lists_made,
       (SELECT coalesce(sum(lines), 0) FROM bingo_progress WHERE user_id = $1)::int AS bingo_lines,
       (SELECT count(DISTINCT gm.release_year / 10) FROM user_games ug JOIN game_meta gm ON gm.game_id = ug.igdb_id
         WHERE ug.user_id = $1 AND ug.status = 'completed' AND gm.release_year IS NOT NULL)::int AS decades,
       (SELECT count(DISTINCT p) FROM user_games ug JOIN game_meta gm ON gm.game_id = ug.igdb_id, unnest(gm.platform_ids) p
         WHERE ug.user_id = $1 AND ug.status = 'completed')::int AS platforms_completed,
       (SELECT count(*) FROM quiz_results WHERE user_id = $1 AND solved AND attempts = 1)::int AS quiz_first,
       (SELECT count(*) FROM list_likes k JOIN user_lists l ON l.id = k.list_id WHERE l.user_id = $1 AND k.user_id <> $1)::int AS list_likes,
       (SELECT coalesce(max(n), 0) FROM (SELECT (SELECT count(*) FROM user_games b WHERE b.user_id = $1 AND b.status = 'completed'
           AND b.completed_at >= a.completed_at AND b.completed_at < a.completed_at + interval '7 days') AS n
           FROM user_games a WHERE a.user_id = $1 AND a.status = 'completed' AND a.completed_at IS NOT NULL) w)::int AS week_best,
       (SELECT count(DISTINCT date_trunc('month', completed_at)) FROM user_games
         WHERE user_id = $1 AND status = 'completed' AND completed_at IS NOT NULL)::int AS months_active,
       (SELECT coalesce(max(n), 0) FROM (SELECT t, count(*) AS n FROM user_games ug JOIN game_meta gm ON gm.game_id = ug.igdb_id,
           unnest(coalesce(gm.tags, '{}')) t WHERE ug.user_id = $1 AND ug.status = 'completed' GROUP BY t) f)::int AS franchise_max,
       (SELECT count(*) FROM user_games ug JOIN game_ttb t ON t.game_id = ug.igdb_id
         WHERE ug.user_id = $1 AND ug.status = 'completed' AND coalesce(t.hastily, t.normally) >= 108000)::int AS long_games,
       (SELECT coalesce(max(level), 0) FROM season_progress WHERE user_id = $1)::int AS season_level,
       (SELECT count(*) FROM user_games WHERE user_id = $1 AND status = 'wont_play')::int AS wont_play,
       (SELECT count(*) FROM user_games WHERE user_id = $1 AND status = 'completed' AND completed_on LIKE '%' || chr(10) || '%')::int AS multi_completed,
       (SELECT count(*) FROM user_games WHERE user_id = $1 AND status = 'completed' AND completed_on IS NOT NULL)::int AS completed_on_set,
       (SELECT count(*) FROM user_collection WHERE user_id = $1 AND sealed)::int AS sealed_copies,
       (SELECT count(*) FROM user_collection WHERE user_id = $1 AND has_manual)::int AS manuals,
       (SELECT count(*) FROM user_list_items i JOIN user_lists l ON l.id = i.list_id WHERE l.user_id = $1)::int AS list_items,
       (SELECT count(*) FROM user_games ug JOIN game_meta gm ON gm.game_id = ug.igdb_id
         WHERE ug.user_id = $1 AND ug.status = 'completed' AND gm.release_year < 1990)::int AS completed_80s,
       (SELECT count(*) FROM user_games ug JOIN game_meta gm ON gm.game_id = ug.igdb_id
         WHERE ug.user_id = $1 AND ug.status = 'completed' AND gm.release_year >= 2015)::int AS completed_modern,
       (SELECT count(*) FROM user_games ug WHERE ug.user_id = $1 AND (ug.status IS NOT NULL OR ug.favorite)
           AND EXISTS (SELECT 1 FROM ru_translations t WHERE t.game_id = ug.igdb_id))::int AS library_ru,
       (SELECT count(*) FROM activity_days WHERE user_id = $1)::int AS active_days,
       (SELECT count(*) FROM user_games WHERE user_id = $1 AND status = 'completed' AND rating IS NOT NULL)::int AS completed_rated,
       (SELECT count(*) FROM user_playtime WHERE user_id = $1 AND seconds >= 36000)::int AS devoted_games`, [userId])
    .catch((e) => { app.log.warn({ err: e.message }, 'extra metrics failed'); return { rows: [{}] }; })).rows[0];
  const life = (await pool.query('SELECT summary FROM life_state WHERE user_id = $1', [userId]).catch(() => ({ rows: [] }))).rows[0]?.summary ?? {};
  const num = (v) => (Number.isInteger(v) && v >= 0 ? v : 0);
  return {
    lifeLevel: num(life.level), lifeDeeds: num(life.deeds), lifeBosses: num(life.bosses), lifeChapters: num(life.chapters),
    lifeTitles: Array.isArray(life.titles) ? life.titles.length : 0, lifeSeason: num(life.seasonStep), lifeBridge: num(life.archiveGames),
    lifeFounder: life.founder === true ? 1 : 0,
    ...m, streak: best, platforms: per.size, generations,
    maxPerPlatform: per.size ? Math.max(...per.values()) : 0,
    playing: x.playing ?? 0, backlog: x.backlog ?? 0, dropped: x.dropped ?? 0, rated10: x.rated10 ?? 0,
    ratedLow: x.rated_low ?? 0, notes: x.notes ?? 0, hours: x.hours ?? 0, sessions: x.sessions ?? 0,
    copies: x.copies ?? 0, cib: x.cib ?? 0, completedRetro: x.completed_retro ?? 0, libraryAncient: x.library_ancient ?? 0,
    mobileGames: x.mobile_games ?? 0, gamesAdded: x.games_added ?? 0, platformsAdded: x.platforms_added ?? 0,
    translationsAdded: x.translations_added ?? 0, likesGiven: x.likes_given ?? 0, accountDays: x.account_days ?? 0,
    raPoints: x.ra_points ?? 0, quizSolved: x.quiz_solved ?? 0, listsMade: x.lists_made ?? 0, bingoLines: x.bingo_lines ?? 0,
    decades: x.decades ?? 0, platformsCompleted: x.platforms_completed ?? 0, quizFirst: x.quiz_first ?? 0,
    listLikes: x.list_likes ?? 0, weekBest: x.week_best ?? 0, monthsActive: x.months_active ?? 0,
    franchiseMax: x.franchise_max ?? 0, longGames: x.long_games ?? 0, seasonLevel: x.season_level ?? 0,
    wontPlay: x.wont_play ?? 0, multiCompleted: x.multi_completed ?? 0, completedOnSet: x.completed_on_set ?? 0,
    sealedCopies: x.sealed_copies ?? 0, manuals: x.manuals ?? 0, listItems: x.list_items ?? 0, completed80s: x.completed_80s ?? 0,
    completedModern: x.completed_modern ?? 0, libraryRu: x.library_ru ?? 0, activeDays: x.active_days ?? 0,
    completedRated: x.completed_rated ?? 0, devotedGames: x.devoted_games ?? 0, quizStreak: await quizStreakBest(userId),
  };
}

async function quizStreakBest(userId) {
  const days = (await pool.query('SELECT day FROM quiz_results WHERE user_id = $1 AND solved ORDER BY day', [userId]).catch(() => ({ rows: [] }))).rows
    .map((x) => Math.round(new Date(x.day).getTime() / 86400000));
  let best = 0;
  let run = 0;
  for (let i = 0; i < days.length; i++) {
    run = i > 0 && days[i] - days[i - 1] === 1 ? run + 1 : 1;
    best = Math.max(best, run);
  }
  return best;
}

async function secretUnlocked(userId, code) {
  switch (code) {
    case 'pioneer': {
      if (!(env.PIONEER_LIMIT > 0)) return false;
      const r = await pool.query(
        'SELECT count(*)::int AS n FROM users WHERE created_at <= (SELECT created_at FROM users WHERE id = $1)', [userId]);
      return r.rows[0].n <= env.PIONEER_LIMIT;
    }
    case 'founder': {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(env.FOUNDER_UNTIL)) return false;
      const r = await pool.query('SELECT (created_at < $2::date) AS ok FROM users WHERE id = $1', [userId, env.FOUNDER_UNTIL]);
      return Boolean(r.rows[0]?.ok);
    }
    case 'svaga_explorer': {
      const r = await pool.query(
        `SELECT count(*)::int AS n FROM user_games ug
           JOIN custom_games cg ON cg.id = ug.igdb_id
           JOIN users cr ON cr.id = cg.created_by AND cr.role = 'creator'
          WHERE ug.user_id = $1 AND (ug.status IS NOT NULL OR ug.favorite)`, [userId]);
      return r.rows[0].n >= 3;
    }
    case 'anniversary': {
      if (!/^\d{2}-\d{2}$/.test(env.ANNIVERSARY_MD)) return false;
      const r = await pool.query(
        "SELECT (to_char(created_at AT TIME ZONE 'UTC', 'MM-DD') = $2) AS ok FROM users WHERE id = $1", [userId, env.ANNIVERSARY_MD]);
      return Boolean(r.rows[0]?.ok);
    }
    case 'full_house': {
      const r = await pool.query('SELECT count(DISTINCT status)::int AS n FROM user_games WHERE user_id = $1 AND status IS NOT NULL', [userId]);
      return r.rows[0].n >= 5;
    }
    case 'perfectionist': {
      const r = await pool.query("SELECT 1 FROM user_games WHERE user_id = $1 AND status = 'completed' AND rating = 10 LIMIT 1", [userId]);
      return r.rowCount > 0;
    }
    case 'ra_link':
      return (await pool.query('SELECT 1 FROM user_ra WHERE user_id = $1', [userId])).rowCount > 0;
    case 'steam_link':
      return (await pool.query('SELECT 1 FROM user_steam WHERE user_id = $1', [userId])).rowCount > 0;
    case 'svaga_fan': {
      const r = await pool.query(
        `SELECT 1 FROM user_games ug WHERE ug.user_id = $1 AND (ug.status IS NOT NULL OR ug.favorite)
            AND EXISTS (SELECT 1 FROM ru_translations t WHERE t.game_id = ug.igdb_id AND t.svaga) LIMIT 1`, [userId]);
      return r.rowCount > 0;
    }
    case 'hidden_gem': {
      const r = await pool.query(
        `SELECT 1 FROM user_games ug WHERE ug.user_id = $1 AND ug.rating >= 9
            AND (SELECT count(*) FROM user_games o WHERE o.igdb_id = ug.igdb_id AND o.rating IS NOT NULL) <= 3 LIMIT 1`, [userId]);
      return r.rowCount > 0;
    }
    case 'soulmate': {
      const friends = (await pool.query(
        `SELECT CASE WHEN requester = $1 THEN addressee ELSE requester END AS f FROM friendships
          WHERE status = 'accepted' AND $1 IN (requester, addressee) LIMIT 100`, [userId])).rows;
      const { compatOf } = await import('./insight.js');
      for (const { f } of friends) if ((await compatOf(userId, f)).percent >= 80) return true;
      return false;
    }
    case 'time_capsule': {
      const r = await pool.query(
        `SELECT 1 FROM user_games WHERE user_id = $1 AND status = 'completed' AND completed_at IS NOT NULL
            AND added_at < completed_at - interval '1 year' LIMIT 1`, [userId]);
      return r.rowCount > 0;
    }
    case 'old_soul': {
      const r = await pool.query(
        `SELECT 1 FROM user_games ug JOIN game_meta gm ON gm.game_id = ug.igdb_id
          WHERE ug.user_id = $1 AND ug.status = 'completed' AND gm.release_year < 1985 LIMIT 1`, [userId]);
      return r.rowCount > 0;
    }
    case 'console_wars': {
      const r = (await pool.query(
        `SELECT bool_or(gm.platform_ids && ARRAY[18,99,19,58,4,33,22,24]) AS nintendo,
                bool_or(gm.platform_ids && ARRAY[29,64,35,78,30,32,23,84]) AS sega
           FROM user_games ug JOIN game_meta gm ON gm.game_id = ug.igdb_id
          WHERE ug.user_id = $1 AND ug.status = 'completed'`, [userId])).rows[0];
      return Boolean(r?.nintendo && r?.sega);
    }
    case 'dressed_up':
      return (await pool.query(
        `SELECT 1 FROM users WHERE id = $1 AND badge IS NOT NULL AND coalesce(frame, 'none') <> 'none' AND coalesce(profile_bg, 'none') <> 'none'`,
        [userId])).rowCount > 0;
    case 'triple_threat':
      return (await pool.query(
        `SELECT 1 FROM user_games WHERE user_id = $1 AND status = 'completed'
            AND array_length(string_to_array(completed_on, chr(10)), 1) >= 3 LIMIT 1`, [userId])).rowCount > 0;
    case 'same_day':
      return (await pool.query(
        `SELECT 1 FROM user_games WHERE user_id = $1 AND status = 'completed' AND completed_at IS NOT NULL AND added_at IS NOT NULL
            AND completed_at > added_at AND completed_at::date = added_at::date LIMIT 1`, [userId])).rowCount > 0;
    case 'region_hunter':
      return (await pool.query(
        `SELECT 1 FROM user_collection WHERE user_id = $1 AND region IS NOT NULL AND region <> ''
          GROUP BY user_id HAVING count(DISTINCT lower(region)) >= 3`, [userId])).rowCount > 0;
    case 'full_list':
      return (await pool.query(
        `SELECT 1 FROM user_lists l WHERE l.user_id = $1 AND l.public
            AND (SELECT count(*) FROM user_list_items i WHERE i.list_id = l.id) >= 25 LIMIT 1`, [userId])).rowCount > 0;
    case 'polyglot':
      return (await pool.query(
        `SELECT 1 FROM user_games ug JOIN ru_translations t ON t.game_id = ug.igdb_id
          WHERE ug.user_id = $1 AND (ug.status IS NOT NULL OR ug.favorite)
          GROUP BY ug.user_id HAVING count(DISTINCT lower(t.studio)) >= 3`, [userId])).rowCount > 0;
    case 'chatterbox':
      return (await pool.query(
        `SELECT 1 FROM game_comments WHERE user_id = $1
          GROUP BY created_at::date HAVING count(*) >= 10 LIMIT 1`, [userId])).rowCount > 0;
    case 'blackout':
      return (await pool.query('SELECT 1 FROM bingo_progress WHERE user_id = $1 AND lines >= 12 LIMIT 1', [userId])).rowCount > 0;
    default:
      return false;
  }
}

export async function pointsOf(userId) {
  const r = await pool.query('SELECT sp, level FROM user_points WHERE user_id = $1', [userId]);
  return r.rows[0] ?? { sp: 0, level: 1 };
}

async function addEvent(userId, code, tier, sp) {
  const r = await pool.query(
    `INSERT INTO achievement_events (user_id, code, tier, sp) VALUES ($1, $2, $3, $4)
     ON CONFLICT DO NOTHING RETURNING id`, [userId, code, tier, sp]);
  return r.rowCount > 0;
}

// Looks for newly reached tiers, records them, pays out SP, raises notifications. Safe to call often.
export async function evaluate(userId) {
  const u = (await pool.query('SELECT ach_initialized FROM users WHERE id = $1', [userId])).rows[0];
  if (!u) return [];
  const m = await metricsOf(userId);
  const have = new Set((await pool.query('SELECT code, tier FROM achievement_events WHERE user_id = $1', [userId]))
    .rows.map((r) => `${r.code}:${r.tier}`));
  const fresh = [];
  for (const c of CATEGORIES) {
    for (let i = 0; i < c.tiers.length; i++) {
      if ((m[c.tiers[i].metric] ?? 0) >= c.tiers[i].goal && !have.has(`${c.code}:${i + 1}`)) {
        if (await addEvent(userId, c.code, i + 1, TIER_SP[i])) fresh.push({ code: c.code, tier: i + 1, sp: TIER_SP[i] });
      }
    }
  }
  for (const code of SECRETS) {
    if (MANUAL_SECRETS.has(code) || have.has(`${code}:1`)) continue;
    if (await secretUnlocked(userId, code) && await addEvent(userId, code, 1, SECRET_SP)) {
      fresh.push({ code, tier: 1, sp: SECRET_SP });
    }
  }
  for (const e of await challengeFresh(userId, have).catch(() => [])) {
    if (await addEvent(userId, e.code, e.tier, e.sp)) fresh.push(e);
  }
  if (!fresh.length) {
    if (!u.ach_initialized) await pool.query('UPDATE users SET ach_initialized = true WHERE id = $1', [userId]);
    return [];
  }
  await rebuildPoints(userId, u.ach_initialized ? fresh : null);
  if (!u.ach_initialized) await pool.query('UPDATE users SET ach_initialized = true WHERE id = $1', [userId]);
  return u.ach_initialized ? fresh : [];
}

/**
 * Extra profile SP that is not an achievement (the season pass past level 30). Gives bonuses 1..[upTo] of
 * [source] once each; returns how many were new.
 */
export async function addSpBonus(userId, source, upTo, sp) {
  let added = 0;
  for (let i = 1; i <= upTo; i++) {
    const r = await pool.query(
      'INSERT INTO sp_bonus (user_id, source, idx, sp) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING', [userId, source, i, sp]);
    added += r.rowCount;
  }
  if (added) await rebuildPoints(userId, []);
  return added;
}

/** One SP bonus with its own index (a New Year calendar door). Returns true if it was new. */
export async function addSpBonusAt(userId, source, idx, sp) {
  const r = await pool.query('INSERT INTO sp_bonus (user_id, source, idx, sp) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING', [userId, source, idx, sp]);
  if (r.rowCount) await rebuildPoints(userId, []);
  return r.rowCount > 0;
}

async function rebuildPoints(userId, announceList) {
  const before = (await pointsOf(userId)).level;
  const sp = (await pool.query(
    `SELECT ((SELECT COALESCE(sum(sp), 0) FROM achievement_events WHERE user_id = $1)
          + (SELECT COALESCE(sum(sp), 0) FROM sp_bonus WHERE user_id = $1))::int AS sp`, [userId])).rows[0].sp;
  const level = levelFor(sp);
  await pool.query(
    `INSERT INTO user_points (user_id, sp, level) VALUES ($1, $2, $3)
     ON CONFLICT (user_id) DO UPDATE SET sp = EXCLUDED.sp, level = EXCLUDED.level, updated_at = now()`,
    [userId, sp, level]);
  if (announceList) {
    for (const e of announceList) {
      await notify(userId, 'achievement', { code: e.code, tier: e.tier, sp: e.sp, ...(e.title ? { title: e.title, emoji: e.emoji } : {}) });
    }
    if (level > before) await notify(userId, 'level_up', { level });
  }
}

export async function grantSecret(userId, code) {
  if (!MANUAL_SECRETS.has(code)) return false;
  const u = (await pool.query('SELECT ach_initialized FROM users WHERE id = $1', [userId])).rows[0];
  if (!u) return false;
  if (await addEvent(userId, code, 1, SECRET_SP)) await rebuildPoints(userId, [{ code, tier: 1, sp: SECRET_SP }]);
  return true;
}

// Fire and forget: used after actions that may unlock something.
export function evaluateLater(userId) {
  evaluate(userId).catch((e) => app.log.warn({ err: e.message }, 'achievement evaluation failed'));
}

// ---------- achievements screen ----------
async function rarityMap() {
  const total = (await pool.query('SELECT count(*)::int AS n FROM users WHERE banned_at IS NULL')).rows[0].n || 1;
  const rows = (await pool.query('SELECT code, count(DISTINCT user_id)::int AS n FROM achievement_events GROUP BY code')).rows;
  return new Map(rows.map((r) => [r.code, Math.round((r.n / total) * 1000) / 10]));
}

export async function achievementsOf(userId) {
  await evaluate(userId);
  const m = await metricsOf(userId);
  const events = (await pool.query('SELECT code, tier, sp, created_at FROM achievement_events WHERE user_id = $1', [userId])).rows;
  const byCode = new Map();
  for (const e of events) {
    if (!byCode.has(e.code)) byCode.set(e.code, new Map());
    byCode.get(e.code).set(e.tier, e);
  }
  const rarity = await rarityMap();
  const featured = (await pool.query('SELECT featured_achievements AS f FROM users WHERE id = $1', [userId])).rows[0]?.f ?? [];
  const items = [];
  for (const c of CATEGORIES) {
    const got = byCode.get(c.code) ?? new Map();
    const tiers = c.tiers.map((t, i) => ({
      tier: i + 1, goal: t.goal, sp: TIER_SP[i], unlockedAt: got.get(i + 1)?.created_at ?? null,
    }));
    const unlocked = [...got.keys()];
    const current = unlocked.length ? Math.max(...unlocked) : 0;
    const nextIdx = c.tiers.findIndex((_, i) => !got.has(i + 1));
    const next = nextIdx === -1 ? c.tiers[c.tiers.length - 1] : c.tiers[nextIdx];
    items.push({
      code: c.code, category: c.code, secret: false, hidden: false, tier: current, tiers,
      progress: Math.min(m[next.metric] ?? 0, next.goal), goal: next.goal, maxed: nextIdx === -1,
      earnedSp: [...got.values()].reduce((a, e) => a + e.sp, 0),
      unlockedAt: current ? got.get(current).created_at : null,
      rarity: rarity.get(c.code) ?? 0, featured: featured.includes(c.code), season: null,
    });
  }
  for (const code of SECRETS) {
    const e = byCode.get(code)?.get(1);
    items.push({
      code, category: 'secret', secret: true, hidden: !e, tier: e ? 1 : 0,
      tiers: e ? [{ tier: 1, goal: 1, sp: SECRET_SP, unlockedAt: e.created_at }] : [],
      progress: e ? 1 : 0, goal: 1, maxed: Boolean(e), earnedSp: e ? SECRET_SP : 0, unlockedAt: e?.created_at ?? null,
      rarity: rarity.get(code) ?? 0, featured: featured.includes(code), season: null,
    });
  }
  items.push(...await challengeItems(userId, byCode, rarity, featured).catch(() => []));
  const pts = await pointsOf(userId);
  const level = pts.level;
  return {
    sp: pts.sp, level, levelFrom: levelFloor(level), levelTo: levelFloor(level + 1),
    stats: m, items, featured, seasonal: [],
  };
}

app.get('/v1/me/achievements', { preHandler: authenticate }, async (req) => achievementsOf(req.userId));

app.put('/v1/me/featured', { preHandler: authenticate }, async (req) => {
  const codes = Array.isArray(req.body?.codes) ? [...new Set(req.body.codes.map(String))].slice(0, 3) : null;
  if (!codes) throw httpError(400, 'invalid_codes');
  const ok = (await pool.query(
    'SELECT DISTINCT code FROM achievement_events WHERE user_id = $1 AND code = ANY($2)', [req.userId, codes])).rows.map((r) => r.code);
  const clean = codes.filter((c) => ok.includes(c));
  await pool.query('UPDATE users SET featured_achievements = $2 WHERE id = $1', [req.userId, clean]);
  return { featured: clean };
});

// ---------- notifications ----------
app.get('/v1/notifications', { preHandler: authenticate }, async (req) => {
  const offset = intParam(req.query?.offset, 0, 2000);
  const r = await pool.query(
    "SELECT id, kind, payload, read_at, created_at FROM notifications WHERE user_id = $1 AND kind NOT LIKE 'media\\_%' ORDER BY id DESC LIMIT 40 OFFSET $2",
    [req.userId, offset]);
  const unread = (await pool.query("SELECT count(*)::int AS n FROM notifications WHERE user_id = $1 AND read_at IS NULL AND kind NOT LIKE 'media\\_%'", [req.userId])).rows[0].n;
  return {
    unread,
    items: r.rows.map((n) => ({ id: Number(n.id), kind: n.kind, payload: n.payload, read: Boolean(n.read_at), createdAt: n.created_at })),
  };
});

app.get('/v1/notifications/count', { preHandler: authenticate }, async (req) => {
  const r = await pool.query(
    `SELECT count(*)::int AS unread, COALESCE(max(id), 0) AS last,
            COALESCE(max(id) FILTER (WHERE kind IN ('achievement','level_up')), 0) AS last_ach
       FROM notifications WHERE user_id = $1 AND read_at IS NULL AND kind NOT LIKE 'media\\_%'`, [req.userId]);
  const msg = (await pool.query('SELECT count(*)::int AS n FROM messages WHERE recipient = $1 AND read_at IS NULL AND NOT hidden', [req.userId])).rows[0].n;
  return { unread: r.rows[0].unread, lastId: Number(r.rows[0].last), lastAchievementId: Number(r.rows[0].last_ach), messages: msg };
});

app.post('/v1/notifications/read', { preHandler: authenticate }, async (req) => {
  const ids = Array.isArray(req.body?.ids) ? req.body.ids.map(Number).filter(Number.isInteger).slice(0, 200) : null;
  if (ids) {
    await pool.query('UPDATE notifications SET read_at = now() WHERE user_id = $1 AND read_at IS NULL AND id = ANY($2)', [req.userId, ids]);
  } else {
    await pool.query('UPDATE notifications SET read_at = now() WHERE user_id = $1 AND read_at IS NULL', [req.userId]);
  }
  return { ok: true };
});

// clear the list: one notification, or every one already read
app.delete('/v1/notifications/:id', { preHandler: authenticate }, async (req) => {
  await pool.query('DELETE FROM notifications WHERE user_id = $1 AND id = $2', [req.userId, Number(req.params.id) || 0]);
  return { ok: true };
});
app.delete('/v1/notifications', { preHandler: authenticate }, async (req) => {
  const r = await pool.query('DELETE FROM notifications WHERE user_id = $1 AND read_at IS NOT NULL', [req.userId]);
  return { ok: true, removed: r.rowCount };
});

// ---------- personal statistics ----------
const PERIOD_DAYS = { day: 1, week: 7, month: 30, year: 365 };

app.get('/v1/me/stats', { preHandler: authenticate }, async (req) => {
  const period = Object.hasOwn(PERIOD_DAYS, String(req.query?.period)) ? req.query.period : 'week';
  const back = PERIOD_DAYS[period] - 1;
  const uid = req.userId;
  const tz = req.tz;
  const from = `(((date_trunc('day', (now() AT TIME ZONE 'UTC') + make_interval(mins => $2))
                   - make_interval(days => $3)) - make_interval(mins => $2)) AT TIME ZONE 'UTC')`;
  const p = [uid, tz, back];
  const one = async (sql) => (await pool.query(sql, p)).rows[0].n;
  const w = {
    added: await one(`SELECT count(*)::int AS n FROM user_games WHERE user_id = $1 AND (status IS NOT NULL OR favorite) AND added_at >= ${from}`),
    completed: await one(`SELECT count(*)::int AS n FROM user_games WHERE user_id = $1 AND status = 'completed' AND completed_at >= ${from}`),
    rated: await one(`SELECT count(*)::int AS n FROM user_games WHERE user_id = $1 AND rating IS NOT NULL AND rated_at >= ${from}`),
    comments: await one(`SELECT count(*)::int AS n FROM game_comments WHERE user_id = $1 AND created_at >= ${from}`),
    likes: await one(`SELECT count(*)::int AS n FROM comment_likes l JOIN game_comments c ON c.id = l.comment_id
                       WHERE c.user_id = $1 AND l.user_id <> $1 AND l.created_at >= ${from}`),
    friends: await one(`SELECT count(*)::int AS n FROM friendships WHERE status = 'accepted' AND $1 IN (requester, addressee) AND created_at >= ${from}`),
    sp: await one(`SELECT COALESCE(sum(sp), 0)::int AS n FROM achievement_events WHERE user_id = $1 AND created_at >= ${from}`),
    activeDays: await one(`SELECT count(*)::int AS n FROM activity_days WHERE user_id = $1 AND day >= (${from} + make_interval(mins => $2))::date`),
  };
  const bucket = period === 'day' ? 'hour' : period === 'year' ? 'month' : 'day';
  const series = (await pool.query(
    `SELECT to_char(date_trunc('${bucket}', t + make_interval(mins => $2)), 'YYYY-MM-DD"T"HH24:MI') AS at, count(*)::int AS n
       FROM (
         SELECT (added_at AT TIME ZONE 'UTC') AS t FROM user_games WHERE user_id = $1 AND (status IS NOT NULL OR favorite) AND added_at >= ${from}
         UNION ALL SELECT (completed_at AT TIME ZONE 'UTC') FROM user_games WHERE user_id = $1 AND status = 'completed' AND completed_at >= ${from}
         UNION ALL SELECT (rated_at AT TIME ZONE 'UTC') FROM user_games WHERE user_id = $1 AND rating IS NOT NULL AND rated_at >= ${from}
         UNION ALL SELECT (created_at AT TIME ZONE 'UTC') FROM game_comments WHERE user_id = $1 AND created_at >= ${from}
       ) x GROUP BY 1 ORDER BY 1`, p)).rows;
  const byStatus = (await pool.query(
    `SELECT status, count(*)::int AS n FROM user_games WHERE user_id = $1 AND status IS NOT NULL GROUP BY status`, [uid])).rows;
  const all = await metricsOf(uid);
  const pts = await pointsOf(uid);
  const avg = (await pool.query('SELECT avg(rating)::float AS a FROM user_games WHERE user_id = $1 AND rating IS NOT NULL', [uid])).rows[0].a;
  return {
    period, window: w, series: series.map((s) => ({ at: s.at, count: s.n })),
    byStatus: Object.fromEntries(byStatus.map((s) => [s.status, s.n])),
    total: { library: all.library, completed: all.completed, rated: all.rated, comments: all.comments, friends: all.friends, streak: all.streak },
    avgRating: avg ? Math.round(avg * 10) / 10 : null, sp: pts.sp, level: pts.level,
  };
});

export { UUID_RE };
