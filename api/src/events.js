// Prediction events: The Game Awards (awards) and Summer Game Fest (show, questions with options).
// Players pick one nominee per category before the lock; the Creator enters the winners during the ceremony;
// points, accuracy, the leaderboard and the event achievements follow from that.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { app, pool, httpError, authenticate, requireCreator, avatarVersion, NAME_SQL, UUID_RE, touchActivity, notify } from './core.js';
import { igdbQuery, catalogConfigured } from './catalog.js';
import { questAchievement } from './quests.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const load = (name) => JSON.parse(readFileSync(path.join(here, 'data', `${name}.json`), 'utf8'));

export const EVENTS = Object.fromEntries(['tga2026', 'sgf2027'].map((id) => [id, load(id)]));

// Completed events remain in the database so their predictions and achievements
// are not lost, but they are no longer part of the public event experience.
export const HIDDEN_PUBLIC_EVENTS = new Set(['tga2026']);

// Dates the Creator set in the app (a show's date is announced months later than we add the event).
const schedule = new Map();
export async function loadSchedule() {
  const r = await pool.query('SELECT event, lock_at, ceremony_at FROM event_schedule');
  schedule.clear();
  for (const x of r.rows) schedule.set(x.event, { lockAt: x.lock_at, ceremonyAt: x.ceremony_at });
}

/** The lock time; EVENT_<ID>_LOCK overrides it (for testing before the real date). */
export const lockOf = (ev) => new Date(process.env[`EVENT_${ev.id.toUpperCase()}_LOCK`] || schedule.get(ev.id)?.lockAt || ev.lockAt);
export const ceremonyOf = (ev) => new Date(schedule.get(ev.id)?.ceremonyAt || ev.ceremonyAt);
/** A date is confirmed when the event file says so, the Creator set it, or a test override is on. */
export const confirmedOf = (ev) => ev.dateConfirmed !== false || schedule.has(ev.id) || Boolean(process.env[`EVENT_${ev.id.toUpperCase()}_LOCK`]);
const isLocked = (ev) => confirmedOf(ev) && Date.now() >= lockOf(ev).getTime();
/** When the home banner shows the event: a month before the lock (shows) and until showUntil / a month after. */
export function windowOf(ev) {
  const lock = lockOf(ev).getTime();
  const days = (ev.showDays ?? 30) * 86400000;
  const until = ev.showUntil ? new Date(ev.showUntil).getTime() : lock + days;
  const from = ev.series === 'show' ? lock - days : 0;
  return { from, until };
}

/** Event achievements (kept forever in the profile, apart from the 100 regular ones). */
export const EVENT_ACHIEVEMENTS = [
  // participation
  { code: 'watcher', gold: false, ru: 'Внимательный зритель', en: 'Attentive viewer', dRu: 'Открыть страницу события', dEn: 'Open the event page', emoji: '👀' },
  { code: 'participant', gold: false, ru: 'Время наград', en: 'Awards time', dRu: 'Принять участие в прогнозировании', dEn: 'Make a prediction', emoji: '🎟️' },
  { code: 'expert', gold: false, ru: 'Знаток номинаций', en: 'Nominee expert', dRu: 'Прогнозы минимум в 10 категориях', dEn: 'Predict at least 10 categories', emoji: '📋' },
  { code: 'fullbet', gold: false, ru: 'Полная ставка', en: 'All in', dRu: 'Прогнозы во всех категориях', dEn: 'Predict every category', emoji: '🃏' },
  { code: 'contender', gold: false, ru: 'Главный претендент', en: 'Top contender', dRu: 'Сделать прогноз на «Игру года»', dEn: 'Predict Game of the Year', emoji: '🏆' },
  { code: 'lastaward', gold: false, ru: 'До последней награды', en: 'To the last award', dRu: 'Остаться в прогнозах до конца церемонии', dEn: 'Stay in the predictions until the ceremony ends', emoji: '🎬' },
  // accuracy (gold frame)
  { code: 'hit1', gold: true, need: 1, ru: 'Первое попадание', en: 'First hit', dRu: 'Угадать 1 победителя', dEn: 'Guess 1 winner', emoji: '🎯' },
  { code: 'hit5', gold: true, need: 5, ru: 'Начинающий предсказатель', en: 'Novice seer', dRu: 'Угадать 5 победителей', dEn: 'Guess 5 winners', emoji: '🔮' },
  { code: 'hit10', gold: true, need: 10, ru: 'Опытный предсказатель', en: 'Seasoned seer', dRu: 'Угадать 10 победителей', dEn: 'Guess 10 winners', emoji: '✨' },
  { code: 'hit15', gold: true, need: 15, ru: 'Мастер прогнозов', en: 'Prediction master', dRu: 'Угадать 15 победителей', dEn: 'Guess 15 winners', emoji: '🌟' },
  { code: 'hit20', gold: true, need: 20, ru: 'Провидец', en: 'Visionary', dRu: 'Угадать 20 победителей', dEn: 'Guess 20 winners', emoji: '👁️' },
  { code: 'legend', gold: true, ru: 'Легенда премии', en: 'Awards legend', dRu: 'Угадать победителей во всех категориях', dEn: 'Guess every category', emoji: '👑' },
  { code: 'golden', gold: true, ru: 'Золотой прогноз', en: 'Golden call', dRu: 'Угадать «Игру года»', dEn: 'Guess Game of the Year', emoji: '🥇' },
  { code: 'absolute', gold: true, ru: 'Абсолютное предвидение', en: 'Absolute foresight', dRu: '«Игра года» и ещё минимум 20 категорий', dEn: 'Game of the Year and at least 20 more', emoji: '💎' },
];

/** Summer Game Fest-style shows: questions with options. */
export const SHOW_ACHIEVEMENTS = [
  { code: 'watcher', gold: false, ru: 'В первом ряду', en: 'Front row', dRu: 'Открыть страницу шоу', dEn: 'Open the show page', emoji: '👀' },
  { code: 'participant', gold: false, ru: 'Ставки сделаны', en: 'Bets are in', dRu: 'Ответить хотя бы на один вопрос', dEn: 'Answer at least one question', emoji: '🎟️' },
  { code: 'fullbet', gold: false, ru: 'Готов ко всему', en: 'Ready for anything', dRu: 'Ответить на все вопросы', dEn: 'Answer every question', emoji: '🃏' },
  { code: 'lastaward', gold: false, ru: 'До финальных титров', en: 'Until the credits', dRu: 'Остаться в прогнозах до конца шоу', dEn: 'Stay in the predictions until the show ends', emoji: '🎬' },
  { code: 'hit3', gold: true, need: 3, ru: 'Чутьё на анонсы', en: 'Nose for reveals', dRu: 'Угадать 3 ответа', dEn: 'Guess 3 answers', emoji: '🎯' },
  { code: 'hit6', gold: true, need: 6, ru: 'Инсайдер', en: 'Insider', dRu: 'Угадать 6 ответов', dEn: 'Guess 6 answers', emoji: '🔮' },
  { code: 'hit10', gold: true, need: 10, ru: 'Знал заранее', en: 'Knew it all along', dRu: 'Угадать 10 ответов', dEn: 'Guess 10 answers', emoji: '✨' },
  { code: 'golden', gold: true, ru: 'One more thing', en: 'One more thing', dRu: 'Угадать, будет ли «one more thing»', dEn: 'Guess the "one more thing"', emoji: '🥇' },
  { code: 'legend', gold: true, ru: 'Легенда шоу', en: 'Show legend', dRu: 'Угадать все ответы', dEn: 'Guess every answer', emoji: '👑' },
];

export const achievementsOf = (ev) => (ev?.series === 'show' ? SHOW_ACHIEVEMENTS : EVENT_ACHIEVEMENTS);
const mainOf = (ev) => ev.mainCategory ?? 'goty';

// ---------- nominees -> IGDB games (resolved once, the Creator can correct it) ----------
const resolving = new Set();

async function resolveGames(ev) {
  if (!catalogConfigured() || resolving.has(ev.id)) return;
  resolving.add(ev.id);
  try {
    const known = new Set((await pool.query('SELECT nominee_id FROM event_nominee_games WHERE event = $1', [ev.id])).rows.map((r) => r.nominee_id));
    const byName = new Map();
    for (const c of ev.categories) for (const n of c.nominees) if (n.game && !known.has(n.id)) byName.set(n.game, [...(byName.get(n.game) ?? []), n.id]);
    for (const [name, ids] of byName) {
      const q = name.replace(/["\\]/g, '');
      const list = await igdbQuery('games', `search "${q}"; fields id, name; limit 5;`, 86400).catch(() => []);
      const norm = (s) => String(s).toLowerCase().replace(/[^a-z0-9]/g, '');
      const best = list.find((g) => norm(g.name) === norm(name)) ?? list[0];
      if (!best) continue;
      for (const id of ids) {
        await pool.query(
          `INSERT INTO event_nominee_games (event, nominee_id, game_id) VALUES ($1, $2, $3) ON CONFLICT (event, nominee_id) DO NOTHING`,
          [ev.id, id, best.id]);
      }
    }
  } finally {
    resolving.delete(ev.id);
  }
}

const eventOf = (req) => {
  const ev = Object.hasOwn(EVENTS, req.params.id) ? EVENTS[req.params.id] : null;
  if (!ev || HIDDEN_PUBLIC_EVENTS.has(ev.id)) throw httpError(404, 'not_found');
  return ev;
};
const catOf = (ev, id) => {
  const c = ev.categories.find((x) => x.id === id);
  if (!c) throw httpError(404, 'not_found');
  return c;
};

// ---------- scores ----------
async function winnersOf(ev) {
  const r = await pool.query('SELECT category_id, nominee_id FROM event_results WHERE event = $1', [ev.id]);
  return new Map(r.rows.map((x) => [x.category_id, x.nominee_id]));
}

function scoreOf(ev, picks, winners) {
  let points = 0;
  let guessed = 0;
  let decided = 0;
  for (const c of ev.categories) {
    if (!winners.has(c.id) || !picks.has(c.id)) continue;
    decided++;
    if (picks.get(c.id) === winners.get(c.id)) { guessed++; points += c.points; }
  }
  return { points, guessed, decided, accuracy: decided ? Math.round((guessed / decided) * 100) : null };
}

async function picksOf(ev, userId) {
  const r = await pool.query('SELECT category_id, nominee_id FROM event_predictions WHERE event = $1 AND user_id = $2', [ev.id, userId]);
  return new Map(r.rows.map((x) => [x.category_id, x.nominee_id]));
}

async function grant(userId, ev, code) {
  const r = await pool.query(
    'INSERT INTO event_achievements (user_id, event, code) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING', [userId, ev.id, code]);
  if (r.rowCount) {
    const a = achievementsOf(ev).find((x) => x.code === code);
    notify(userId, 'event_achievement', { event: ev.id, code, title: a?.ru, titleEn: a?.en, emoji: a?.emoji }).catch(() => {});
  }
}

/** Participation achievements right after a change. */
async function checkParticipation(userId, ev) {
  const picks = await picksOf(ev, userId);
  const list = achievementsOf(ev);
  const has = (c) => list.some((a) => a.code === c);
  if (picks.size >= 1) await grant(userId, ev, 'participant');
  if (has('expert') && picks.size >= 10) await grant(userId, ev, 'expert');
  if (picks.size >= ev.categories.length) await grant(userId, ev, 'fullbet');
  if (has('contender') && picks.has(mainOf(ev))) await grant(userId, ev, 'contender');
}

/** Accuracy achievements for everyone who predicted, after each winner is entered. */
async function checkAccuracy(ev) {
  const winners = await winnersOf(ev);
  const users = (await pool.query('SELECT DISTINCT user_id FROM event_predictions WHERE event = $1', [ev.id])).rows.map((r) => r.user_id);
  const all = winners.size === ev.categories.length;
  for (const u of users) {
    const picks = await picksOf(ev, u);
    const s = scoreOf(ev, picks, winners);
    const list = achievementsOf(ev);
    for (const a of list) if (a.need && s.guessed >= a.need) await grant(u, ev, a.code);
    const main = mainOf(ev);
    const gotyHit = winners.has(main) && picks.get(main) === winners.get(main);
    if (gotyHit) await grant(u, ev, 'golden');
    if (gotyHit && list.some((a) => a.code === 'absolute') && s.guessed - 1 >= 20) await grant(u, ev, 'absolute');
    if (all) {
      await grant(u, ev, 'lastaward');
      if (s.guessed === ev.categories.length) await grant(u, ev, 'legend');
    }
  }
}

// ---------- API ----------
/** The event for the home banner (null when nothing is on). */
app.get('/v1/events/active', { preHandler: authenticate }, async (req) => {
  const now = Date.now();
  const ev = Object.values(EVENTS).find((e) => {
    const w = windowOf(e);
    return !HIDDEN_PUBLIC_EVENTS.has(e.id) && confirmedOf(e) && now >= w.from && now < w.until;
  });
  if (!ev) return { event: null };
  const n = (await pool.query('SELECT count(*)::int AS n FROM event_predictions WHERE event = $1 AND user_id = $2', [ev.id, req.userId])).rows[0].n;
  const decided = (await pool.query('SELECT count(*)::int AS n FROM event_results WHERE event = $1', [ev.id])).rows[0].n;
  return {
    event: {
      id: ev.id, series: ev.series ?? 'awards', title: ev.title, subtitle: ev.subtitle, subtitleEn: ev.subtitleEn ?? ev.subtitle,
      lockAt: lockOf(ev), ceremonyAt: ceremonyOf(ev), locked: isLocked(ev), predicted: n, total: ev.categories.length, decided,
    },
  };
});

app.get('/v1/events/:id', { preHandler: authenticate }, async (req) => {
  const ev = eventOf(req);
  resolveGames(ev).catch((e) => app.log.warn({ err: String(e?.message ?? e) }, 'event games'));
  const locked = isLocked(ev);
  const picks = await picksOf(ev, req.userId);
  const winners = await winnersOf(ev);
  const games = new Map((await pool.query('SELECT nominee_id, game_id FROM event_nominee_games WHERE event = $1', [ev.id])).rows
    .map((r) => [r.nominee_id, r.game_id]));
  // how everyone picked: shown once the predictions are locked
  const shares = new Map();
  if (locked) {
    for (const r of (await pool.query(
      'SELECT category_id, nominee_id, count(*)::int AS n FROM event_predictions WHERE event = $1 GROUP BY 1, 2', [ev.id])).rows) {
      shares.set(`${r.category_id}/${r.nominee_id}`, r.n);
    }
  }
  const participants = (await pool.query('SELECT count(DISTINCT user_id)::int AS n FROM event_predictions WHERE event = $1', [ev.id])).rows[0].n;
  const mine = new Map((await pool.query('SELECT code, unlocked_at FROM event_achievements WHERE user_id = $1 AND event = $2', [req.userId, ev.id])).rows
    .map((r) => [r.code, r.unlocked_at]));
  return {
    id: ev.id, series: ev.series ?? 'awards', title: ev.title, subtitle: ev.subtitle, subtitleEn: ev.subtitleEn ?? ev.subtitle, place: ev.place,
    lockAt: lockOf(ev), ceremonyAt: ceremonyOf(ev), locked, dateConfirmed: confirmedOf(ev), participants,
    categories: ev.categories.map((c) => ({
      id: c.id, name: c.name, nameEn: c.nameEn, points: c.points, kind: c.kind,
      myPick: picks.get(c.id) ?? null, winner: winners.get(c.id) ?? null,
      nominees: c.nominees.map((n) => ({
        id: n.id, name: n.name, nameEn: n.nameEn ?? n.name, studio: n.studio ?? null, gameId: games.get(n.id) ?? null,
        picks: locked ? shares.get(`${c.id}/${n.id}`) ?? 0 : null,
      })),
    })),
    me: { predicted: picks.size, total: ev.categories.length, ...scoreOf(ev, picks, winners) },
    achievements: achievementsOf(ev).map((a) => ({
      code: a.code, gold: a.gold, title: a.ru, titleEn: a.en, description: a.dRu, descriptionEn: a.dEn, emoji: a.emoji,
      unlockedAt: mine.get(a.code) ?? null,
    })),
  };
});

app.post('/v1/events/:id/visit', { preHandler: authenticate }, async (req) => {
  const ev = eventOf(req);
  await grant(req.userId, ev, 'watcher');
  return { ok: true };
});

app.put('/v1/events/:id/predictions/:category', { preHandler: authenticate }, async (req) => {
  const ev = eventOf(req);
  if (isLocked(ev)) throw httpError(409, 'locked');
  const c = catOf(ev, req.params.category);
  const nomineeId = String(req.body?.nomineeId ?? '');
  if (!c.nominees.some((n) => n.id === nomineeId)) throw httpError(400, 'invalid_nominee');
  await pool.query(
    `INSERT INTO event_predictions (event, user_id, category_id, nominee_id) VALUES ($1, $2, $3, $4)
     ON CONFLICT (event, user_id, category_id) DO UPDATE SET nominee_id = EXCLUDED.nominee_id, updated_at = now()`,
    [ev.id, req.userId, c.id, nomineeId]);
  touchActivity(req.userId, req.tz).catch(() => {});
  await checkParticipation(req.userId, ev);
  return { ok: true, predicted: (await picksOf(ev, req.userId)).size };
});

app.delete('/v1/events/:id/predictions/:category', { preHandler: authenticate }, async (req) => {
  const ev = eventOf(req);
  if (isLocked(ev)) throw httpError(409, 'locked');
  const c = catOf(ev, req.params.category);
  await pool.query('DELETE FROM event_predictions WHERE event = $1 AND user_id = $2 AND category_id = $3', [ev.id, req.userId, c.id]);
  return { ok: true };
});

app.get('/v1/events/:id/leaderboard', { preHandler: authenticate }, async (req) => {
  const ev = eventOf(req);
  const winners = await winnersOf(ev);
  const rows = (await pool.query(
    `SELECT p.user_id, p.category_id, p.nominee_id, ${NAME_SQL} AS name, u.avatar_at, u.badge
       FROM event_predictions p JOIN users u ON u.id = p.user_id
      WHERE p.event = $1 AND u.banned_at IS NULL`, [ev.id])).rows;
  const byUser = new Map();
  for (const r of rows) {
    const e = byUser.get(r.user_id) ?? { userId: r.user_id, name: r.name, avatarVersion: avatarVersion(r.avatar_at), badge: r.badge ?? null, picks: new Map() };
    e.picks.set(r.category_id, r.nominee_id);
    byUser.set(r.user_id, e);
  }
  const items = [...byUser.values()].map((e) => {
    const s = scoreOf(ev, e.picks, winners);
    return { userId: e.userId, name: e.name, avatarVersion: e.avatarVersion, badge: e.badge, predicted: e.picks.size, ...s, me: e.userId === req.userId };
  }).sort((a, b) => b.points - a.points || b.guessed - a.guessed || b.predicted - a.predicted || a.name.localeCompare(b.name));
  let place = 0;
  let prev = null;
  items.forEach((x, i) => {
    const key = `${x.points}/${x.guessed}`;
    if (key !== prev) place = i + 1;
    prev = key;
    x.place = place;
  });
  return { locked: isLocked(ev), decided: winners.size, total: ev.categories.length, items: items.slice(0, 200), me: items.find((x) => x.me) ?? null };
});

/** Another player's predictions: open after the lock. */
app.get('/v1/events/:id/users/:user', { preHandler: authenticate }, async (req) => {
  const ev = eventOf(req);
  if (!UUID_RE.test(req.params.user)) throw httpError(404, 'not_found');
  if (req.params.user !== req.userId && !isLocked(ev)) throw httpError(403, 'not_yet');
  const picks = await picksOf(ev, req.params.user);
  const winners = await winnersOf(ev);
  const u = (await pool.query(`SELECT ${NAME_SQL} AS name, u.avatar_at FROM users u WHERE u.id = $1`, [req.params.user])).rows[0];
  if (!u) throw httpError(404, 'not_found');
  return {
    userId: req.params.user, name: u.name, avatarVersion: avatarVersion(u.avatar_at),
    picks: Object.fromEntries(picks), ...scoreOf(ev, picks, winners),
  };
});

/** The Creator enters a winner (null clears it); allowed once predictions are locked. */
app.put('/v1/events/:id/results/:category', { preHandler: requireCreator }, async (req) => {
  const ev = eventOf(req);
  if (!isLocked(ev)) throw httpError(409, 'not_locked');
  const c = catOf(ev, req.params.category);
  const nomineeId = req.body?.nomineeId == null ? null : String(req.body.nomineeId);
  if (nomineeId === null) {
    await pool.query('DELETE FROM event_results WHERE event = $1 AND category_id = $2', [ev.id, c.id]);
    return { ok: true };
  }
  if (!c.nominees.some((n) => n.id === nomineeId)) throw httpError(400, 'invalid_nominee');
  await pool.query(
    `INSERT INTO event_results (event, category_id, nominee_id) VALUES ($1, $2, $3)
     ON CONFLICT (event, category_id) DO UPDATE SET nominee_id = EXCLUDED.nominee_id, decided_at = now()`, [ev.id, c.id, nomineeId]);
  await checkAccuracy(ev);
  return { ok: true };
});

/** The Creator sets the show's date once it is announced (lock = start of the show). */
app.put('/v1/events/:id/schedule', { preHandler: requireCreator }, async (req) => {
  const ev = eventOf(req);
  const lock = new Date(String(req.body?.lockAt ?? ''));
  if (Number.isNaN(lock.getTime())) throw httpError(400, 'invalid_date');
  const cer = req.body?.ceremonyAt ? new Date(String(req.body.ceremonyAt)) : lock;
  if (Number.isNaN(cer.getTime())) throw httpError(400, 'invalid_date');
  await pool.query(
    `INSERT INTO event_schedule (event, lock_at, ceremony_at) VALUES ($1, $2, $3)
     ON CONFLICT (event) DO UPDATE SET lock_at = EXCLUDED.lock_at, ceremony_at = EXCLUDED.ceremony_at`, [ev.id, lock, cer]);
  await loadSchedule();
  return { ok: true, lockAt: lockOf(ev), ceremonyAt: ceremonyOf(ev) };
});

/** The Creator fixes which catalog game a nominee shows (its cover and page). */
app.put('/v1/events/:id/nominees/:nominee/game', { preHandler: requireCreator }, async (req) => {
  const ev = eventOf(req);
  if (!ev.categories.some((c) => c.nominees.some((n) => n.id === req.params.nominee))) throw httpError(404, 'not_found');
  const gameId = Number(req.body?.gameId);
  if (!Number.isInteger(gameId) || gameId <= 0) throw httpError(400, 'invalid_game');
  await pool.query(
    `INSERT INTO event_nominee_games (event, nominee_id, game_id) VALUES ($1, $2, $3)
     ON CONFLICT (event, nominee_id) DO UPDATE SET game_id = EXCLUDED.game_id`, [ev.id, req.params.nominee, gameId]);
  return { ok: true };
});

/** Event achievements of a player, for the profile (they stay forever). */
app.get('/v1/users/:id/event-achievements', { preHandler: authenticate }, async (req) => {
  const id = req.params.id === 'me' ? req.userId : req.params.id;
  if (!UUID_RE.test(id)) throw httpError(404, 'not_found');
  const r = await pool.query('SELECT event, code, unlocked_at FROM event_achievements WHERE user_id = $1 ORDER BY unlocked_at', [id]);
  return {
    items: r.rows.map((x) => {
      const q = EVENTS[x.event] ? null : questAchievement(x.event, x.code);
      const a = q ?? achievementsOf(EVENTS[x.event]).find((y) => y.code === x.code);
      return {
        event: x.event, eventTitle: q?.eventTitle ?? EVENTS[x.event]?.title ?? x.event, eventTitleEn: q?.eventTitleEn ?? EVENTS[x.event]?.title ?? x.event,
        code: x.code, gold: a?.gold ?? false,
        title: a?.ru ?? x.code, titleEn: a?.en ?? x.code, description: a?.dRu ?? '', descriptionEn: a?.dEn ?? '', emoji: a?.emoji ?? '🏅',
        unlockedAt: x.unlocked_at,
      };
    }),
  };
});
