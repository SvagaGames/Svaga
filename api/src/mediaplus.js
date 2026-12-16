// Svaga Movies / Svaga Books 1.1: everything that makes the apps a game, on top of the library in media.js.
// Points (MP) and levels, tiered achievements and themed challenges, daily and weekly quests, the daily quiz,
// the monthly bingo and season track, the wheel, cosmetics, year summary and diary, community goal, the New Year calendar.
// Everything is counted from the player's own library; nothing here is shared with Svaga Archive.
import {
  app, pool, httpError, authenticate, notify, NAME_SQL, avatarVersion, intParam, UUID_RE,
} from './core.js';
import { LEVELS } from './achievements.js';
import { HOLIDAY, HOLIDAY_ITEMS, doorOf, decorOn, holidayOn } from './holiday.js';
import { quizCards } from './media.js';
import { streakOf } from './mediaextra.js';

const KINDS = new Set(['movies', 'books']);
const kindOf = (req) => {
  const k = req.params.kind;
  if (!KINDS.has(k)) throw httpError(404, 'not_found');
  return k;
};

// ---------------------------------------------------------------- time and chance

const MSK = 3 * 3600 * 1000;
const mskDay = (t = Date.now()) => new Date(t + MSK).toISOString().slice(0, 10);
const addDays = (d, n) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
const weekStart = (d) => { const wd = (new Date(`${d}T00:00:00Z`).getUTCDay() + 6) % 7; return addDays(d, -wd); };
const monthStart = (d) => `${d.slice(0, 7)}-01`;
const nextMonthStart = (d) => { const [y, m] = d.slice(0, 7).split('-').map(Number); return m === 12 ? `${y + 1}-01-01` : `${y}-${String(m + 1).padStart(2, '0')}-01`; };
const dayNumber = (d) => Math.floor(Date.parse(`${d}T00:00:00Z`) / 86400000);

function seeded(str) {
  let h = 2166136261;
  for (const c of str) { h ^= c.charCodeAt(0); h = Math.imul(h, 16777619); }
  let a = h >>> 0;
  return () => {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function pick(arr, n, r) {
  const a = [...arr];
  const out = [];
  while (out.length < n && a.length) out.push(a.splice(Math.floor(r() * a.length), 1)[0]);
  return out;
}
const shuffle = (arr, r) => pick(arr, arr.length, r);

// ---------------------------------------------------------------- points ledger

async function award(userId, kind, source, idx, sp) {
  const r = await pool.query(
    'INSERT INTO media_bonus (user_id, kind, source, idx, sp) VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING', [userId, kind, source, idx, sp]);
  return r.rowCount > 0;
}

const levelOf = (mp) => { let l = 1; for (let i = 0; i < LEVELS.length; i++) if (mp >= LEVELS[i]) l = i + 1; return Math.min(l, LEVELS.length); };

// ---------------------------------------------------------------- the player's numbers

const THEMES = {
  movies: [
    { code: 'comedy', ru: 'Комедии', en: 'Comedies', emoji: '😂', re: 'Комеди|Comedy' },
    { code: 'drama', ru: 'Драмы', en: 'Dramas', emoji: '🎭', re: 'Драма|Drama' },
    { code: 'action', ru: 'Боевики', en: 'Action', emoji: '💥', re: 'Боевик|Action' },
    { code: 'scifi', ru: 'Фантастика', en: 'Sci-Fi', emoji: '🚀', re: 'Фантастик|Science Fiction|Sci-Fi' },
    { code: 'fantasy', ru: 'Фэнтези', en: 'Fantasy', emoji: '🧙', re: 'Фэнтези|Fantasy' },
    { code: 'horror', ru: 'Ужасы', en: 'Horror', emoji: '👻', re: 'Ужас|Horror' },
    { code: 'thriller', ru: 'Триллеры', en: 'Thrillers', emoji: '🔪', re: 'Триллер|Thriller' },
    { code: 'crime', ru: 'Криминал и детективы', en: 'Crime', emoji: '🕵️', re: 'Криминал|Детектив|Crime|Mystery' },
    { code: 'anim', ru: 'Мультфильмы и аниме', en: 'Animation', emoji: '🎨', re: 'Мульт|Animation|Аниме' },
    { code: 'docs', ru: 'Документальное', en: 'Documentaries', emoji: '🎞️', re: 'Документальн|Documentary' },
    { code: 'romance', ru: 'Мелодрамы', en: 'Romance', emoji: '💞', re: 'Мелодрам|Romance' },
    { code: 'war', ru: 'Военное и история', en: 'War and history', emoji: '🪖', re: 'Военн|История|War|History' },
    { code: 'family', ru: 'Семейное', en: 'Family', emoji: '👨‍👩‍👧', re: 'Семейн|Family' },
    { code: 'adv', ru: 'Приключения', en: 'Adventure', emoji: '🧭', re: 'Приключени|Adventure' },
  ],
  books: [
    { code: 'fic', ru: 'Проза', en: 'Fiction', emoji: '📖', re: 'Fiction|Проза|Роман' },
    { code: 'fan', ru: 'Фэнтези и фантастика', en: 'Fantasy and sci-fi', emoji: '🐉', re: 'Фэнтези|Фантаст|Fantasy|Science' },
    { code: 'det', ru: 'Детективы', en: 'Mystery', emoji: '🕵️', re: 'Детектив|Mystery|Crime|Thriller' },
    { code: 'his', ru: 'История', en: 'History', emoji: '🏛️', re: 'История|History' },
    { code: 'sci', ru: 'Наука', en: 'Science', emoji: '🔬', re: 'Наука|Science|Technology' },
    { code: 'bio', ru: 'Биографии', en: 'Biographies', emoji: '🧑', re: 'Биограф|Biography' },
  ],
};
const DECADES = [
  { code: 'd60', ru: 'Классика до 1970-х', en: 'Classics before the 1970s', emoji: '📽️', cond: 'l.year < 1970' },
  { code: 'd70', ru: '1970-е', en: 'The 1970s', emoji: '🕺', cond: 'l.year BETWEEN 1970 AND 1979' },
  { code: 'd80', ru: '1980-е', en: 'The 1980s', emoji: '📼', cond: 'l.year BETWEEN 1980 AND 1989' },
  { code: 'd90', ru: '1990-е', en: 'The 1990s', emoji: '💿', cond: 'l.year BETWEEN 1990 AND 1999' },
  { code: 'd00', ru: '2000-е', en: 'The 2000s', emoji: '📀', cond: 'l.year BETWEEN 2000 AND 2009' },
  { code: 'd10', ru: '2010-е', en: 'The 2010s', emoji: '📱', cond: 'l.year BETWEEN 2010 AND 2019' },
  { code: 'd20', ru: '2020-е', en: 'The 2020s', emoji: '🆕', cond: 'l.year >= 2020' },
];
const TYPES = {
  movies: [
    { code: 'long', ru: 'Большое кино (150+ мин)', en: 'Epics (150+ min)', emoji: '⏳', cond: "l.type <> 'series' AND l.size >= 150" },
    { code: 'short', ru: 'Короткие фильмы (до 95 мин)', en: 'Short films (under 95 min)', emoji: '⚡', cond: "l.type <> 'series' AND l.size > 0 AND l.size <= 95" },
    { code: 'top', ru: 'Шедевры (оценка 9–10)', en: 'Masterpieces (rated 9–10)', emoji: '💎', cond: 'l.rating >= 9' },
  ],
  books: [
    { code: 'long', ru: 'Толстые книги (500+ стр.)', en: 'Big books (500+ pages)', emoji: '🧱', cond: 'l.size >= 500' },
    { code: 'short', ru: 'Тонкие книги (до 200 стр.)', en: 'Slim books (under 200 pages)', emoji: '📄', cond: 'l.size > 0 AND l.size <= 200' },
    { code: 'top', ru: 'Любимое (оценка 9–10)', en: 'Favourites (rated 9–10)', emoji: '💎', cond: 'l.rating >= 9' },
  ],
};
const themeList = (kind) => [
  ...THEMES[kind].map((t) => ({ ...t, cond: `l.genres::text ~* '${t.re}'` })),
  ...(kind === 'movies' ? DECADES : []),
  ...TYPES[kind],
];


async function statsOf(userId, kind) {
  const themes = themeList(kind);
  const themeSql = themes.map((t, i) => `count(*) FILTER (WHERE l.status = 'completed' AND (${t.cond}))::int AS "t${i}"`).join(', ');
  const a = (await pool.query(
    `SELECT count(*) FILTER (WHERE l.status = 'completed')::int AS done,
            count(*) FILTER (WHERE l.status = 'completed' AND l.type = 'series')::int AS series,
            count(*) FILTER (WHERE l.status = 'completed' AND coalesce(l.type, '') <> 'series')::int AS films,
            coalesce(sum(CASE WHEN l.type = 'series' THEN l.progress * 0.75 WHEN l.status = 'completed' THEN coalesce(l.size, 0) / 60.0 ELSE 0 END), 0)::float AS hours,
            count(*) FILTER (WHERE l.rating IS NOT NULL)::int AS rated,
            count(*) FILTER (WHERE l.favorite)::int AS favs,
            count(*) FILTER (WHERE l.notes IS NOT NULL AND l.notes <> '')::int AS notes,
            count(*) FILTER (WHERE l.status = 'completed' AND l.finished_at >= $3::date AND l.finished_at < $4::date)::int AS month,
            ${themeSql}
       FROM media_library l WHERE l.user_id = $1 AND l.kind = $2`, [userId, kind, monthStart(mskDay()), nextMonthStart(mskDay())])).rows[0];
  const [genres, decades, people, eps, rev, shelves, friends, bonus] = await Promise.all([
    pool.query(`SELECT count(DISTINCT g)::int AS n FROM media_library l, jsonb_array_elements_text(coalesce(l.genres, '[]'::jsonb)) g
                 WHERE l.user_id = $1 AND l.kind = $2 AND l.status = 'completed'`, [userId, kind]),
    pool.query(`SELECT count(DISTINCT l.year / 10)::int AS n FROM media_library l WHERE l.user_id = $1 AND l.kind = $2 AND l.status = 'completed' AND l.year IS NOT NULL`, [userId, kind]),
    pool.query(`SELECT count(DISTINCT p)::int AS n FROM media_library l, jsonb_array_elements_text(coalesce(l.people, '[]'::jsonb)) p
                 WHERE l.user_id = $1 AND l.kind = $2 AND l.status = 'completed'`, [userId, kind]),
    kind === 'movies' ? pool.query('SELECT count(*)::int AS n FROM media_episodes WHERE user_id = $1', [userId]) : { rows: [{ n: 0 }] },
    pool.query('SELECT count(*)::int AS n FROM media_reviews WHERE user_id = $1 AND kind = $2', [userId, kind]),
    pool.query('SELECT count(*)::int AS n FROM media_shelves WHERE user_id = $1 AND kind = $2', [userId, kind]),
    pool.query(`SELECT count(*)::int AS n FROM friendships WHERE status = 'accepted' AND (requester = $1 OR addressee = $1)`, [userId]),
    pool.query(`SELECT coalesce(sum(sp), 0)::int AS sp,
                       count(*) FILTER (WHERE source LIKE 'q:%')::int AS quests,
                       count(*) FILTER (WHERE source LIKE 'quiz:%' AND idx < 9)::int AS quiz,
                       count(*) FILTER (WHERE source = 'wheel')::int AS spins,
                       count(*) FILTER (WHERE source LIKE 'bingo:%' AND idx < 8)::int AS lines
                  FROM media_bonus WHERE user_id = $1 AND kind = $2`, [userId, kind]),
  ]);
  const st = {
    done: a.done, series: a.series, films: a.films, hours: Math.round(a.hours), rated: a.rated, favs: a.favs, notes: a.notes, month: a.month,
    genres: genres.rows[0].n, decades: decades.rows[0].n, people: people.rows[0].n, episodes: eps.rows[0].n, reviews: rev.rows[0].n,
    shelves: shelves.rows[0].n, friends: friends.rows[0].n,
    quests: bonus.rows[0].quests, quiz: bonus.rows[0].quiz, spins: bonus.rows[0].spins, lines: bonus.rows[0].lines,
    bonus: bonus.rows[0].sp,
  };
  themes.forEach((t, i) => { st[`theme:${t.code}`] = a[`t${i}`]; });
  const base = st.films * 20 + st.series * 40 + st.rated * 3 + st.reviews * 10 + st.favs * 2 + st.notes * 2 + st.episodes + st.shelves * 5 + st.friends * 5;
  st.mp = base + st.bonus;
  st.level = levelOf(st.mp);
  return st;
}

// ---------------------------------------------------------------- achievements and themed challenges

const TIER_SP = [10, 20, 30, 50, 75, 100, 150, 200, 300, 500];
const G = (...a) => a;
const CATS = [
  { code: 'watched', ru: 'Просмотрено', en: 'Finished', emoji: '🎬', stat: 'done', tiers: G(1, 5, 10, 25, 50, 100, 200, 350, 500, 1000) },
  { code: 'films', ru: 'Фильмы', en: 'Films', emoji: '🍿', stat: 'films', tiers: G(1, 5, 10, 25, 50, 100, 200, 300, 450, 700), kinds: ['movies'] },
  { code: 'series', ru: 'Сериалы', en: 'Series', emoji: '📺', stat: 'series', tiers: G(1, 3, 5, 10, 20, 35, 50, 75, 100, 150), kinds: ['movies'] },
  { code: 'books', ru: 'Книги', en: 'Books', emoji: '📚', stat: 'done', tiers: G(1, 3, 5, 10, 25, 50, 100, 200, 350, 500), kinds: ['books'] },
  { code: 'hours', ru: 'Часы у экрана', en: 'Hours', emoji: '⏱️', stat: 'hours', tiers: G(10, 25, 50, 100, 200, 350, 500, 750, 1000, 2000) },
  { code: 'episodes', ru: 'Серии', en: 'Episodes', emoji: '🎞️', stat: 'episodes', tiers: G(10, 50, 100, 250, 500, 1000, 2000, 3500, 5000, 10000), kinds: ['movies'] },
  { code: 'reviews', ru: 'Отзывы', en: 'Reviews', emoji: '✍️', stat: 'reviews', tiers: G(1, 3, 5, 10, 20, 35, 50, 75, 100, 150) },
  { code: 'rated', ru: 'Оценки', en: 'Ratings', emoji: '⭐', stat: 'rated', tiers: G(5, 10, 25, 50, 100, 200, 350, 500, 750, 1000) },
  { code: 'notes', ru: 'Заметки', en: 'Notes', emoji: '📝', stat: 'notes', tiers: G(1, 5, 10, 25, 50, 100, 200, 300, 400, 500) },
  { code: 'favs', ru: 'Избранное', en: 'Favourites', emoji: '❤️', stat: 'favs', tiers: G(1, 3, 5, 10, 20, 35, 50, 75, 100, 150) },
  { code: 'genres', ru: 'Жанры', en: 'Genres', emoji: '🎭', stat: 'genres', tiers: G(3, 5, 8, 10, 12, 14, 16, 18, 19, 20) },
  { code: 'decades', ru: 'Десятилетия', en: 'Decades', emoji: '🕰️', stat: 'decades', tiers: G(2, 3, 4, 5, 6, 7, 8, 9, 10, 11) },
  { code: 'people', ru: 'Режиссёры и авторы', en: 'Directors and authors', emoji: '🎥', stat: 'people', tiers: G(3, 5, 10, 20, 35, 50, 75, 100, 150, 200) },
  { code: 'shelves', ru: 'Подборки', en: 'Collections', emoji: '🗂️', stat: 'shelves', tiers: G(1, 2, 3, 5, 7, 10, 15, 20, 30, 50) },
  { code: 'friends', ru: 'Друзья', en: 'Friends', emoji: '🤝', stat: 'friends', tiers: G(1, 2, 3, 5, 8, 12, 20, 30, 40, 50) },
  { code: 'quests', ru: 'Задания', en: 'Quests', emoji: '📜', stat: 'quests', tiers: G(1, 5, 15, 30, 60, 100, 160, 250, 400, 600) },
  { code: 'quiz', ru: 'Викторина', en: 'Quiz', emoji: '🧠', stat: 'quiz', tiers: G(1, 5, 15, 30, 60, 100, 150, 250, 400, 600) },
  { code: 'spins', ru: 'Колесо', en: 'Wheel', emoji: '🎡', stat: 'spins', tiers: G(1, 3, 7, 14, 30, 60, 100, 150, 250, 365) },
  { code: 'lines', ru: 'Бинго', en: 'Bingo', emoji: '🧩', stat: 'lines', tiers: G(1, 3, 6, 10, 15, 25, 40, 60, 90, 130) },
  { code: 'level', ru: 'Уровень', en: 'Level', emoji: '🏆', stat: 'level', tiers: G(3, 5, 10, 15, 20, 30, 40, 50, 75, 100) },
];
const THEME_TIERS = G(1, 3, 5, 8, 12, 18, 25, 35, 50, 75);
const catsOf = (kind) => [
  ...CATS.filter((c) => !c.kinds || c.kinds.includes(kind)).map((c) => ({ ...c, group: 'achievement' })),
  ...themeList(kind).map((t) => ({ code: `theme_${t.code}`, group: 'challenge', ru: t.ru, en: t.en, emoji: t.emoji, stat: `theme:${t.code}`, tiers: THEME_TIERS })),
];

function describeCats(st, kind) {
  return catsOf(kind).map((c) => {
    const v = st[c.stat] ?? 0;
    const tier = c.tiers.filter((g) => v >= g).length;
    return {
      code: c.code, group: c.group, ru: c.ru, en: c.en, emoji: c.emoji, value: v, tier, tiers: c.tiers, sp: TIER_SP.slice(0, c.tiers.length),
      next: tier < c.tiers.length ? c.tiers[tier] : null,
    };
  });
}

/** Awards every tier reached since the last time; tells the player once (a summary when many at once). */
async function syncProgress(userId, kind) {
  let st = await statsOf(userId, kind);
  const fresh = [];
  for (let pass = 0; pass < 3; pass++) {
    for (const c of describeCats(st, kind)) {
      for (let i = 0; i < c.tier; i++) {
        if (await award(userId, kind, `ach:${c.code}`, i + 1, TIER_SP[i])) fresh.push({ code: c.code, ru: c.ru, en: c.en, emoji: c.emoji, tier: i + 1, sp: TIER_SP[i], group: c.group });
      }
    }
    await syncSeason(userId, kind, st, fresh);
    await syncBingo(userId, kind, fresh);
    if (!fresh.length) break;
    const next = await statsOf(userId, kind);
    if (next.mp === st.mp) { st = next; break; }
    st = next;
  }
  if (fresh.length > 3) {
    await notify(userId, 'media_tier', { kind, summary: true, n: fresh.length, sp: fresh.reduce((s, x) => s + x.sp, 0) }).catch(() => {});
  } else {
    for (const f of fresh) await notify(userId, 'media_tier', { kind, ...f }).catch(() => {});
  }
  return st;
}

// ---------------------------------------------------------------- season (a track for each month)

const SEASON_THEMES = ['Январские каникулы', 'Месяц влюблённых', 'Весеннее пробуждение', 'Космос на экране', 'Майский марафон', 'Летние хиты',
  'Жаркий июль', 'Последний сеанс лета', 'Осенний марафон', 'Месяц ужасов', 'Уютные вечера', 'Зимние огни'];
const SEASON_THEMES_EN = ['January holidays', 'Month of love', 'Spring awakening', 'Space on screen', 'May marathon', 'Summer hits',
  'Hot July', 'The last show of summer', 'Autumn marathon', 'Month of horror', 'Cosy evenings', 'Winter lights'];
const SEASON_MARKS = [{ need: 1, sp: 20 }, { need: 3, sp: 40 }, { need: 6, sp: 70 }, { need: 10, sp: 120 }, { need: 15, sp: 200 }];

async function syncSeason(userId, kind, st, fresh) {
  const key = mskDay().slice(0, 7);
  for (let i = 0; i < SEASON_MARKS.length; i++) {
    if (st.month >= SEASON_MARKS[i].need && await award(userId, kind, `season:${key}`, i + 1, SEASON_MARKS[i].sp)) {
      fresh.push({ code: 'season', ru: 'Сезон', en: 'Season', emoji: '🗓️', tier: i + 1, sp: SEASON_MARKS[i].sp, group: 'season' });
    }
  }
}

function seasonInfo(st, claimedCount) {
  const d = mskDay();
  const m = Number(d.slice(5, 7)) - 1;
  return {
    month: d.slice(0, 7), ru: SEASON_THEMES[m], en: SEASON_THEMES_EN[m], progress: st.month, endsAt: nextMonthStart(d),
    marks: SEASON_MARKS.map((x, i) => ({ need: x.need, sp: x.sp, reached: st.month >= x.need })),
    reached: claimedCount,
  };
}

// ---------------------------------------------------------------- bingo (3 x 3, every month)

const BINGO_POOL = {
  movies: [
    ...THEMES.movies.map((t) => ({ code: `g_${t.code}`, ru: t.ru, en: t.en, emoji: t.emoji, cond: `l.genres::text ~* '${t.re}'` })),
    ...DECADES.map((t) => ({ code: t.code, ru: t.ru, en: t.en, emoji: t.emoji, cond: t.cond })),
    { code: 'series', ru: 'Сериал', en: 'A series', emoji: '📺', cond: "l.type = 'series'" },
    { code: 'film', ru: 'Фильм', en: 'A film', emoji: '🎬', cond: "coalesce(l.type, '') <> 'series'" },
    ...TYPES.movies.map((t) => ({ code: t.code, ru: t.ru, en: t.en, emoji: t.emoji, cond: t.cond })),
    { code: 'review', ru: 'С отзывом', en: 'With a review', emoji: '✍️', cond: "EXISTS (SELECT 1 FROM media_reviews r WHERE r.user_id = l.user_id AND r.kind = l.kind AND r.item_id = l.item_id)" },
    { code: 'note', ru: 'С заметкой', en: 'With a note', emoji: '📝', cond: "l.notes IS NOT NULL AND l.notes <> ''" },
    { code: 'fav', ru: 'В избранное', en: 'A favourite', emoji: '❤️', cond: 'l.favorite' },
  ],
  books: [
    ...THEMES.books.map((t) => ({ code: `g_${t.code}`, ru: t.ru, en: t.en, emoji: t.emoji, cond: `l.genres::text ~* '${t.re}'` })),
    ...TYPES.books.map((t) => ({ code: t.code, ru: t.ru, en: t.en, emoji: t.emoji, cond: t.cond })),
    { code: 'classic', ru: 'Классика (до 1950)', en: 'A classic (before 1950)', emoji: '🏛️', cond: 'l.year < 1950' },
    { code: 'new', ru: 'Новинка (2020+)', en: 'A new one (2020+)', emoji: '🆕', cond: 'l.year >= 2020' },
    { code: 'review', ru: 'С отзывом', en: 'With a review', emoji: '✍️', cond: "EXISTS (SELECT 1 FROM media_reviews r WHERE r.user_id = l.user_id AND r.kind = l.kind AND r.item_id = l.item_id)" },
    { code: 'note', ru: 'С заметкой', en: 'With a note', emoji: '📝', cond: "l.notes IS NOT NULL AND l.notes <> ''" },
    { code: 'fav', ru: 'В избранное', en: 'A favourite', emoji: '❤️', cond: 'l.favorite' },
  ],
};
const LINES = [[0, 1, 2], [3, 4, 5], [6, 7, 8], [0, 3, 6], [1, 4, 7], [2, 5, 8], [0, 4, 8], [2, 4, 6]];

async function bingoOf(userId, kind) {
  const d = mskDay();
  const month = d.slice(0, 7);
  const cells = pick(BINGO_POOL[kind], 9, seeded(`bingo:${kind}:${month}`));
  const sql = cells.map((c, i) => `bool_or(l.status = 'completed' AND ${c.cond}) AS "c${i}"`).join(', ');
  const r = (await pool.query(
    `SELECT ${sql} FROM media_library l WHERE l.user_id = $1 AND l.kind = $2 AND l.finished_at >= $3::date AND l.finished_at < $4::date`,
    [userId, kind, monthStart(d), nextMonthStart(d)])).rows[0] ?? {};
  const done = cells.map((_, i) => Boolean(r[`c${i}`]));
  const lines = LINES.map((l) => l.every((i) => done[i]));
  return { month, cells: cells.map((c, i) => ({ code: c.code, ru: c.ru, en: c.en, emoji: c.emoji, done: done[i] })), lines, full: done.every(Boolean) };
}

async function syncBingo(userId, kind, fresh) {
  const b = await bingoOf(userId, kind);
  for (let i = 0; i < b.lines.length; i++) {
    if (b.lines[i] && await award(userId, kind, `bingo:${b.month}`, i, 40)) fresh.push({ code: 'bingo', ru: 'Бинго', en: 'Bingo', emoji: '🧩', tier: i + 1, sp: 40, group: 'bingo' });
  }
  if (b.full && await award(userId, kind, `bingo:${b.month}`, 20, 200)) fresh.push({ code: 'bingo', ru: 'Бинго: вся карточка', en: 'Bingo: the whole card', emoji: '🧩', tier: 9, sp: 200, group: 'bingo' });
}

// ---------------------------------------------------------------- quests

const DAILY_POOL = [
  { id: 'finish', ru: 'Досмотри что-нибудь до конца', en: 'Finish something', goal: 1, stat: 'finish_d', sp: 15 },
  { id: 'add', ru: 'Добавь 2 в список', en: 'Add 2 to your list', goal: 2, stat: 'add_d', sp: 10 },
  { id: 'rate', ru: 'Поставь оценку', en: 'Give a rating', goal: 1, stat: 'rate_d', sp: 10 },
  { id: 'review', ru: 'Напиши отзыв', en: 'Write a review', goal: 1, stat: 'rev_d', sp: 20 },
  { id: 'start', ru: 'Начни что-нибудь новое', en: 'Start something new', goal: 1, stat: 'start_d', sp: 10 },
  { id: 'note', ru: 'Оставь заметку', en: 'Leave a note', goal: 1, stat: 'note_d', sp: 10 },
  { id: 'eps', ru: 'Отметь 3 серии', en: 'Tick 3 episodes', goal: 3, stat: 'ep_d', sp: 15, kinds: ['movies'] },
];
const WEEKLY_POOL = [
  { id: 'finish3', ru: 'Закончи 3 за неделю', en: 'Finish 3 this week', goal: 3, stat: 'finish_w', sp: 40 },
  { id: 'eps10', ru: 'Отметь 10 серий за неделю', en: 'Tick 10 episodes this week', goal: 10, stat: 'ep_w', sp: 40, kinds: ['movies'] },
  { id: 'review2', ru: 'Напиши 2 отзыва за неделю', en: 'Write 2 reviews this week', goal: 2, stat: 'rev_w', sp: 40 },
  { id: 'rate5', ru: 'Поставь 5 оценок за неделю', en: 'Give 5 ratings this week', goal: 5, stat: 'rate_w', sp: 40 },
  { id: 'add5', ru: 'Добавь 5 в список за неделю', en: 'Add 5 this week', goal: 5, stat: 'add_w', sp: 30 },
  { id: 'visit4', ru: 'Загляни 4 дня на этой неделе', en: 'Visit on 4 days this week', goal: 4, stat: 'days_w', sp: 30 },
];

async function activityOf(userId, kind, day, wk) {
  const lib = (await pool.query(
    `SELECT count(*) FILTER (WHERE status = 'completed' AND finished_at = $3::date)::int AS finish_d,
            count(*) FILTER (WHERE (created_at AT TIME ZONE 'Europe/Moscow')::date = $3::date)::int AS add_d,
            count(*) FILTER (WHERE rating IS NOT NULL AND (updated_at AT TIME ZONE 'Europe/Moscow')::date = $3::date)::int AS rate_d,
            count(*) FILTER (WHERE started_at = $3::date)::int AS start_d,
            count(*) FILTER (WHERE notes IS NOT NULL AND notes <> '' AND (updated_at AT TIME ZONE 'Europe/Moscow')::date = $3::date)::int AS note_d,
            count(*) FILTER (WHERE status = 'completed' AND finished_at >= $4::date)::int AS finish_w,
            count(*) FILTER (WHERE (created_at AT TIME ZONE 'Europe/Moscow')::date >= $4::date)::int AS add_w,
            count(*) FILTER (WHERE rating IS NOT NULL AND (updated_at AT TIME ZONE 'Europe/Moscow')::date >= $4::date)::int AS rate_w
       FROM media_library WHERE user_id = $1 AND kind = $2`, [userId, kind, day, wk])).rows[0];
  const ep = kind === 'movies' ? (await pool.query(
    `SELECT count(*) FILTER (WHERE (watched_at AT TIME ZONE 'Europe/Moscow')::date = $2::date)::int AS ep_d,
            count(*) FILTER (WHERE (watched_at AT TIME ZONE 'Europe/Moscow')::date >= $3::date)::int AS ep_w
       FROM media_episodes WHERE user_id = $1`, [userId, day, wk])).rows[0] : { ep_d: 0, ep_w: 0 };
  const rv = (await pool.query(
    `SELECT count(*) FILTER (WHERE (created_at AT TIME ZONE 'Europe/Moscow')::date = $3::date)::int AS rev_d,
            count(*) FILTER (WHERE (created_at AT TIME ZONE 'Europe/Moscow')::date >= $4::date)::int AS rev_w
       FROM media_reviews WHERE user_id = $1 AND kind = $2`, [userId, kind, day, wk])).rows[0];
  const days = (await pool.query('SELECT count(*)::int AS n FROM media_days WHERE user_id = $1 AND kind = $2 AND day >= $3::date', [userId, kind, wk])).rows[0];
  return { ...lib, ...ep, ...rv, days_w: days.n };
}

async function questsOf(userId, kind) {
  const day = mskDay();
  const wk = weekStart(day);
  const act = await activityOf(userId, kind, day, wk);
  const claimed = new Set((await pool.query(`SELECT source FROM media_bonus WHERE user_id = $1 AND kind = $2 AND source LIKE 'q:%'`, [userId, kind])).rows.map((x) => x.source));
  const fits = (p) => !p.kinds || p.kinds.includes(kind);
  const dailyDefs = pick(DAILY_POOL.filter(fits), 3, seeded(`qd:${kind}:${day}`));
  const weeklyDefs = pick(WEEKLY_POOL.filter(fits), 3, seeded(`qw:${kind}:${wk}`));
  const row = (p, period, key) => {
    const progress = Math.min(act[p.stat] ?? 0, p.goal);
    const src = `q:${period}:${key}:${p.id}`;
    return { id: p.id, period, ru: p.ru, en: p.en, goal: p.goal, progress, sp: p.sp, done: progress >= p.goal, claimed: claimed.has(src) };
  };
  const daily = dailyDefs.map((p) => row(p, 'day', day));
  const weekly = weeklyDefs.map((p) => row(p, 'week', wk));
  return { day, week: wk, daily, weekly, allDaily: claimed.has(`q:all:${day}:all`), defs: { dailyDefs, weeklyDefs, dayKey: day, wkKey: wk } };
}

app.get('/v1/:kind/quests', { preHandler: authenticate }, async (req) => {
  const kind = kindOf(req);
  const { defs, ...out } = await questsOf(req.userId, kind);
  return { ...out, allDailySp: 20 };
});

app.post('/v1/:kind/quests/claim', { preHandler: authenticate, config: { rateLimit: { max: 60, timeWindow: '1 minute' } } }, async (req) => {
  const kind = kindOf(req);
  const id = String(req.body?.id ?? '');
  const period = req.body?.period === 'week' ? 'week' : 'day';
  const cur = await questsOf(req.userId, kind);
  const list = period === 'week' ? cur.weekly : cur.daily;
  const quest = list.find((x) => x.id === id);
  if (!quest) throw httpError(404, 'not_found');
  if (!quest.done) throw httpError(409, 'not_done');
  const key = period === 'week' ? cur.week : cur.day;
  const fresh = await award(req.userId, kind, `q:${period}:${key}:${id}`, 0, quest.sp);
  let bonus = 0;
  if (fresh && period === 'day') {
    const again = await questsOf(req.userId, kind);
    if (again.daily.every((x) => x.claimed) && await award(req.userId, kind, `q:all:${again.day}:all`, 0, 20)) bonus = 20;
  }
  await syncProgress(req.userId, kind).catch(() => {});
  return { ok: true, fresh, sp: fresh ? quest.sp : 0, bonus };
});

// ---------------------------------------------------------------- quiz (five questions a day)

const QUIZ_N = 5;
const QUIZ_SP = 10;
const QUIZ_PERFECT = 25;

function makeQuestions(cards, r) {
  const pool_ = shuffle(cards, r);
  const used = new Set();
  const take = (f) => { const c = pool_.find((x) => !used.has(x.id) && f(x)); if (c) used.add(c.id); return c; };
  const out = [];
  const add = (text, textEn, options, correct, cover) => out.push({ text, textEn, options, a: correct, cover: cover ?? null });
  const years = (c) => {
    const set = new Set([c.year]);
    let guard = 0;
    while (set.size < 4 && guard++ < 50) set.add(Math.max(1950, Math.min(new Date().getUTCFullYear() + 1, c.year + Math.round((r() - 0.5) * 16))));
    const opts = shuffle([...set].slice(0, 4), r);
    return [opts.map(String), opts.indexOf(c.year)];
  };
  for (const kindQ of ['year', 'older', 'rating', 'type', 'year']) {
    if (kindQ === 'year') {
      const c = take((x) => x.year);
      if (c) { const [o, a] = years(c); add(`В каком году вышел «${c.title}»?`, `In which year was “${c.title}” released?`, o, a, c.cover); }
    } else if (kindQ === 'older') {
      const a = take((x) => x.year); const b = take((x) => x.year && a && x.year !== a.year);
      if (a && b) { const first = r() < 0.5 ? [a, b] : [b, a]; const older = a.year < b.year ? a : b;
        add('Что вышло раньше?', 'Which came out first?', first.map((x) => x.title), first.indexOf(older), null); }
    } else if (kindQ === 'rating') {
      const a = take((x) => x.score); const b = take((x) => x.score && a && Math.abs(x.score - a.score) >= 0.4);
      if (a && b) { const first = r() < 0.5 ? [a, b] : [b, a]; const higher = a.score > b.score ? a : b;
        add('У какого выше оценка на TMDB?', 'Which has the higher TMDB score?', first.map((x) => x.title), first.indexOf(higher), null); }
    } else if (kindQ === 'type') {
      const c = take((x) => x.type);
      if (c) add(`«${c.title}» — это...`, `“${c.title}” is...`, ['Фильм', 'Сериал'], c.type === 'series' ? 1 : 0, c.cover);
    }
    if (out.length >= QUIZ_N) break;
  }
  while (out.length < QUIZ_N) {
    const c = take((x) => x.year);
    if (!c) break;
    const [o, a] = years(c);
    add(`В каком году вышел «${c.title}»?`, `In which year was “${c.title}” released?`, o, a, c.cover);
  }
  return out.slice(0, QUIZ_N);
}

async function quizDay(kind, day) {
  const have = (await pool.query('SELECT questions FROM media_quiz_days WHERE kind = $1 AND day = $2', [kind, day])).rows[0];
  if (have) return have.questions;
  if (kind !== 'movies') return null;
  const cards = await quizCards();
  if (cards.length < 14) return null;
  const qs = makeQuestions(cards, seeded(`quiz:${kind}:${day}`));
  if (qs.length < QUIZ_N) return null;
  await pool.query('INSERT INTO media_quiz_days (kind, day, questions) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING', [kind, day, JSON.stringify(qs)]);
  return qs;
}

async function quizView(userId, kind) {
  const day = mskDay();
  const qs = await quizDay(kind, day);
  if (!qs) return { available: false, day };
  const ans = (await pool.query('SELECT idx, choice, correct FROM media_quiz_answers WHERE user_id = $1 AND kind = $2 AND day = $3', [userId, kind, day])).rows;
  const byIdx = new Map(ans.map((x) => [x.idx, x]));
  const score = ans.filter((x) => x.correct).length;
  return {
    available: true, day, total: qs.length, score, done: ans.length >= qs.length, perfectSp: QUIZ_PERFECT, sp: QUIZ_SP,
    questions: qs.map((x, i) => {
      const a = byIdx.get(i);
      return { text: x.text, textEn: x.textEn, options: x.options, cover: x.cover, answered: Boolean(a), choice: a?.choice ?? null, correct: a ? x.a : null };
    }),
  };
}

app.get('/v1/:kind/quiz', { preHandler: authenticate }, async (req) => quizView(req.userId, kindOf(req)));

app.post('/v1/:kind/quiz/answer', { preHandler: authenticate, config: { rateLimit: { max: 40, timeWindow: '1 minute' } } }, async (req) => {
  const kind = kindOf(req);
  const day = mskDay();
  const qs = await quizDay(kind, day);
  if (!qs) throw httpError(409, 'quiz_unavailable');
  const i = req.body?.index;
  const choice = req.body?.choice;
  if (!Number.isInteger(i) || i < 0 || i >= qs.length || !Number.isInteger(choice) || choice < 0 || choice >= qs[i].options.length) throw httpError(400, 'invalid_answer');
  const correct = qs[i].a === choice;
  const ins = await pool.query(
    'INSERT INTO media_quiz_answers (user_id, kind, day, idx, choice, correct) VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT DO NOTHING', [req.userId, kind, day, i, choice, correct]);
  if (!ins.rowCount) throw httpError(409, 'already_answered');
  if (correct) await award(req.userId, kind, `quiz:${day}`, i, QUIZ_SP);
  const view = await quizView(req.userId, kind);
  if (view.done && view.score === view.total) await award(req.userId, kind, `quiz:${day}`, 9, QUIZ_PERFECT);
  await syncProgress(req.userId, kind).catch(() => {});
  return { correct, answer: qs[i].a, score: view.score, done: view.done };
});

// ---------------------------------------------------------------- the wheel (one spin a day)

const WHEEL = [{ sp: 5, w: 30 }, { sp: 10, w: 28 }, { sp: 15, w: 20 }, { sp: 25, w: 12 }, { sp: 50, w: 7 }, { sp: 100, w: 3 }];

app.get('/v1/:kind/wheel', { preHandler: authenticate }, async (req) => {
  const kind = kindOf(req);
  const day = mskDay();
  const r = (await pool.query('SELECT prize FROM media_wheel WHERE user_id = $1 AND kind = $2 AND day = $3', [req.userId, kind, day])).rows[0];
  const spins = (await pool.query('SELECT count(*)::int AS n FROM media_wheel WHERE user_id = $1 AND kind = $2', [req.userId, kind])).rows[0].n;
  return { spun: Boolean(r), prize: r?.prize ?? null, spins, prizes: WHEEL.map((x) => x.sp), nextAt: addDays(day, 1) };
});

app.post('/v1/:kind/wheel/spin', { preHandler: authenticate, config: { rateLimit: { max: 20, timeWindow: '1 minute' } } }, async (req) => {
  const kind = kindOf(req);
  const day = mskDay();
  let roll = Math.random() * WHEEL.reduce((s, x) => s + x.w, 0);
  let prize = WHEEL[0].sp;
  for (const x of WHEEL) { if (roll < x.w) { prize = x.sp; break; } roll -= x.w; }
  const ins = await pool.query('INSERT INTO media_wheel (user_id, kind, day, prize) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING', [req.userId, kind, day, prize]);
  if (!ins.rowCount) throw httpError(409, 'already_spun');
  await award(req.userId, kind, 'wheel', dayNumber(day), prize);
  await syncProgress(req.userId, kind).catch(() => {});
  return { prize, index: WHEEL.findIndex((x) => x.sp === prize) };
});

// ---------------------------------------------------------------- cosmetics

const C = (...c) => c;
const FRAMES = [
  { code: 'f_reel', ru: 'Киноплёнка', en: 'Film reel', style: 'dots', colors: C('#FFD36A', '#2A2A3A'), need: ['level', 2], hintRu: 'Достигни 2 уровня', hintEn: 'Reach level 2' },
  { code: 'f_spot', ru: 'Прожектор', en: 'Spotlight', style: 'sweep', colors: C('#FFFFFF', '#3EE0FF'), need: ['level', 6], hintRu: 'Достигни 6 уровня', hintEn: 'Reach level 6' },
  { code: 'f_clap', ru: 'Хлопушка', en: 'Clapperboard', style: 'double', colors: C('#FFFFFF', '#1B1B26'), need: ['done', 10], hintRu: 'Заверши 10', hintEn: 'Finish 10' },
  { code: 'f_gold', ru: 'Золотая плёнка', en: 'Golden film', style: 'pulse', colors: C('#FFD36A', '#FF9F3D'), need: ['done', 50], hintRu: 'Заверши 50', hintEn: 'Finish 50' },
  { code: 'f_crown', ru: 'Корона критика', en: 'Critic’s crown', style: 'double', colors: C('#FFD36A', '#FF5A6A'), need: ['reviews', 10], hintRu: 'Напиши 10 отзывов', hintEn: 'Write 10 reviews' },
  { code: 'f_neon', ru: 'Неон', en: 'Neon', style: 'sweep', colors: C('#FF4FD8', '#3EE0FF', '#7A4DFF'), need: ['level', 20], hintRu: 'Достигни 20 уровня', hintEn: 'Reach level 20' },
];
const BACKGROUNDS = [
  { code: 'b_curtain', ru: 'Шторы кинотеатра', en: 'Cinema curtains', style: 'stripes', colors: C('#7A1F2B', '#C23A4B'), need: ['level', 3], hintRu: 'Достигни 3 уровня', hintEn: 'Reach level 3' },
  { code: 'b_night', ru: 'Ночной сеанс', en: 'Late show', style: 'stars', colors: C('#0B1030', '#3E4C9E'), need: ['done', 5], hintRu: 'Заверши 5', hintEn: 'Finish 5' },
  { code: 'b_screen', ru: 'Большой экран', en: 'Big screen', style: 'glow', colors: C('#3EE0FF', '#4F7CFF'), need: ['hours', 25], hintRu: '25 часов у экрана', hintEn: '25 hours' },
  { code: 'b_grid', ru: 'Режиссёрская', en: 'Directors’ room', style: 'grid', colors: C('#1B2A44', '#4F7CFF'), need: ['people', 10], hintRu: '10 разных режиссёров или авторов', hintEn: '10 different directors or authors' },
  { code: 'b_pop', ru: 'Попкорн', en: 'Popcorn', style: 'stripes', colors: C('#FFE9A8', '#FF8A5B'), need: ['series', 5], hintRu: 'Заверши 5 сериалов', hintEn: 'Finish 5 series' },
  { code: 'b_gold', ru: 'Золотой час', en: 'Golden hour', style: 'gradient', colors: C('#FFD36A', '#FF7A59'), need: ['done', 100], hintRu: 'Заверши 100', hintEn: 'Finish 100' },
];
const BADGES = [
  { code: 'e_clap', ru: 'Дебют', en: 'Debut', emoji: '🎬', need: ['done', 1], hintRu: 'Заверши первое', hintEn: 'Finish your first' },
  { code: 'e_corn', ru: 'Зритель', en: 'Viewer', emoji: '🍿', need: ['done', 3], hintRu: 'Заверши 3', hintEn: 'Finish 3' },
  { code: 'e_tv', ru: 'Сериаломан', en: 'Series fan', emoji: '📺', need: ['series', 3], hintRu: 'Заверши 3 сериала', hintEn: 'Finish 3 series' },
  { code: 'e_film', ru: 'Киноман', en: 'Film buff', emoji: '🎞️', need: ['done', 25], hintRu: 'Заверши 25', hintEn: 'Finish 25' },
  { code: 'e_mask', ru: 'Разносторонний', en: 'Versatile', emoji: '🎭', need: ['genres', 5], hintRu: '5 разных жанров', hintEn: '5 different genres' },
  { code: 'e_star', ru: 'Оценщик', en: 'Rater', emoji: '⭐', need: ['rated', 10], hintRu: 'Поставь 10 оценок', hintEn: 'Give 10 ratings' },
  { code: 'e_pen', ru: 'Рецензент', en: 'Reviewer', emoji: '✍️', need: ['reviews', 3], hintRu: 'Напиши 3 отзыва', hintEn: 'Write 3 reviews' },
  { code: 'e_brain', ru: 'Эрудит', en: 'Brainiac', emoji: '🧠', need: ['quiz', 10], hintRu: '10 верных ответов в викторине', hintEn: '10 right quiz answers' },
  { code: 'e_wheel', ru: 'Везунчик', en: 'Lucky', emoji: '🎡', need: ['spins', 7], hintRu: 'Крути колесо 7 дней', hintEn: 'Spin the wheel on 7 days' },
  { code: 'e_puzzle', ru: 'Бинго-мастер', en: 'Bingo master', emoji: '🧩', need: ['lines', 3], hintRu: 'Собери 3 линии бинго', hintEn: 'Complete 3 bingo lines' },
  { code: 'e_cup', ru: 'Чемпион', en: 'Champion', emoji: '🏆', need: ['level', 30], hintRu: 'Достигни 30 уровня', hintEn: 'Reach level 30' },
];
const BOOK_SWAP = { '🎬': '📖', '🍿': '📚', '📺': '📕', '🎞️': '🔖' };

async function holidayStatsOf(userId, kind) {
  const r = (await pool.query(
    `SELECT (SELECT count(*) FROM media_days WHERE user_id = $1 AND kind = $2 AND day BETWEEN $3::date AND $4::date)::int AS "holidayDays",
            (SELECT count(*) FROM media_library WHERE user_id = $1 AND kind = $2 AND status = 'completed' AND finished_at BETWEEN $3::date AND $4::date)::int AS "holidayCompleted",
            (SELECT count(*) FROM media_days WHERE user_id = $1 AND kind = $2 AND day IN ('2026-12-31', '2027-01-01'))::int AS "nyEve",
            (SELECT count(*) FROM media_doors WHERE user_id = $1 AND kind = $2 AND season = $5)::int AS "adventDoors"`,
    [userId, kind, HOLIDAY.from, HOLIDAY.to, HOLIDAY.key])).rows[0];
  return r;
}

const allCosmetics = (kind) => ({
  frames: [...FRAMES, ...HOLIDAY_ITEMS.frames.map((x) => ({ ...x, holiday: true }))],
  backgrounds: [...BACKGROUNDS, ...HOLIDAY_ITEMS.backgrounds.map((x) => ({ ...x, holiday: true }))],
  badges: [...BADGES, ...HOLIDAY_ITEMS.badges.map((x) => ({ ...x, holiday: true }))].map((b) => (kind === 'books' && BOOK_SWAP[b.emoji] ? { ...b, emoji: BOOK_SWAP[b.emoji] } : b)),
});

function cosView(list, vals, today) {
  return list.map((x) => {
    const have = vals[x.need[0]] ?? 0;
    const unlocked = have >= x.need[1];
    return {
      code: x.code, ru: x.ru, en: x.en, style: x.style ?? null, colors: x.colors ?? null, emoji: x.emoji ?? null,
      hintRu: x.hintRu, hintEn: x.hintEn, unlocked, have: Math.min(have, x.need[1]), goal: x.need[1], holiday: Boolean(x.holiday),
      hidden: Boolean(x.holiday) && !unlocked && !decorOn(today),
    };
  }).filter((x) => !x.hidden);
}

async function cosmeticsOf(userId, kind) {
  const st = await statsOf(userId, kind);
  const vals = { ...st, ...(await holidayStatsOf(userId, kind)) };
  const all = allCosmetics(kind);
  const today = mskDay();
  const f = (await pool.query('SELECT frame, background, badge FROM media_flair WHERE user_id = $1 AND kind = $2', [userId, kind])).rows[0] ?? {};
  const view = { frames: cosView(all.frames, vals, today), backgrounds: cosView(all.backgrounds, vals, today), badges: cosView(all.badges, vals, today) };
  const ok = (list, code) => (code && list.find((x) => x.code === code && x.unlocked) ? code : null);
  return { ...view, chosen: { frame: ok(view.frames, f.frame), background: ok(view.backgrounds, f.background), badge: ok(view.badges, f.badge) } };
}

async function flairOf(userId, kind) {
  const c = await cosmeticsOf(userId, kind);
  const one = (list, code) => { const x = list.find((y) => y.code === code); return x ? { code: x.code, ru: x.ru, en: x.en, style: x.style, colors: x.colors, emoji: x.emoji } : null; };
  return { frame: one(c.frames, c.chosen.frame), background: one(c.backgrounds, c.chosen.background), badge: one(c.badges, c.chosen.badge) };
}

app.get('/v1/:kind/cosmetics', { preHandler: authenticate }, async (req) => cosmeticsOf(req.userId, kindOf(req)));

app.put('/v1/:kind/cosmetics', { preHandler: authenticate }, async (req) => {
  const kind = kindOf(req);
  const slot = String(req.body?.slot ?? '');
  const code = req.body?.code === null ? null : String(req.body?.code ?? '');
  if (!['frame', 'background', 'badge'].includes(slot)) throw httpError(400, 'invalid_slot');
  if (code !== null) {
    const c = await cosmeticsOf(req.userId, kind);
    const list = slot === 'frame' ? c.frames : slot === 'background' ? c.backgrounds : c.badges;
    if (!list.some((x) => x.code === code && x.unlocked)) throw httpError(409, 'locked');
  }
  await pool.query(
    `INSERT INTO media_flair (user_id, kind, ${slot}) VALUES ($1, $2, $3) ON CONFLICT (user_id, kind) DO UPDATE SET ${slot} = EXCLUDED.${slot}`, [req.userId, kind, code]);
  return cosmeticsOf(req.userId, kind);
});

app.get('/v1/:kind/users/:id/flair', { preHandler: authenticate }, async (req) => {
  const kind = kindOf(req);
  if (!UUID_RE.test(req.params.id)) throw httpError(404, 'not_found');
  const st = await statsOf(req.params.id, kind);
  return { flair: await flairOf(req.params.id, kind), level: st.level };
});

// ---------------------------------------------------------------- profile (points, level, season, bingo in one call)

app.get('/v1/:kind/profile', { preHandler: authenticate }, async (req) => {
  const kind = kindOf(req);
  const day = mskDay();
  await pool.query('INSERT INTO media_days (user_id, kind, day) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING', [req.userId, kind, day]);
  const streak = await streakOf(req.userId, kind).catch(() => null);
  const st = await syncProgress(req.userId, kind);
  const reached = (await pool.query(`SELECT count(*)::int AS n FROM media_bonus WHERE user_id = $1 AND kind = $2 AND source = $3`, [req.userId, kind, `season:${day.slice(0, 7)}`])).rows[0].n;
  const floor = LEVELS[Math.min(st.level, LEVELS.length) - 1];
  const nextFloor = st.level < LEVELS.length ? LEVELS[st.level] : null;
  return {
    mp: st.mp, level: st.level, floor, nextFloor, season: seasonInfo(st, reached),
    flair: await flairOf(req.userId, kind),
    unread: (await pool.query(`SELECT count(*)::int AS n FROM notifications WHERE user_id = $1 AND read_at IS NULL AND kind LIKE 'media\\_%' AND payload->>'kind' = $2`, [req.userId, kind])).rows[0].n,
    streak,
    stats: { done: st.done, films: st.films, series: st.series, hours: st.hours, episodes: st.episodes, reviews: st.reviews, rated: st.rated, month: st.month },
  };
});

app.get('/v1/:kind/achievements', { preHandler: authenticate }, async (req) => {
  const kind = kindOf(req);
  const st = await syncProgress(req.userId, kind);
  const cats = describeCats(st, kind);
  return { items: cats, tierSp: TIER_SP };
});

app.get('/v1/:kind/levels', { preHandler: authenticate }, async (req) => {
  const kind = kindOf(req);
  const st = await statsOf(req.userId, kind);
  const unlock = {};
  for (const x of [...FRAMES, ...BACKGROUNDS, ...BADGES]) if (x.need[0] === 'level') (unlock[x.need[1]] ??= []).push(x.emoji ?? x.ru);
  return { mp: st.mp, level: st.level, thresholds: LEVELS, unlocks: unlock };
});

app.get('/v1/:kind/bingo', { preHandler: authenticate }, async (req) => {
  const kind = kindOf(req);
  await syncProgress(req.userId, kind).catch(() => {});
  return { ...(await bingoOf(req.userId, kind)), lineSp: 40, fullSp: 200, endsAt: nextMonthStart(mskDay()) };
});

// ---------------------------------------------------------------- year summary and diary

const hoursOf = (e) => (e.type === 'series' ? (e.progress ?? 0) * 0.75 : (e.size ?? 0) / 60);

app.get('/v1/:kind/year', { preHandler: authenticate }, async (req) => {
  const kind = kindOf(req);
  const y = intParam(req.query?.year, new Date().getUTCFullYear(), 2100);
  const rows = (await pool.query(
    `SELECT item_id, title, cover, year, type, genres, people, size, progress, rating, to_char(finished_at, 'YYYY-MM-DD') AS d
       FROM media_library WHERE user_id = $1 AND kind = $2 AND status = 'completed' AND extract(year FROM finished_at) = $3 ORDER BY finished_at`,
    [req.userId, kind, y])).rows;
  const months = Array(12).fill(0);
  const genres = new Map(); const people = new Map();
  let hours = 0; let films = 0; let series = 0; const rated = [];
  for (const e of rows) {
    months[Number(e.d.slice(5, 7)) - 1]++;
    hours += hoursOf(e);
    if (e.type === 'series') series++; else films++;
    for (const g of e.genres ?? []) genres.set(g, (genres.get(g) ?? 0) + 1);
    for (const p of e.people ?? []) people.set(p, (people.get(p) ?? 0) + 1);
    if (e.rating) rated.push(e);
  }
  const days = [...new Set(rows.map((e) => e.d))].sort();
  let best = 0; let run = 0; let prev = null;
  for (const d of days) { run = prev && dayNumber(d) - dayNumber(prev) === 1 ? run + 1 : 1; best = Math.max(best, run); prev = d; }
  const top = (m, n) => [...m.entries()].sort((a, b) => b[1] - a[1]).slice(0, n).map(([name, count]) => ({ name, count }));
  const card = (e) => e && ({ id: e.item_id, title: e.title, cover: e.cover, year: e.year, rating: e.rating, date: e.d, type: e.type });
  const busiest = months.indexOf(Math.max(...months));
  const reviews = (await pool.query('SELECT count(*)::int AS n FROM media_reviews WHERE user_id = $1 AND kind = $2 AND extract(year FROM created_at) = $3', [req.userId, kind, y])).rows[0].n;
  const eps = kind === 'movies' ? (await pool.query('SELECT count(*)::int AS n FROM media_episodes WHERE user_id = $1 AND extract(year FROM watched_at) = $2', [req.userId, y])).rows[0].n : 0;
  return {
    year: y, done: rows.length, films, series, hours: Math.round(hours), episodes: eps, reviews, months, busiestMonth: rows.length ? busiest + 1 : null,
    genres: top(genres, 6), people: top(people, 5), streak: best,
    avgRating: rated.length ? Math.round((rated.reduce((s, e) => s + e.rating, 0) / rated.length) * 10) / 10 : null,
    best: rated.sort((a, b) => b.rating - a.rating || (b.d > a.d ? 1 : -1)).slice(0, 5).map(card),
    longest: card([...rows].sort((a, b) => (b.size ?? 0) - (a.size ?? 0))[0]),
    first: card(rows[0]), last: card(rows[rows.length - 1]),
  };
});

app.get('/v1/:kind/diary', { preHandler: authenticate }, async (req) => {
  const kind = kindOf(req);
  const y = intParam(req.query?.year, new Date().getUTCFullYear(), 2100);
  const mo = intParam(req.query?.month, 0, 12);
  const rows = (await pool.query(
    `SELECT item_id, title, cover, year, type, genres, rating, notes, size, progress, to_char(finished_at, 'YYYY-MM-DD') AS d
       FROM media_library WHERE user_id = $1 AND kind = $2 AND status = 'completed' AND extract(year FROM finished_at) = $3
        AND ($4 = 0 OR extract(month FROM finished_at) = $4) ORDER BY finished_at DESC, updated_at DESC LIMIT 500`,
    [req.userId, kind, y, mo])).rows;
  const genres = new Map(); const decades = new Map(); let hours = 0;
  for (const e of rows) {
    hours += hoursOf(e);
    for (const g of e.genres ?? []) genres.set(g, (genres.get(g) ?? 0) + 1);
    if (e.year) { const d = `${Math.floor(e.year / 10) * 10}-е`; decades.set(d, (decades.get(d) ?? 0) + 1); }
  }
  const top = (m, n) => [...m.entries()].sort((a, b) => b[1] - a[1]).slice(0, n).map(([name, count]) => ({ name, count }));
  return {
    year: y, month: mo, count: rows.length, hours: Math.round(hours), genres: top(genres, 8), decades: top(decades, 8),
    items: rows.map((e) => ({ id: e.item_id, title: e.title, cover: e.cover, year: e.year, type: e.type, rating: e.rating, notes: e.notes, date: e.d, genres: e.genres ?? [] })),
  };
});

// ---------------------------------------------------------------- community

const COMMUNITY_SP = 30;

async function communityOf(kind, userId) {
  const d = mskDay();
  const [tot, month, topItems, topGenres, me, active] = await Promise.all([
    pool.query(`SELECT count(DISTINCT l.user_id)::int AS users, count(*) FILTER (WHERE l.status = 'completed')::int AS done FROM media_library l JOIN users u ON u.id = l.user_id WHERE l.kind = $1 AND u.banned_at IS NULL`, [kind]),
    pool.query(`SELECT count(*)::int AS done, count(DISTINCT l.user_id)::int AS users FROM media_library l JOIN users u ON u.id = l.user_id
                 WHERE l.kind = $1 AND l.status = 'completed' AND l.finished_at >= $2::date AND l.finished_at < $3::date AND u.banned_at IS NULL`, [kind, monthStart(d), nextMonthStart(d)]),
    pool.query(`SELECT l.item_id, max(l.title) AS title, max(l.cover) AS cover, count(*)::int AS n FROM media_library l JOIN users u ON u.id = l.user_id
                 WHERE l.kind = $1 AND l.status = 'completed' AND l.finished_at >= $2::date AND l.finished_at < $3::date AND u.banned_at IS NULL
                 GROUP BY l.item_id ORDER BY n DESC, max(l.updated_at) DESC LIMIT 8`, [kind, monthStart(d), nextMonthStart(d)]),
    pool.query(`SELECT g AS name, count(*)::int AS n FROM media_library l JOIN users u ON u.id = l.user_id, jsonb_array_elements_text(coalesce(l.genres, '[]'::jsonb)) g
                 WHERE l.kind = $1 AND l.status = 'completed' AND l.finished_at >= $2::date AND l.finished_at < $3::date AND u.banned_at IS NULL
                 GROUP BY g ORDER BY n DESC LIMIT 6`, [kind, monthStart(d), nextMonthStart(d)]),
    pool.query(`SELECT count(*)::int AS n FROM media_library WHERE user_id = $1 AND kind = $2 AND status = 'completed' AND finished_at >= $3::date AND finished_at < $4::date`, [userId, kind, monthStart(d), nextMonthStart(d)]),
    pool.query(`SELECT count(DISTINCT user_id)::int AS n FROM media_days WHERE kind = $1 AND day >= $2::date`, [kind, addDays(d, -30)]),
  ]);
  const goal = Math.max(30, active.rows[0].n * 4);
  const done = month.rows[0].done;
  const claimed = (await pool.query('SELECT 1 FROM media_bonus WHERE user_id = $1 AND kind = $2 AND source = $3', [userId, kind, `community:${d.slice(0, 7)}`])).rowCount > 0;
  return {
    month: d.slice(0, 7), users: tot.rows[0].users, done: tot.rows[0].done, monthDone: done, monthUsers: month.rows[0].users,
    goal, reached: done >= goal, claimed, canClaim: done >= goal && !claimed && me.rows[0].n >= 1, sp: COMMUNITY_SP, mine: me.rows[0].n,
    topItems: topItems.rows.map((x) => ({ id: x.item_id, title: x.title, cover: x.cover, count: x.n })),
    topGenres: topGenres.rows.map((x) => ({ name: x.name, count: x.n })),
  };
}

app.get('/v1/:kind/community', { preHandler: authenticate }, async (req) => communityOf(kindOf(req), req.userId));

app.post('/v1/:kind/community/claim', { preHandler: authenticate }, async (req) => {
  const kind = kindOf(req);
  const c = await communityOf(kind, req.userId);
  if (!c.canClaim) throw httpError(409, 'not_available');
  const fresh = await award(req.userId, kind, `community:${c.month}`, 0, COMMUNITY_SP);
  await syncProgress(req.userId, kind).catch(() => {});
  return { ok: true, fresh, sp: fresh ? COMMUNITY_SP : 0 };
});

// Top players of the month / the year / all time, everyone (friends are in /leaders).
app.get('/v1/:kind/top', { preHandler: authenticate }, async (req) => {
  const kind = kindOf(req);
  const scope = ['month', 'year', 'all'].includes(req.query?.scope) ? req.query.scope : 'month';
  const d = mskDay();
  const from = scope === 'month' ? monthStart(d) : scope === 'year' ? `${d.slice(0, 4)}-01-01` : '1900-01-01';
  const r = await pool.query(
    `SELECT u.id, ${NAME_SQL} AS name, u.avatar_at, count(*)::int AS n FROM media_library l JOIN users u ON u.id = l.user_id
      WHERE l.kind = $1 AND l.status = 'completed' AND l.finished_at >= $2::date AND u.banned_at IS NULL AND u.library_public
      GROUP BY u.id ORDER BY n DESC, u.created_at LIMIT 20`, [kind, from]);
  return { scope, items: r.rows.map((x, i) => ({ rank: i + 1, id: x.id, name: x.name, avatarVersion: avatarVersion(x.avatar_at), count: x.n, me: x.id === req.userId })) };
});

// ---------------------------------------------------------------- the New Year calendar

const doorStatus = (n, opened, today) => {
  const d = doorOf(n);
  if (opened.has(n)) return 'opened';
  if (d.date > today) return 'locked';
  if (today > doorOf(HOLIDAY.adventDays).date) return 'missed';
  return d.date === today ? 'today' : 'late';
};

app.get('/v1/:kind/holiday', { preHandler: authenticate }, async (req) => {
  const kind = kindOf(req);
  const today = mskDay();
  const opened = new Set((await pool.query('SELECT day FROM media_doors WHERE user_id = $1 AND kind = $2 AND season = $3', [req.userId, kind, HOLIDAY.key])).rows.map((x) => x.day));
  const doors = Array.from({ length: HOLIDAY.adventDays }, (_, i) => {
    const d = doorOf(i + 1);
    const state = doorStatus(d.day, opened, today);
    const shown = state === 'opened' || ['2026-12-31', '2027-01-01', '2027-01-07'].includes(d.date);
    return { day: d.day, date: d.date, state, emoji: shown ? d.emoji : null, sp: state === 'opened' ? d.sp : null };
  });
  const stats = await holidayStatsOf(req.userId, kind);
  const need = (x) => ({ code: x.code, ru: x.ru, en: x.en, style: x.style ?? null, colors: x.colors ?? null, emoji: x.emoji ?? null, hintRu: x.hintRu, hintEn: x.hintEn, goal: x.need[1], have: Math.min(stats[x.need[0]] ?? 0, x.need[1]) });
  return {
    key: HOLIDAY.key, today, decor: decorOn(today), active: holidayOn(today), decorFrom: HOLIDAY.decorFrom, decorTo: HOLIDAY.decorTo,
    advent: { from: HOLIDAY.adventFrom, days: HOLIDAY.adventDays, opened: opened.size, doors },
    items: { frames: HOLIDAY_ITEMS.frames.map(need), backgrounds: HOLIDAY_ITEMS.backgrounds.map(need), badges: HOLIDAY_ITEMS.badges.map(need) },
  };
});

app.post('/v1/:kind/holiday/doors/:day', { preHandler: authenticate, config: { rateLimit: { max: 30, timeWindow: '1 minute' } } }, async (req) => {
  const kind = kindOf(req);
  const n = Number(req.params.day);
  if (!Number.isInteger(n) || n < 1 || n > HOLIDAY.adventDays) throw httpError(404, 'not_found');
  const today = mskDay();
  const d = doorOf(n);
  if (d.date > today) throw httpError(409, 'door_locked');
  if (today > doorOf(HOLIDAY.adventDays).date) throw httpError(409, 'calendar_over');
  const r = await pool.query('INSERT INTO media_doors (user_id, kind, season, day) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING', [req.userId, kind, HOLIDAY.key, n]);
  if (r.rowCount) await award(req.userId, kind, `advent:${HOLIDAY.key}`, n, d.sp);
  const opened = (await pool.query('SELECT count(*)::int AS n FROM media_doors WHERE user_id = $1 AND kind = $2 AND season = $3', [req.userId, kind, HOLIDAY.key])).rows[0].n;
  await syncProgress(req.userId, kind).catch(() => {});
  return { day: n, sp: d.sp, emoji: d.emoji, ru: d.ru, en: d.en, fresh: r.rowCount > 0, opened };
});


// ---------------------------------------------------------------- notifications of the app (kept apart from Svaga Archive's)

app.get('/v1/:kind/notifications', { preHandler: authenticate }, async (req) => {
  const kind = kindOf(req);
  const offset = intParam(req.query?.offset, 0, 2000);
  const r = await pool.query(
    `SELECT id, kind, payload, read_at, created_at FROM notifications
      WHERE user_id = $1 AND kind LIKE 'media\\_%' AND payload->>'kind' = $2 ORDER BY id DESC LIMIT 40 OFFSET $3`, [req.userId, kind, offset]);
  const unread = (await pool.query(
    `SELECT count(*)::int AS n FROM notifications WHERE user_id = $1 AND read_at IS NULL AND kind LIKE 'media\\_%' AND payload->>'kind' = $2`, [req.userId, kind])).rows[0].n;
  return { unread, items: r.rows.map((n) => ({ id: Number(n.id), kind: n.kind, payload: n.payload, read: Boolean(n.read_at), createdAt: n.created_at })) };
});

app.post('/v1/:kind/notifications/read', { preHandler: authenticate }, async (req) => {
  const kind = kindOf(req);
  await pool.query(
    `UPDATE notifications SET read_at = now() WHERE user_id = $1 AND read_at IS NULL AND kind LIKE 'media\\_%' AND payload->>'kind' = $2`, [req.userId, kind]);
  return { ok: true };
});

app.delete('/v1/:kind/notifications', { preHandler: authenticate }, async (req) => {
  const kind = kindOf(req);
  const r = await pool.query(
    `DELETE FROM notifications WHERE user_id = $1 AND read_at IS NOT NULL AND kind LIKE 'media\\_%' AND payload->>'kind' = $2`, [req.userId, kind]);
  return { ok: true, removed: r.rowCount };
});

// ---------------------------------------------------------------- changes in the library update the numbers

app.addHook('onResponse', async (req, reply) => {
  if (reply.statusCode >= 300 || !req.userId) return;
  const url = req.routeOptions?.url ?? '';
  const m = req.method;
  const hit = (m === 'PUT' && (url === '/v1/:kind/library/:item' || url === '/v1/movies/items/:item/episodes' || url === '/v1/:kind/items/:item/review'))
    || (m === 'DELETE' && url === '/v1/:kind/library/:item');
  if (!hit) return;
  const kind = req.params?.kind ?? 'movies';
  if (!KINDS.has(kind)) return;
  syncProgress(req.userId, kind).catch((e) => req.log.warn({ err: e?.message }, 'media sync failed'));
});
