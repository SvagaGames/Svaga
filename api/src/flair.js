// 1.1: seasonal retro bingo, profile frames and backgrounds, "come back to your game" reminders.
import crypto from 'node:crypto';
import { app, pool, httpError, authenticate, notify } from './core.js';
import { evaluateLater } from './achievements.js';
import { passSeasonOf, nextPassSeason } from './season.js';
import { dropsSoFar } from './drops.js';
import { holidayCos, holidayStats } from './holiday.js';

// =====================================================================
// Retro bingo: a 5x5 card per season, the same for everyone. The centre is free.
// Seasons are the same as the season pass: the first one (winter) opens on 1 December 2026.
// Progress counts only what was done during the season.
// =====================================================================

const P = {
  nes: [18, 99], snes: [19, 58], md: [29], gb: [33, 22], gba: [24], ps1: [7], n64: [4], arcade: [52],
  sega: [29, 64, 35, 78, 30, 32, 23, 84], handheld: [33, 22, 24, 20, 38, 35, 119, 57],
};

// Each task: id, title (ru/en), emoji, goal, and the SQL that counts it between $2 (start) and $3 (end).
const done = (extra) => `SELECT count(*)::int AS n FROM user_games ug LEFT JOIN game_meta gm ON gm.game_id = ug.igdb_id
  WHERE ug.user_id = $1 AND ug.status = 'completed' AND ug.completed_at >= $2 AND ug.completed_at < $3 ${extra}`;
const onPlatforms = (ids) => `AND gm.platform_ids && ARRAY[${ids.join(',')}]::int[]`;

function taskPool(seed) {
  const pick = (arr, k) => arr[seed.readUInt8(k) % arr.length];
  const year = pick([1986, 1987, 1988, 1989, 1990, 1991, 1992, 1993, 1994, 1995, 1996, 1997, 1998, 1999], 7);
  const letter = pick(['S', 'M', 'D', 'C', 'B', 'T', 'F', 'P', 'R', 'G', 'K'], 8);
  const series = [
    ['mario', 'Mario', '🍄'], ['sonic', 'Sonic', '🦔'], ['zelda', 'Zelda', '🗡️'], ['mega man', 'Mega Man', '🤖'],
    ['castlevania', 'Castlevania', '🦇'], ['final fantasy', 'Final Fantasy', '🔮'], ['street fighter', 'Street Fighter', '🥋'],
    ['mortal kombat', 'Mortal Kombat', '🐉'], ['kirby', 'Kirby', '🌸'], ['metroid', 'Metroid', '🪐'],
    ['donkey kong', 'Donkey Kong', '🦍'], ['resident evil', 'Resident Evil', '🧟'], ['contra', 'Contra', '🔫'], ['pokemon|pokémon', 'Pokémon', '⚡'],
  ];
  const s1 = series[seed.readUInt8(9) % series.length];
  let s2 = series[seed.readUInt8(10) % series.length];
  if (s2 === s1) s2 = series[(seed.readUInt8(10) + 1) % series.length];
  // the franchise from IGDB, or the name itself when IGDB has no franchise for the game
  const tag = (pat) => `AND (EXISTS (SELECT 1 FROM unnest(coalesce(gm.tags, '{}')) t WHERE t ~* '${pat}') OR coalesce(gm.name, '') ~* '${pat}')`;
  return [
    { id: 'done1', ru: 'Пройди любую игру', en: 'Complete any game', emoji: '🏁', goal: 1, sql: done('') },
    { id: 'done5', ru: 'Пройди 5 игр', en: 'Complete 5 games', emoji: '🏆', goal: 5, sql: done('') },
    { id: 'nes', ru: 'Пройди игру на NES / Денди', en: 'Complete a NES game', emoji: '🎮', goal: 1, sql: done(onPlatforms(P.nes)) },
    { id: 'snes', ru: 'Пройди игру на SNES', en: 'Complete a SNES game', emoji: '🕹️', goal: 1, sql: done(onPlatforms(P.snes)) },
    { id: 'md', ru: 'Пройди игру на Sega Mega Drive', en: 'Complete a Mega Drive game', emoji: '💿', goal: 1, sql: done(onPlatforms(P.md)) },
    { id: 'gb', ru: 'Пройди игру на Game Boy', en: 'Complete a Game Boy game', emoji: '🔋', goal: 1, sql: done(onPlatforms([...P.gb, ...P.gba])) },
    { id: 'ps1', ru: 'Пройди игру на PlayStation', en: 'Complete a PlayStation game', emoji: '💽', goal: 1, sql: done(onPlatforms(P.ps1)) },
    { id: 'n64', ru: 'Пройди игру на Nintendo 64', en: 'Complete an N64 game', emoji: '🎯', goal: 1, sql: done(onPlatforms(P.n64)) },
    { id: 'hand', ru: 'Пройди 2 портативные игры', en: 'Complete 2 handheld games', emoji: '📟', goal: 2, sql: done(onPlatforms(P.handheld)) },
    { id: 'sega2', ru: 'Пройди 2 игры Sega', en: 'Complete 2 Sega games', emoji: '🌀', goal: 2, sql: done(onPlatforms(P.sega)) },
    { id: 'old', ru: 'Пройди игру старше 1990 года', en: 'Complete a game from before 1990', emoji: '📼', goal: 1, sql: done('AND gm.release_year < 1990') },
    { id: 'n90', ru: 'Пройди 3 игры 90-х', en: 'Complete 3 games from the 90s', emoji: '📺', goal: 3, sql: done('AND gm.release_year BETWEEN 1990 AND 1999') },
    { id: 'year', ru: `Пройди игру ${year} года`, en: `Complete a game from ${year}`, emoji: '📅', goal: 1, sql: done(`AND gm.release_year = ${year}`) },
    { id: 'letter', ru: `Пройди игру на букву ${letter}`, en: `Complete a game starting with ${letter}`, emoji: '🔤', goal: 1, sql: done(`AND upper(left(regexp_replace(coalesce(gm.name, ''), '^(the|a) ', '', 'i'), 1)) = '${letter}'`) },
    { id: 's1', ru: `Пройди игру серии ${s1[1]}`, en: `Complete a ${s1[1]} game`, emoji: s1[2], goal: 1, sql: done(tag(s1[0])) },
    { id: 's2', ru: `Пройди игру серии ${s2[1]}`, en: `Complete a ${s2[1]} game`, emoji: s2[2], goal: 1, sql: done(tag(s2[0])) },
    // (the id stays "backlog" so the card keeps its layout; the old "shelved for over a year" could not be done in a new app)
    { id: 'backlog', ru: 'Пройди игру, которая ждала в библиотеке больше недели', en: 'Complete a game that waited in your library for over a week', emoji: '🕸️', goal: 1,
      sql: done("AND ug.added_at < ug.completed_at - interval '7 days'") },
    { id: 'rate', ru: 'Поставь 5 оценок', en: 'Rate 5 games', emoji: '⭐', goal: 5,
      sql: 'SELECT count(*)::int AS n FROM user_games WHERE user_id = $1 AND rated_at >= $2 AND rated_at < $3' },
    { id: 'add', ru: 'Добавь 10 игр в библиотеку', en: 'Add 10 games to your library', emoji: '📚', goal: 10,
      sql: 'SELECT count(*)::int AS n FROM user_games WHERE user_id = $1 AND added_at >= $2 AND added_at < $3' },
    { id: 'shelf', ru: 'Поставь игру на полку коллекции', en: 'Add a copy to your collection', emoji: '📦', goal: 1,
      sql: 'SELECT count(*)::int AS n FROM user_collection WHERE user_id = $1 AND created_at >= $2 AND created_at < $3' },
    { id: 'quiz3', ru: 'Разгадай 3 викторины дня', en: 'Solve 3 daily quizzes', emoji: '🧩', goal: 3,
      sql: 'SELECT count(*)::int AS n FROM quiz_results WHERE user_id = $1 AND solved AND day >= $2::date AND day < $3::date' },
    { id: 'quiz10', ru: 'Разгадай 10 викторин дня', en: 'Solve 10 daily quizzes', emoji: '🧠', goal: 10,
      sql: 'SELECT count(*)::int AS n FROM quiz_results WHERE user_id = $1 AND solved AND day >= $2::date AND day < $3::date' },
    { id: 'comment', ru: 'Напиши 3 отзыва об играх', en: 'Write 3 game reviews', emoji: '💬', goal: 3,
      sql: 'SELECT count(*)::int AS n FROM game_comments WHERE user_id = $1 AND created_at >= $2 AND created_at < $3' },
    { id: 'list', ru: 'Собери подборку из 5 игр', en: 'Make a list of 5 games', emoji: '📝', goal: 1,
      sql: `SELECT count(*)::int AS n FROM user_lists l WHERE l.user_id = $1 AND l.updated_at >= $2 AND l.updated_at < $3
              AND (SELECT count(*) FROM user_list_items i WHERE i.list_id = l.id) >= 5` },
    { id: 'friend', ru: 'Добавь друга', en: 'Make a friend', emoji: '🤝', goal: 1,
      sql: `SELECT count(*)::int AS n FROM friendships WHERE status = 'accepted' AND (requester = $1 OR addressee = $1)
              AND coalesce(accepted_at, created_at) >= $2 AND coalesce(accepted_at, created_at) < $3` },
    // instead of "Play in Svaga Emulator" (not released yet): three tasks done inside Archive
    { id: 'old20', ru: 'Добавь в библиотеку игру старше 20 лет', en: 'Add a game over 20 years old to your library', emoji: '🗝️', goal: 1,
      sql: `SELECT count(*)::int AS n FROM user_games ug JOIN game_meta gm ON gm.game_id = ug.igdb_id
              WHERE ug.user_id = $1 AND ug.added_at >= $2 AND ug.added_at < $3
                AND gm.release_year <= extract(year FROM $2::timestamptz)::int - 20` },
    // (the id stays "newplat" so the card keeps its layout; "a platform missing from your collection" was too hard)
    { id: 'newplat', ru: 'Пройди ретро-игру (до 2000 года) и поставь ей оценку', en: 'Complete a retro game (before 2000) and rate it', emoji: '🏅', goal: 1,
      sql: done('AND gm.release_year < 2000 AND ug.rating IS NOT NULL') },
    { id: 'classic', ru: 'Поставь оценку классике до 2000 года', en: 'Rate a classic from before 2000', emoji: '🏛️', goal: 1,
      sql: `SELECT count(*)::int AS n FROM user_games ug JOIN game_meta gm ON gm.game_id = ug.igdb_id
              WHERE ug.user_id = $1 AND ug.rated_at >= $2 AND ug.rated_at < $3 AND gm.release_year < 2000` },
  ];
}

/** The current season: a calendar quarter. */
export function seasonOf(d = new Date()) {
  const q = Math.floor(d.getUTCMonth() / 3);
  const y = d.getUTCFullYear();
  return {
    key: `${y}Q${q + 1}`,
    start: new Date(Date.UTC(y, q * 3, 1)),
    end: new Date(Date.UTC(y, q * 3 + 3, 1)),
  };
}

// Spare tasks only for the Creator's swaps (easier or different versions). They are kept out of taskPool()
// so the card of a running season does not change when this list grows.
const SPARES = [
  { id: 'done3', ru: 'Пройди 3 игры', en: 'Complete 3 games', emoji: '🥉', goal: 3, sql: done('') },
  { id: 'arcade', ru: 'Пройди аркадную игру', en: 'Complete an arcade game', emoji: '🕹️', goal: 1, sql: done(onPlatforms(P.arcade)) },
  { id: 'rate3', ru: 'Поставь 3 оценки', en: 'Rate 3 games', emoji: '🌟', goal: 3,
    sql: 'SELECT count(*)::int AS n FROM user_games WHERE user_id = $1 AND rated_at >= $2 AND rated_at < $3' },
  { id: 'add5', ru: 'Добавь 5 игр в библиотеку', en: 'Add 5 games to your library', emoji: '📗', goal: 5,
    sql: 'SELECT count(*)::int AS n FROM user_games WHERE user_id = $1 AND added_at >= $2 AND added_at < $3' },
  { id: 'comment1', ru: 'Напиши отзыв об игре', en: 'Write a game review', emoji: '🗨️', goal: 1,
    sql: 'SELECT count(*)::int AS n FROM game_comments WHERE user_id = $1 AND created_at >= $2 AND created_at < $3' },
  { id: 'quiz5', ru: 'Разгадай 5 викторин дня', en: 'Solve 5 daily quizzes', emoji: '🧩', goal: 5,
    sql: 'SELECT count(*)::int AS n FROM quiz_results WHERE user_id = $1 AND solved AND day >= $2::date AND day < $3::date' },
  { id: 'playing', ru: 'Отметь 3 игры как «Играю»', en: 'Mark 3 games as Playing', emoji: '▶️', goal: 3,
    sql: "SELECT count(*)::int AS n FROM user_games WHERE user_id = $1 AND status = 'playing' AND updated_at >= $2 AND updated_at < $3" },
];

/** The season's task pool in a fixed order: the first 24 go on the card, the rest are spares for swaps. */
function orderedPool(season) {
  const seed = crypto.createHash('sha256').update(`svaga-bingo-${season.key}`).digest();
  const tp = taskPool(seed);
  const sorted = tp.map((t, i) => ({ t, k: crypto.createHash('sha256').update(`${season.key}-${t.id}-${i}`).digest().readUInt32BE(0) }))
    .sort((a, b) => a.k - b.k).map((x) => x.t);
  return [...sorted, ...SPARES.filter((x) => !sorted.some((t) => t.id === x.id))];
}

// the Creator's swaps for the current season (task -> spare task), re-read every few minutes
let swapCache = { key: null, map: new Map(), exp: 0 };
async function swapsOf(season) {
  if (swapCache.key === season.key && swapCache.exp > Date.now()) return swapCache.map;
  const rows = (await pool.query('SELECT task_id, with_id FROM bingo_swaps WHERE season = $1', [season.key]).catch(() => ({ rows: [] }))).rows;
  swapCache = { key: season.key, map: new Map(rows.map((r) => [r.task_id, r.with_id])), exp: Date.now() + 5 * 60 * 1000 };
  return swapCache.map;
}

/** 24 tasks for the season in a fixed order; the same card for every player. */
function cardOf(season, swaps = new Map()) {
  const all = orderedPool(season);
  const byId = new Map(all.map((t) => [t.id, t]));
  const tasks = all.slice(0, 24).map((t) => byId.get(swaps.get(t.id)) ?? t);
  return [...tasks.slice(0, 12), { id: 'free', ru: 'Свободная клетка', en: 'Free space', emoji: '🦊', goal: 0, sql: null }, ...tasks.slice(12)];
}

const LINES = [
  ...[0, 1, 2, 3, 4].map((r) => [0, 1, 2, 3, 4].map((c) => r * 5 + c)),
  ...[0, 1, 2, 3, 4].map((c) => [0, 1, 2, 3, 4].map((r) => r * 5 + c)),
  [0, 6, 12, 18, 24], [4, 8, 12, 16, 20],
];

const bingoCache = new Map();

/** Fills the player's card for the current season and stores how many lines are closed. */
export async function bingoOf(userId, { fresh = false } = {}) {
  const season = passSeasonOf();
  if (!season.started) {
    return { started: false, season: season.key, startsAt: season.start, endsAt: season.end, cells: [], lines: [], linesTotal: LINES.length, full: false, next: nextPassSeason(season) };
  }
  const hit = bingoCache.get(userId);
  if (!fresh && hit && hit.key === season.key && hit.exp > Date.now()) return hit.v;
  const card = cardOf(season, await swapsOf(season));
  const cells = [];
  for (const t of card) {
    if (!t.sql) { cells.push({ id: t.id, ru: t.ru, en: t.en, emoji: t.emoji, goal: 0, progress: 0, done: true }); continue; }
    const n = (await pool.query(t.sql, [userId, season.start, season.end]).catch(() => ({ rows: [{ n: 0 }] }))).rows[0].n;
    cells.push({ id: t.id, ru: t.ru, en: t.en, emoji: t.emoji, goal: t.goal, progress: Math.min(n, t.goal), done: n >= t.goal });
  }
  const closed = LINES.map((l, i) => (l.every((c) => cells[c].done) ? i : -1)).filter((i) => i >= 0);
  const prev = (await pool.query('SELECT lines FROM bingo_progress WHERE user_id = $1 AND season = $2', [userId, season.key])).rows[0];
  await pool.query(
    `INSERT INTO bingo_progress (user_id, season, lines, cells, done_ids, progress, updated_at) VALUES ($1, $2, $3, $4, $5, $6, now())
     ON CONFLICT (user_id, season) DO UPDATE SET lines = GREATEST(bingo_progress.lines, EXCLUDED.lines), cells = EXCLUDED.cells,
       done_ids = EXCLUDED.done_ids, progress = EXCLUDED.progress, updated_at = now()`,
    [userId, season.key, closed.length, cells.filter((c) => c.done).length,
      cells.filter((c) => c.done && c.goal).map((c) => c.id),
      JSON.stringify(Object.fromEntries(cells.filter((c) => c.goal).map((c) => [c.id, Math.round((c.progress / c.goal) * 100) / 100])))]);
  if (closed.length > (prev?.lines ?? 0)) evaluateLater(userId);
  if (prev && closed.length > prev.lines) {
    await notify(userId, closed.length === LINES.length ? 'bingo_full' : 'bingo_line', { lines: closed.length, total: LINES.length }).catch(() => {});
  }
  const v = {
    started: true, season: season.key, startsAt: season.start, endsAt: season.end,
    cells, lines: closed, linesTotal: LINES.length, full: closed.length === LINES.length, next: nextPassSeason(season),
  };
  bingoCache.set(userId, { key: season.key, v, exp: Date.now() + 60 * 1000 });
  return v;
}

/** Lines closed over all seasons (each season counts its best). For achievements and frames. */
export async function bingoTotals(userId) {
  const r = await pool.query(
    'SELECT coalesce(sum(lines), 0)::int AS lines, count(*) FILTER (WHERE lines >= 12)::int AS full FROM bingo_progress WHERE user_id = $1', [userId]);
  return r.rows[0];
}

app.get('/v1/bingo', { preHandler: authenticate }, async (req) => bingoOf(req.userId, { fresh: req.query?.fresh === '1' }));

/** For the Creator: how the season's card goes — share of players who did each task, their average progress, spares. */
export async function bingoBalance() {
  const season = passSeasonOf();
  const swaps = await swapsOf(season);
  const card = cardOf(season, swaps).filter((t) => t.sql);
  const all = orderedPool(season);
  const onCard = new Set(card.map((t) => t.id));
  const rows = (await pool.query('SELECT done_ids, progress, lines FROM bingo_progress WHERE season = $1', [season.key])).rows;
  const players = rows.length;
  const tasks = card.map((t) => {
    const done = rows.filter((r) => (r.done_ids ?? []).includes(t.id)).length;
    const prog = rows.map((r) => Number(r.progress?.[t.id] ?? 0));
    const avg = prog.length ? prog.reduce((a, b) => a + b, 0) / prog.length : 0;
    const donePct = players ? Math.round((done / players) * 100) : 0;
    // too hard: almost nobody did it and few even started; too easy: nearly everyone did it
    const verdict = players < 5 ? 'few' : donePct < 5 && avg < 0.25 ? 'hard' : donePct > 80 ? 'easy' : 'ok';
    const base = [...swaps.entries()].find(([, w]) => w === t.id)?.[0] ?? null;
    return { id: t.id, ru: t.ru, en: t.en, emoji: t.emoji, goal: t.goal, done, donePct, avgPct: Math.round(avg * 100), verdict, swappedFrom: base };
  });
  const spares = all.filter((t) => !onCard.has(t.id)).map((t) => ({ id: t.id, ru: t.ru, en: t.en, emoji: t.emoji }));
  const lines = players ? Math.round((rows.reduce((a, r) => a + r.lines, 0) / players) * 10) / 10 : 0;
  return { season: season.key, players, avgLines: lines, fullCards: rows.filter((r) => r.lines >= LINES.length).length, tasks, spares };
}

/** Replaces a task of the current card with a spare one (or undoes a swap when withId is empty). */
export async function bingoSwap(taskId, withId) {
  const season = passSeasonOf();
  const all = orderedPool(season);
  const base = all.slice(0, 24).map((t) => t.id);
  const swaps = await swapsOf(season);
  // the task may be given by its current id (a spare already swapped in): find the original cell
  const original = base.includes(taskId) ? taskId : [...swaps.entries()].find(([, w]) => w === taskId)?.[0];
  if (!original) throw httpError(400, 'invalid_task');
  if (!withId) {
    await pool.query('DELETE FROM bingo_swaps WHERE season = $1 AND task_id = $2', [season.key, original]);
  } else {
    const used = new Set(cardOf(season, swaps).map((t) => t.id));
    if (!all.some((t) => t.id === withId) || used.has(withId) || base.includes(withId) && withId !== original) throw httpError(400, 'invalid_task');
    await pool.query(
      `INSERT INTO bingo_swaps (season, task_id, with_id) VALUES ($1, $2, $3)
       ON CONFLICT (season, task_id) DO UPDATE SET with_id = EXCLUDED.with_id, created_at = now()`, [season.key, original, withId]);
  }
  swapCache = { key: null, map: new Map(), exp: 0 };
  bingoCache.clear();
  return bingoBalance();
}

// =====================================================================
// Profile frames and backgrounds: earned, then picked in the profile; everyone sees them.
// =====================================================================

async function stats(userId) {
  const r = (await pool.query(
    `SELECT coalesce((SELECT level FROM user_points WHERE user_id = $1), 1) AS level,
            (SELECT count(*) FROM user_games WHERE user_id = $1 AND status = 'completed')::int AS completed,
            (SELECT count(*) FROM user_games WHERE user_id = $1 AND (status IS NOT NULL OR favorite))::int AS library,
            (SELECT count(DISTINCT code) FROM achievement_events WHERE user_id = $1)::int AS achievements,
            (SELECT count(*) FROM quiz_results WHERE user_id = $1 AND solved)::int AS quiz,
            (SELECT count(*) FROM user_collection WHERE user_id = $1)::int AS shelf,
            (SELECT role FROM users WHERE id = $1) AS role,
            (SELECT coalesce(max(level), 0) FROM season_progress WHERE user_id = $1)::int AS "seasonLevel",
            (SELECT (created_at < '2027-02-01')::int FROM users WHERE id = $1) AS early,
            (SELECT count(*) FROM user_lists WHERE user_id = $1)::int AS lists,
            (SELECT count(*) FROM users WHERE invited_by = $1 AND banned_at IS NULL)::int AS invites,
            ((SELECT count(*) FROM users WHERE invited_by = $1 AND banned_at IS NULL)
              + (SELECT (invited_by IS NOT NULL)::int FROM users WHERE id = $1))::int AS "inviteLinks"`, [userId])).rows[0];
  // the longest run of solved quizzes, day after day
  const days = (await pool.query('SELECT day FROM quiz_results WHERE user_id = $1 AND solved ORDER BY day', [userId])).rows
    .map((x) => Math.round(new Date(x.day).getTime() / 86400000));
  let best = 0;
  let run = 0;
  for (let i = 0; i < days.length; i++) {
    run = i > 0 && days[i] - days[i - 1] === 1 ? run + 1 : 1;
    best = Math.max(best, run);
  }
  const b = await bingoTotals(userId);
  // for the monthly drops: active days in total and in each month
  const act = (await pool.query(
    `SELECT to_char(day, 'YYYY-MM') AS m, count(*)::int AS n FROM activity_days WHERE user_id = $1 GROUP BY 1`, [userId])).rows;
  const monthDays = Object.fromEntries(act.map((x) => [x.m, x.n]));
  const activeDays = act.reduce((a, x) => a + x.n, 0);
  const h = await holidayStats(userId);
  return { ...r, ...h, streak: best, bingoLines: b.lines, bingoFull: b.full, creator: r.role === 'creator', activeDays, monthDays };
}

// kind of unlock -> the stat it reads
const FRAMES = [
  { code: 'none', need: null },
  { code: 'neon', need: ['level', 2] },
  { code: 'retro', need: ['library', 50] },
  { code: 'pixel', need: ['completed', 25] },
  { code: 'gold', need: ['level', 10] },
  { code: 'ice', need: ['achievements', 30] },
  { code: 'fire', need: ['streak', 7] },
  { code: 'rainbow', need: ['bingoFull', 1] },
  { code: 'legend', need: ['level', 25] },
  { code: 'season', need: ['seasonLevel', 15] },
  { code: 'champion', need: ['seasonLevel', 25] },
  { code: 'creator', need: ['creator', 1] },
];
const BACKGROUNDS = [
  { code: 'none', need: null },
  { code: 'night', need: ['level', 3] },
  { code: 'sunset', need: ['level', 8] },
  { code: 'cart', need: ['shelf', 10] },
  { code: 'grid', need: ['completed', 50] },
  { code: 'bingo', need: ['bingoLines', 1] },
  { code: 'stars', need: ['quiz', 30] },
  { code: 'aurora', need: ['level', 20] },
  { code: 'season', need: ['seasonLevel', 5] },
  { code: 'creator', need: ['creator', 1] },
];
// a small badge shown next to the nickname everywhere (comments, friends, leaderboards, feed)
const BADGES = [
  { code: 'none', need: null },
  { code: 'og', need: ['early', 1] },
  { code: 'fox', need: ['level', 5] },
  { code: 'collector', need: ['library', 100] },
  { code: 'finisher', need: ['completed', 50] },
  { code: 'brain', need: ['quiz', 50] },
  { code: 'flame', need: ['streak', 14] },
  { code: 'curator', need: ['lists', 5] },
  { code: 'star', need: ['achievements', 50] },
  { code: 'bingo', need: ['bingoFull', 1] },
  { code: 'spark', need: ['seasonLevel', 3] },
  { code: 'comet', need: ['seasonLevel', 10] },
  { code: 'crown', need: ['seasonLevel', 20] },
  { code: 'trophy', need: ['seasonLevel', 30] },
  { code: 'creator', need: ['creator', 1] },
  // "Invite a friend": joined by an invite or brought someone in; five friends brought in
  { code: 'friendly', need: ['inviteLinks', 1] },
  { code: 'party', need: ['invites', 5] },
];

const statValue = (s, key) => {
  if (key === 'creator') return s.creator ? 1 : 0;
  if (key.startsWith('monthDays:')) return Number(s.monthDays?.[key.slice(10)] ?? 0);
  return Number(s[key] ?? 0);
};
const itemsOf = (list, s) => list.map((x) => {
  const meta = x.meta ? { meta: x.meta } : {};
  if (!x.need) return { code: x.code, unlocked: true, kind: null, progress: 0, goal: 0, ...meta };
  const v = statValue(s, x.need[0]);
  // a "badge of the month" left behind stays locked once its month is over
  const kind = x.need[0].startsWith('monthDays:') ? 'monthDays' : x.need[0];
  return { code: x.code, unlocked: v >= x.need[1], kind, progress: Math.min(v, x.need[1]), goal: x.need[1], ...meta };
});

/** Built-in items plus every monthly drop so far (newest first), with what the app needs to draw them. */
const monthly = (kind) => dropsSoFar().reverse().map((d) => {
  const it = d[kind];
  return {
    code: it.code, need: it.need,
    meta: { ru: it.ru, en: it.en, style: it.style ?? null, colors: it.colors ?? null, emoji: it.emoji ?? null, month: d.key, onlyIn: it.onlyIn ?? null },
  };
});
// the New Year collection comes right after "none", then the monthly drops, then the built-in items
const framesNow = () => [...FRAMES.slice(0, 1), ...holidayCos('frames'), ...monthly('frame'), ...FRAMES.slice(1)];
const backgroundsNow = () => [...BACKGROUNDS.slice(0, 1), ...holidayCos('backgrounds'), ...monthly('background'), ...BACKGROUNDS.slice(1)];
const badgesNow = () => [...BADGES.slice(0, 1), ...holidayCos('badges'), ...monthly('badge'), ...BADGES.slice(1)];

app.get('/v1/me/cosmetics', { preHandler: authenticate }, async (req) => {
  const s = await stats(req.userId);
  const u = (await pool.query('SELECT frame, profile_bg, badge FROM users WHERE id = $1', [req.userId])).rows[0];
  return {
    frame: u?.frame ?? 'none', background: u?.profile_bg ?? 'none', badge: u?.badge ?? 'none',
    frames: itemsOf(framesNow(), s), backgrounds: itemsOf(backgroundsNow(), s), badges: itemsOf(badgesNow(), s),
  };
});

app.put('/v1/me/cosmetics', { preHandler: authenticate }, async (req) => {
  const s = await stats(req.userId);
  const want = req.body ?? {};
  const check = (list, code) => {
    const it = itemsOf(list, s).find((x) => x.code === code);
    if (!it) throw httpError(400, 'unknown_item');
    if (!it.unlocked) throw httpError(403, 'locked');
    return code;
  };
  if (typeof want.frame === 'string') await pool.query('UPDATE users SET frame = $2 WHERE id = $1', [req.userId, check(framesNow(), want.frame)]);
  if (typeof want.background === 'string') await pool.query('UPDATE users SET profile_bg = $2 WHERE id = $1', [req.userId, check(backgroundsNow(), want.background)]);
  if (typeof want.badge === 'string') {
    const b = check(badgesNow(), want.badge);
    await pool.query('UPDATE users SET badge = $2 WHERE id = $1', [req.userId, b === 'none' ? null : b]);
  }
  evaluateLater(req.userId);
  const u = (await pool.query('SELECT frame, profile_bg, badge FROM users WHERE id = $1', [req.userId])).rows[0];
  return { frame: u.frame ?? 'none', background: u.profile_bg ?? 'none', badge: u.badge ?? 'none' };
});

/** Equipped frame and background of a profile (for /v1/users/:id/profile). */
export async function flairOf(userId) {
  const u = (await pool.query('SELECT frame, profile_bg, badge FROM users WHERE id = $1', [userId])).rows[0];
  return { frame: u?.frame ?? 'none', background: u?.profile_bg ?? 'none', badge: u?.badge ?? null };
}

// =====================================================================
// "Come back to your game": a gentle push about a game in "Playing" untouched for two weeks.
// At most once a week per player, after 12:00 Moscow time; off in the settings.
// =====================================================================

export async function comebackReminders() {
  const msk = new Date(Date.now() + 3 * 3600 * 1000);
  if (msk.getUTCHours() < 12 || msk.getUTCHours() >= 21) return;
  const today = msk.toISOString().slice(0, 10);
  const st = (await pool.query("SELECT data FROM sync_state WHERE key = 'comeback'")).rows[0];
  if (st?.data?.day === today) return;
  await pool.query(
    `INSERT INTO sync_state (key, data, at) VALUES ('comeback', $1, now())
     ON CONFLICT (key) DO UPDATE SET data = EXCLUDED.data, at = now()`, [JSON.stringify({ day: today })]);
  const r = await pool.query(
    `SELECT DISTINCT ON (ug.user_id) ug.user_id, ug.igdb_id, coalesce(gm.name, cg.name) AS name,
            greatest(ug.updated_at, coalesce(p.last_played, ug.updated_at)) AS touched
       FROM user_games ug
       JOIN users u ON u.id = ug.user_id AND u.banned_at IS NULL AND u.notify_comeback
       LEFT JOIN user_playtime p ON p.user_id = ug.user_id AND p.igdb_id = ug.igdb_id
       LEFT JOIN game_meta gm ON gm.game_id = ug.igdb_id
       LEFT JOIN custom_games cg ON cg.id = ug.igdb_id
      WHERE ug.status = 'playing'
        AND greatest(ug.updated_at, coalesce(p.last_played, ug.updated_at)) < now() - interval '14 days'
        AND greatest(ug.updated_at, coalesce(p.last_played, ug.updated_at)) > now() - interval '180 days'
        AND NOT EXISTS (SELECT 1 FROM notifications n WHERE n.user_id = ug.user_id AND n.kind = 'comeback'
                         AND n.created_at > now() - interval '7 days')
      ORDER BY ug.user_id, touched DESC
      LIMIT 5000`);
  for (const x of r.rows) {
    if (!x.name) continue;
    const days = Math.floor((Date.now() - new Date(x.touched).getTime()) / 86400000);
    await notify(x.user_id, 'comeback', { gameId: x.igdb_id, name: x.name, days }).catch(() => {});
  }
}

export function startFlairJobs() {
  setTimeout(() => comebackReminders().catch(() => {}), 5 * 60 * 1000).unref();
  setInterval(() => comebackReminders().catch(() => {}), 30 * 60 * 1000).unref();
}

