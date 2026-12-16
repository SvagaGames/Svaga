// Seasonal quest events: Halloween, winter holidays, Cosmonautics Day, console jubilee weeks,
// the Svaga Archive birthday and the monthly community goal. Every event is built from its id
// (halloween-2027, jubilee-130-2027, goal-2026-12...), so nothing has to be added by hand each year.
// Tasks count what the player does inside the event window; achievements stay in the profile forever.
import { app, pool, env, httpError, authenticate, requireCreator, notify, NAME_SQL, avatarVersion, CUSTOM_ID_BASE } from './core.js';
import { igdbQuery, catalogConfigured } from './catalog.js';
import { EVENTS, HIDDEN_PUBLIC_EVENTS, lockOf, ceremonyOf, confirmedOf, windowOf, loadSchedule } from './events.js';

const MSK = 3 * 3600000;
const DAY = 86400000;
/** Midnight in Moscow of y-m-d, as a UTC timestamp. */
const mskMidnight = (y, m, d) => Date.UTC(y, m - 1, d) - MSK;
const mskYear = (t = Date.now()) => new Date(t + MSK).getUTCFullYear();

const THEME_HORROR = 19;
const THEME_SCIFI = 18;
const PLAT_8BIT = [18, 99, 64, 33, 22, 84, 35, 59];
const PLAT_16BIT = [19, 58, 29, 86, 78, 30];

const MONTHS_RU = ['январь', 'февраль', 'март', 'апрель', 'май', 'июнь', 'июль', 'август', 'сентябрь', 'октябрь', 'ноябрь', 'декабрь'];
const MONTHS_EN = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

// Consoles for jubilee weeks: the first launch day anywhere, and its IGDB platforms (Famicom + NES count as one).
const JUBILEES = [
  ['59', 'Atari 2600', 1977, '09-11', [59]],
  ['307', 'Game & Watch', 1980, '04-28', [307]],
  ['18', 'Famicom / NES', 1983, '07-15', [99, 18]],
  ['84', 'Sega SG-1000', 1983, '07-15', [84]],
  ['64', 'Sega Master System', 1985, '10-20', [64]],
  ['86', 'PC Engine / TurboGrafx-16', 1987, '10-30', [86]],
  ['29', 'Sega Mega Drive', 1988, '10-29', [29]],
  ['33', 'Game Boy', 1989, '04-21', [33]],
  ['35', 'Sega Game Gear', 1990, '10-06', [35]],
  ['19', 'Super Famicom / SNES', 1990, '11-21', [58, 19]],
  ['78', 'Sega Mega-CD', 1991, '12-12', [78]],
  ['50', '3DO', 1993, '10-04', [50]],
  ['62', 'Atari Jaguar', 1993, '11-23', [62]],
  ['30', 'Sega 32X', 1994, '11-21', [30]],
  ['32', 'Sega Saturn', 1994, '11-22', [32]],
  ['7', 'PlayStation', 1994, '12-03', [7]],
  ['87', 'Virtual Boy', 1995, '07-21', [87]],
  ['4', 'Nintendo 64', 1996, '06-23', [4]],
  ['22', 'Game Boy Color', 1998, '10-21', [22]],
  ['23', 'Sega Dreamcast', 1998, '11-27', [23]],
  ['57', 'WonderSwan', 1999, '03-04', [57]],
  ['8', 'PlayStation 2', 2000, '03-04', [8]],
  ['24', 'Game Boy Advance', 2001, '03-21', [24]],
  ['21', 'Nintendo GameCube', 2001, '09-14', [21]],
  ['11', 'Xbox', 2001, '11-15', [11]],
  ['42', 'Nokia N-Gage', 2003, '10-07', [42]],
  ['20', 'Nintendo DS', 2004, '11-21', [20]],
  ['38', 'PlayStation Portable', 2004, '12-12', [38]],
  ['12', 'Xbox 360', 2005, '11-22', [12]],
  ['9', 'PlayStation 3', 2006, '11-11', [9]],
  ['5', 'Nintendo Wii', 2006, '11-19', [5]],
  ['37', 'Nintendo 3DS', 2011, '02-26', [37]],
  ['46', 'PlayStation Vita', 2011, '12-17', [46]],
  ['41', 'Nintendo Wii U', 2012, '11-18', [41]],
  ['48', 'PlayStation 4', 2013, '11-15', [48]],
  ['49', 'Xbox One', 2013, '11-22', [49]],
  ['130', 'Nintendo Switch', 2017, '03-03', [130]],
];

const yearsRu = (n) => {
  const a = n % 10;
  const b = n % 100;
  if (a === 1 && b !== 11) return `${n} год`;
  if (a >= 2 && a <= 4 && (b < 12 || b > 14)) return `${n} года`;
  return `${n} лет`;
};

// ---------- task and achievement helpers ----------
const task = (id, metric, need, ru, en, filter = {}) => ({ id, metric, need, ru, en, filter });
/** One achievement per task plus a gold one for all of them. */
function achievementsFor(tasks, all) {
  return [
    ...tasks.map((t) => ({ code: `t_${t.id}`, gold: false, ru: t.ach[0], en: t.ach[1], dRu: t.ru, dEn: t.en, emoji: t.ach[2], task: t.id })),
    { code: 'all', gold: true, ru: all[0], en: all[1], dRu: 'Выполнить все задания события', dEn: 'Complete every task of the event', emoji: all[2] },
  ];
}
const withAch = (t, ru, en, emoji) => ({ ...t, ach: [ru, en, emoji] });

// ---------- the Svaga Archive birthday ----------
let birthdayCache = null;
async function birthday() {
  if (birthdayCache) return birthdayCache;
  if (/^\d{2}-\d{2}$/.test(env.ANNIVERSARY_MD ?? '')) {
    const first = (await pool.query("SELECT extract(year FROM min(created_at) AT TIME ZONE 'Europe/Moscow')::int AS y FROM users")).rows[0]?.y;
    birthdayCache = { md: env.ANNIVERSARY_MD, year: first ?? null };
  } else {
    const r = (await pool.query(
      "SELECT to_char(min(created_at) AT TIME ZONE 'Europe/Moscow', 'MM-DD') AS md, extract(year FROM min(created_at) AT TIME ZONE 'Europe/Moscow')::int AS y FROM users")).rows[0];
    birthdayCache = r?.md ? { md: r.md, year: r.y } : { md: null, year: null };
  }
  return birthdayCache;
}

// ---------- event definitions ----------
/** Builds an event from its id; null when the id is not a valid event. */
export function questById(id, bday = birthdayCache) {
  let m;
  if ((m = /^halloween-(\d{4})$/.exec(id))) {
    const y = Number(m[1]);
    const tasks = [
      withAch(task('horror_done', 'completed', 1, 'Пройти хоррор', 'Complete a horror game', { theme: THEME_HORROR }), 'Пережил ночь', 'Survived the night', '🕯️'),
      withAch(task('horror_rated', 'rated', 3, 'Оценить 3 хоррора', 'Rate 3 horror games', { theme: THEME_HORROR }), 'Ценитель ужасов', 'Horror connoisseur', '🦇'),
      withAch(task('horror_added', 'added', 5, 'Добавить 5 хорроров в библиотеку', 'Add 5 horror games to the library', { theme: THEME_HORROR }), 'Полка страха', 'Shelf of fear', '🕸️'),
      withAch(task('retro_horror', 'completed', 1, 'Пройти хоррор, вышедший до 2000 года', 'Complete a horror game released before 2000', { theme: THEME_HORROR, maxYear: 1999 }), 'Старая школа страха', 'Old-school fright', '💀'),
    ];
    return {
      id, type: 'halloween', kind: 'quest', year: y, emoji: '🎃', colors: ['#FF7A1A', '#7B2CBF'],
      title: `Хэллоуин ${y}`, titleEn: `Halloween ${y}`,
      subtitle: 'Неделя хорроров: пройди, оцени и собери страшную полку', subtitleEn: 'Horror week: complete, rate and build a scary shelf',
      startsAt: mskMidnight(y, 10, 25), endsAt: mskMidnight(y, 11, 1), tasks,
      achievements: achievementsFor(tasks, ['Король тыкв', 'Pumpkin king', '🎃']),
    };
  }
  if ((m = /^winter-(\d{4})$/.exec(id))) {
    const y = Number(m[1]);
    const tasks = [
      withAch(task('bit8', 'completed', 1, 'Пройти игру с 8-битной платформы', 'Complete a game from an 8-bit platform', { platforms: PLAT_8BIT }), '8 бит под ёлкой', '8 bits under the tree', '🎄'),
      withAch(task('bit16', 'completed', 1, 'Пройти игру с 16-битной платформы', 'Complete a game from a 16-bit platform', { platforms: PLAT_16BIT }), '16 бит в подарок', '16 bits as a gift', '🎁'),
      withAch(task('marathon', 'completed', 3, 'Пройти 3 любые игры', 'Complete any 3 games'), 'Каникулярный марафон', 'Holiday marathon', '⛷️'),
      withAch(task('retro_rated', 'rated', 5, 'Оценить 5 игр, вышедших до 2000 года', 'Rate 5 games released before 2000', { maxYear: 1999 }), 'Тёплые воспоминания', 'Warm memories', '☕'),
      withAch(task('quiz', 'quiz', 5, 'Отгадать викторину дня 5 раз', 'Solve the daily quiz 5 times'), 'Снежный эрудит', 'Snowy scholar', '❄️'),
    ];
    return {
      id, type: 'winter', kind: 'quest', year: y, emoji: '❄️', colors: ['#4FC3FF', '#3A4BFF'],
      title: `Зимние каникулы ${y}`, titleEn: `Winter holidays ${y}`,
      subtitle: 'Новогодний ретро-марафон: 8 и 16 бит, классика и викторина', subtitleEn: 'A New Year retro marathon: 8 and 16 bits, classics and the quiz',
      startsAt: mskMidnight(y, 1, 1), endsAt: mskMidnight(y, 1, 11), tasks,
      achievements: achievementsFor(tasks, ['Дед Мороз ретро', 'Retro Father Frost', '🎅']),
    };
  }
  if ((m = /^cosmos-(\d{4})$/.exec(id))) {
    const y = Number(m[1]);
    const tasks = [
      withAch(task('scifi_added', 'added', 1, 'Добавить в библиотеку научно-фантастическую игру', 'Add a science fiction game to the library', { theme: THEME_SCIFI }), 'Ключ на старт', 'Ready for launch', '🚀'),
      withAch(task('scifi_rated', 'rated', 1, 'Оценить научно-фантастическую игру', 'Rate a science fiction game', { theme: THEME_SCIFI }), 'Звёздный критик', 'Star critic', '⭐'),
      withAch(task('quiz', 'quiz', 1, 'Отгадать викторину дня', 'Solve the daily quiz'), 'Поехали!', 'Let\'s go!', '🛰️'),
    ];
    return {
      id, type: 'cosmos', kind: 'quest', year: y, emoji: '🚀', colors: ['#8B5CFF', '#0B1A4A'],
      title: `День космонавтики ${y}`, titleEn: `Cosmonautics Day ${y}`,
      subtitle: 'Один день: космос и научная фантастика', subtitleEn: 'One day of space and science fiction',
      startsAt: mskMidnight(y, 4, 12), endsAt: mskMidnight(y, 4, 13), tasks,
      achievements: achievementsFor(tasks, ['Покоритель космоса', 'Space conqueror', '👨‍🚀']),
    };
  }
  if ((m = /^jubilee-(\d+)-(\d{4})$/.exec(id))) {
    const j = JUBILEES.find((x) => x[0] === m[1]);
    const y = Number(m[2]);
    if (!j) return null;
    const [key, name, year, md, platforms] = j;
    const n = y - year;
    if (n < 10 || n % 5 !== 0) return null;
    const [mm, dd] = md.split('-').map(Number);
    const tasks = [
      withAch(task('added', 'added', 3, `Добавить 3 игры с ${name}`, `Add 3 ${name} games`, { platforms }), 'Достал с антресолей', 'Out of the attic', '📦'),
      withAch(task('rated', 'rated', 3, `Оценить 3 игры с ${name}`, `Rate 3 ${name} games`, { platforms }), 'Помню каждую', 'Remember every one', '⭐'),
      withAch(task('done', 'completed', 1, `Пройти игру с ${name}`, `Complete a ${name} game`, { platforms }), 'С днём рождения, старушка', 'Happy birthday, old friend', '🎂'),
    ];
    return {
      id, type: 'jubilee', kind: 'quest', year: y, emoji: '🎂', colors: n % 10 === 0 ? ['#FFC94D', '#FF6A3D'] : ['#4FE3C1', '#3A7BFF'],
      platformId: platforms[platforms.length - 1], platformKey: key, years: n, launchYear: year,
      title: `${yearsRu(n)} ${name}`, titleEn: `${name} turns ${n}`,
      subtitle: `Юбилейная неделя: ${name} вышла ${dd}.${String(mm).padStart(2, '0')}.${year}`, subtitleEn: `Jubilee week: ${name} launched on ${year}-${md}`,
      startsAt: mskMidnight(y, mm, dd), endsAt: mskMidnight(y, mm, dd) + 7 * DAY, tasks,
      achievements: achievementsFor(tasks, [`Юбиляр: ${name}`, `${name} jubilee`, n % 10 === 0 ? '🏆' : '🎉']),
    };
  }
  if ((m = /^birthday-(\d{4})$/.exec(id))) {
    const y = Number(m[1]);
    if (!bday?.md || !bday.year || y <= bday.year) return null;
    const n = y - bday.year;
    const [mm, dd] = bday.md.split('-').map(Number);
    const tasks = [
      withAch(task('days', 'days', 3, 'Заходить в приложение 3 дня', 'Open the app on 3 days'), 'Гость на празднике', 'Party guest', '🎈'),
      withAch(task('done', 'completed', 1, 'Пройти игру', 'Complete a game'), 'Подарок себе', 'A gift to yourself', '🎁'),
      withAch(task('rated', 'rated', 3, 'Оценить 3 игры', 'Rate 3 games'), 'Тост за игры', 'A toast to games', '🥂'),
      withAch(task('quiz', 'quiz', 1, 'Отгадать викторину дня', 'Solve the daily quiz'), 'Праздничная загадка', 'Party riddle', '🧩'),
    ];
    const achievements = achievementsFor(tasks, [`${yearsRu(n)} вместе`, `${n} years together`, '🎂']);
    achievements.splice(achievements.length - 1, 0, {
      code: 'veteran', gold: true, ru: 'Старожил', en: 'Old-timer', dRu: 'Быть с Svaga Archive больше года к празднику', dEn: 'Be with Svaga Archive for over a year by the party', emoji: '🦊', special: 'veteran',
    });
    return {
      id, type: 'birthday', kind: 'quest', year: y, emoji: '🦊', colors: ['#FF6EA9', '#B98BFF'], years: n,
      title: `Svaga Archive — ${yearsRu(n)}!`, titleEn: `Svaga Archive turns ${n}!`,
      subtitle: 'Неделя дня рождения приложения', subtitleEn: 'The app\'s birthday week',
      startsAt: mskMidnight(y, mm, dd), endsAt: mskMidnight(y, mm, dd) + 7 * DAY, tasks, achievements,
    };
  }
  if ((m = /^goal-(\d{4})-(\d{2})$/.exec(id))) {
    const y = Number(m[1]);
    const mo = Number(m[2]);
    if (mo < 1 || mo > 12 || y < 2026 || (y === 2026 && mo < 12)) return null;
    const g = GOAL_KINDS[goalKindOf(y, mo)];
    const tasks = [withAch(task('contribute', g.metric, 1, g.taskRu, g.taskEn, g.filter), 'Плечом к плечу', 'Shoulder to shoulder', '🤝')];
    return {
      id, type: 'goal', kind: 'goal', goalKind: goalKindOf(y, mo), year: y, month: mo, emoji: g.emoji, colors: g.colors,
      title: `Общая цель: ${MONTHS_RU[mo - 1]} ${y}`, titleEn: `Community goal: ${MONTHS_EN[mo - 1]} ${y}`,
      subtitle: g.ru, subtitleEn: g.en,
      startsAt: mskMidnight(y, mo, 1), endsAt: mo === 12 ? mskMidnight(y + 1, 1, 1) : mskMidnight(y, mo + 1, 1), tasks,
      achievements: [
        { code: 't_contribute', gold: false, ru: 'Плечом к плечу', en: 'Shoulder to shoulder', dRu: g.taskRu, dEn: g.taskEn, emoji: '🤝', task: 'contribute' },
        { code: 'reached', gold: true, ru: 'Цель достигнута', en: 'Goal reached', dRu: 'Внести вклад в достигнутую общую цель', dEn: 'Contribute to a reached community goal', emoji: g.emoji },
      ],
    };
  }
  return null;
}

/** All quest events of a year (the birthday needs the cached first-user date). */
function eventsOfYear(y) {
  const ids = [`winter-${y}`, `cosmos-${y}`, `halloween-${y}`, `birthday-${y}`];
  for (const j of JUBILEES) ids.push(`jubilee-${j[0]}-${y}`);
  for (let mo = 1; mo <= 12; mo++) ids.push(`goal-${y}-${String(mo).padStart(2, '0')}`);
  return ids.map((id) => questById(id)).filter(Boolean);
}

function allNear(now = Date.now()) {
  const y = mskYear(now);
  return [...eventsOfYear(y - 1), ...eventsOfYear(y), ...eventsOfYear(y + 1)];
}

// Keep old quest records available for achievement history, but do not show
// these pre-launch events in the public Events screen or allow opening them.
export const HIDDEN_PUBLIC_QUESTS = new Set([
  'jubilee-5-2026',  // Nintendo Wii
  'jubilee-11-2026', // Xbox
  'jubilee-9-2026',  // PlayStation 3
]);

/** Title of an event achievement for the profile list (null when unknown). */
export function questAchievement(eventId, code) {
  const ev = questById(eventId);
  const a = ev?.achievements.find((x) => x.code === code);
  return a ? { ...a, eventTitle: ev.title, eventTitleEn: ev.titleEn } : null;
}

// ---------- progress ----------
/** themes, platforms and year of catalog games (cached). */
async function metaOf(ids) {
  const out = new Map();
  const igdb = [...new Set(ids)].filter((id) => id > 0 && id < CUSTOM_ID_BASE);
  if (catalogConfigured()) {
    for (let i = 0; i < igdb.length; i += 400) {
      const chunk = igdb.slice(i, i + 400).sort((a, b) => a - b);
      const rows = await igdbQuery('games', `fields themes,platforms,first_release_date; where id = (${chunk.join(',')}); limit 500;`, 7 * 86400).catch(() => []);
      for (const r of rows) {
        out.set(r.id, {
          themes: r.themes ?? [], platforms: r.platforms ?? [],
          year: r.first_release_date ? new Date(r.first_release_date * 1000).getUTCFullYear() : null,
        });
      }
    }
  }
  // what we already know locally (platforms and year) fills the gaps
  const missing = igdb.filter((id) => !out.has(id));
  if (missing.length) {
    const r = await pool.query('SELECT game_id, platform_ids, release_year FROM game_meta WHERE game_id = ANY($1)', [missing]);
    for (const x of r.rows) out.set(x.game_id, { themes: [], platforms: x.platform_ids ?? [], year: x.release_year });
  }
  return out;
}

function matches(meta, f) {
  if (!f || (!f.theme && !f.platforms && !f.maxYear)) return true;
  if (!meta) return false;
  if (f.theme && !meta.themes.includes(f.theme)) return false;
  if (f.platforms && !meta.platforms.some((p) => f.platforms.includes(p))) return false;
  if (f.maxYear && !(meta.year && meta.year <= f.maxYear)) return false;
  return true;
}

/** The player's numbers for every task of the event. */
async function progressOf(ev, userId) {
  const from = new Date(ev.startsAt);
  const to = new Date(Math.min(ev.endsAt, Date.now() + 60000));
  const q = (col, extra = '') => pool.query(
    `SELECT igdb_id FROM user_games WHERE user_id = $1 AND ${col} >= $2 AND ${col} < $3 ${extra}`, [userId, from, to]);
  const need = new Set(ev.tasks.map((t) => t.metric));
  const ids = {
    completed: need.has('completed') ? (await q('completed_at', "AND status = 'completed'")).rows.map((r) => r.igdb_id) : [],
    added: need.has('added') ? (await q('added_at')).rows.map((r) => r.igdb_id) : [],
    rated: need.has('rated') ? (await q('rated_at', 'AND rating IS NOT NULL')).rows.map((r) => r.igdb_id) : [],
  };
  const filtered = ev.tasks.some((t) => ['completed', 'added', 'rated'].includes(t.metric) && Object.keys(t.filter).length);
  const meta = filtered ? await metaOf([...ids.completed, ...ids.added, ...ids.rated]) : new Map();
  const dayFrom = new Date(ev.startsAt + MSK).toISOString().slice(0, 10);
  const dayTo = new Date(ev.endsAt + MSK - 1).toISOString().slice(0, 10);
  let quiz = 0;
  let days = 0;
  if (need.has('quiz')) {
    quiz = (await pool.query('SELECT count(*)::int AS n FROM quiz_results WHERE user_id = $1 AND solved AND day BETWEEN $2 AND $3',
      [userId, dayFrom, dayTo])).rows[0].n;
  }
  if (need.has('days')) {
    days = (await pool.query('SELECT count(*)::int AS n FROM activity_days WHERE user_id = $1 AND day BETWEEN $2 AND $3',
      [userId, dayFrom, dayTo])).rows[0].n;
  }
  const out = {};
  for (const t of ev.tasks) {
    let n;
    if (t.metric === 'quiz') n = quiz;
    else if (t.metric === 'days') n = days;
    else n = ids[t.metric].filter((id) => matches(meta.get(id), t.filter)).length;
    out[t.id] = Math.min(n, t.need);
  }
  return out;
}

// ---------- the community goal ----------
// Since January 2027 the goal changes every month: retro games, the daily quiz, ratings, then completed games again.
const GOAL_KINDS = {
  completed: {
    what: 'игр пройдено всем сообществом за месяц', whatEn: 'games completed by the whole community this month', hint: 'Пройди игру в этом месяце, чтобы внести вклад', hintEn: 'Complete a game this month to contribute',
    metric: 'completed', emoji: '🌍', colors: ['#4FE3C1', '#4F7CFF'], min: 50,
    ru: 'Всё сообщество вместе проходит игры', en: 'The whole community completes games together',
    taskRu: 'Пройти игру в этом месяце', taskEn: 'Complete a game this month',
    sql: `FROM user_games ug JOIN users u ON u.id = ug.user_id
          WHERE ug.status = 'completed' AND ug.completed_at >= $1 AND ug.completed_at < $2 AND u.banned_at IS NULL`,
  },
  retro: {
    what: 'игр до 2000 года пройдено сообществом за месяц', whatEn: 'pre-2000 games completed by the community this month', hint: 'Пройди игру до 2000 года в этом месяце, чтобы внести вклад', hintEn: 'Complete a pre-2000 game this month to contribute',
    metric: 'completed', filter: { maxYear: 1999 }, emoji: '🕹️', colors: ['#FF9F43', '#B98BFF'], min: 30,
    ru: 'Вместе проходим игры, вышедшие до 2000 года', en: 'Together we complete games released before 2000',
    taskRu: 'Пройти игру до 2000 года в этом месяце', taskEn: 'Complete a pre-2000 game this month',
    sql: `FROM user_games ug JOIN users u ON u.id = ug.user_id JOIN game_meta gm ON gm.game_id = ug.igdb_id
          WHERE ug.status = 'completed' AND ug.completed_at >= $1 AND ug.completed_at < $2 AND u.banned_at IS NULL
            AND gm.release_year IS NOT NULL AND gm.release_year < 2000`,
  },
  quiz: {
    what: 'викторин дня разгадано сообществом за месяц', whatEn: 'daily quizzes solved by the community this month', hint: 'Разгадай викторину дня в этом месяце, чтобы внести вклад', hintEn: 'Solve a daily quiz this month to contribute',
    metric: 'quiz', emoji: '🧩', colors: ['#FFD84D', '#4F7CFF'], min: 100,
    ru: 'Вместе разгадываем викторину дня', en: 'Together we solve the daily quiz',
    taskRu: 'Разгадать викторину дня в этом месяце', taskEn: 'Solve the daily quiz this month',
    sql: `FROM quiz_results ug JOIN users u ON u.id = ug.user_id
          WHERE ug.solved AND ug.day >= ($1::timestamptz AT TIME ZONE 'Europe/Moscow')::date
            AND ug.day < ($2::timestamptz AT TIME ZONE 'Europe/Moscow')::date AND u.banned_at IS NULL`,
  },
  rated: {
    what: 'игр оценено сообществом за месяц', whatEn: 'games rated by the community this month', hint: 'Оцени игру в этом месяце, чтобы внести вклад', hintEn: 'Rate a game this month to contribute',
    metric: 'rated', emoji: '⭐', colors: ['#FFC94D', '#FF5A6A'], min: 80,
    ru: 'Вместе оцениваем игры', en: 'Together we rate games',
    taskRu: 'Оценить игру в этом месяце', taskEn: 'Rate a game this month',
    sql: `FROM user_games ug JOIN users u ON u.id = ug.user_id
          WHERE ug.rating IS NOT NULL AND ug.rated_at >= $1 AND ug.rated_at < $2 AND u.banned_at IS NULL`,
  },
};
const GOAL_ROTATION = ['retro', 'quiz', 'rated', 'completed'];
function goalKindOf(y, mo) {
  if (y < 2027) return 'completed';
  return GOAL_ROTATION[((y - 2027) * 12 + mo - 1) % GOAL_ROTATION.length];
}
const goalOf = (ev) => GOAL_KINDS[ev.goalKind] ?? GOAL_KINDS.completed;

async function goalTarget(ev) {
  const key = `goal:${ev.id}`;
  const st = (await pool.query('SELECT data FROM sync_state WHERE key = $1', [key])).rows[0];
  if (st?.data?.target) return st.data.target;
  const prevFrom = ev.month === 1 ? mskMidnight(ev.year - 1, 12, 1) : mskMidnight(ev.year, ev.month - 1, 1);
  const g = goalOf(ev);
  const prev = (await pool.query(`SELECT count(*)::int AS n ${g.sql}`, [new Date(prevFrom), new Date(ev.startsAt)])).rows[0].n;
  const target = Math.max(g.min, Math.ceil((prev * 1.15) / 10) * 10);
  await pool.query(
    `INSERT INTO sync_state (key, data, at) VALUES ($1, $2, now()) ON CONFLICT (key) DO NOTHING`, [key, JSON.stringify({ target })]);
  return (await pool.query('SELECT data FROM sync_state WHERE key = $1', [key])).rows[0].data.target;
}

async function goalState(ev, userId) {
  const target = await goalTarget(ev);
  const g = goalOf(ev);
  const args = [new Date(ev.startsAt), new Date(ev.endsAt)];
  const done = (await pool.query(`SELECT count(*)::int AS n, count(DISTINCT ug.user_id)::int AS people ${g.sql}`, args)).rows[0];
  const top = (await pool.query(
    `SELECT ug.user_id, count(*)::int AS n, ${NAME_SQL} AS name, u.avatar_at, u.badge ${g.sql}
      GROUP BY ug.user_id, u.display_name, u.id, u.avatar_at, u.badge ORDER BY n DESC, ug.user_id LIMIT 10`, args)).rows;
  const mine = userId ? (await pool.query(`SELECT count(*)::int AS n ${g.sql} AND ug.user_id = $3`, [...args, userId])).rows[0].n : 0;
  return {
    target, done: done.n, people: done.people, reached: done.n >= target, mine, kind: ev.goalKind ?? 'completed',
    what: g.what, whatEn: g.whatEn, hint: g.hint, hintEn: g.hintEn,
    top: top.map((x, i) => ({ rank: i + 1, userId: x.user_id, name: x.name, avatarVersion: avatarVersion(x.avatar_at), badge: x.badge ?? null, count: x.n, me: x.user_id === userId })),
  };
}

const reachedCache = new Map();
/** Whether the month's goal is reached (once reached it stays so; otherwise checked at most once a minute). */
async function goalReached(ev) {
  const c = reachedCache.get(ev.id);
  if (c && (c.v || c.exp > Date.now())) return c.v;
  const target = await goalTarget(ev);
  const n = (await pool.query(`SELECT count(*)::int AS n ${goalOf(ev).sql}`, [new Date(ev.startsAt), new Date(ev.endsAt)])).rows[0].n;
  reachedCache.set(ev.id, { v: n >= target, exp: Date.now() + 60000 });
  return n >= target;
}

// ---------- granting ----------
async function grant(userId, ev, code) {
  const r = await pool.query('INSERT INTO event_achievements (user_id, event, code) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING', [userId, ev.id, code]);
  if (r.rowCount) {
    const a = ev.achievements.find((x) => x.code === code);
    notify(userId, 'event_achievement', { event: ev.id, code, title: a?.ru, titleEn: a?.en, emoji: a?.emoji, quest: true }).catch(() => {});
  }
}

/** Checks the player's tasks and grants what is earned; returns the progress. */
async function evaluate(ev, userId) {
  const prog = await progressOf(ev, userId);
  for (const t of ev.tasks) if (prog[t.id] >= t.need) await grant(userId, ev, `t_${t.id}`);
  if (ev.kind === 'quest' && ev.tasks.every((t) => prog[t.id] >= t.need)) await grant(userId, ev, 'all');
  if (ev.achievements.some((a) => a.special === 'veteran')) {
    const old = (await pool.query('SELECT created_at <= $2 AS ok FROM users WHERE id = $1', [userId, new Date(ev.startsAt - 365 * DAY)])).rows[0]?.ok;
    if (old) await grant(userId, ev, 'veteran');
  }
  if (ev.kind === 'goal' && prog.contribute >= 1 && await goalReached(ev)) await grant(userId, ev, 'reached');
  return prog;
}

// ---------- API ----------
const phaseOf = (ev, now = Date.now()) => (now < ev.startsAt ? 'upcoming' : now < ev.endsAt ? 'active' : 'ended');

async function summary(ev, userId) {
  const phase = phaseOf(ev);
  const got = (await pool.query('SELECT code FROM event_achievements WHERE user_id = $1 AND event = $2', [userId, ev.id])).rows.map((r) => r.code);
  const done = ev.tasks.filter((t) => got.includes(`t_${t.id}`)).length;
  return {
    id: ev.id, kind: ev.kind, type: ev.type, emoji: ev.emoji, colors: ev.colors, title: ev.title, titleEn: ev.titleEn,
    subtitle: ev.subtitle, subtitleEn: ev.subtitleEn, startsAt: new Date(ev.startsAt), endsAt: new Date(ev.endsAt), phase,
    tasksDone: done, tasksTotal: ev.tasks.length, achievementsGot: got.length, achievementsTotal: ev.achievements.length,
  };
}

/** Prediction events (TGA, SGF) in the same list. */
async function predictionSummaries(userId) {
  const out = [];
  const now = Date.now();
  for (const ev of Object.values(EVENTS)) {
    if (HIDDEN_PUBLIC_EVENTS.has(ev.id)) continue;
    const w = windowOf(ev);
    const confirmed = confirmedOf(ev);
    const lock = lockOf(ev).getTime();
    const phase = !confirmed ? 'upcoming' : now < lock ? (now >= w.from ? 'active' : 'upcoming') : now < w.until ? 'active' : 'ended';
    const n = (await pool.query('SELECT count(*)::int AS n FROM event_predictions WHERE event = $1 AND user_id = $2', [ev.id, userId])).rows[0].n;
    const got = (await pool.query('SELECT count(*)::int AS n FROM event_achievements WHERE user_id = $1 AND event = $2', [userId, ev.id])).rows[0].n;
    out.push({
      id: ev.id, kind: 'predict', type: ev.series ?? 'awards', emoji: ev.series === 'show' ? '🎬' : '🏆',
      colors: ev.series === 'show' ? ['#FF5A6A', '#4F7CFF'] : ['#FFC94D', '#3A2A0A'],
      title: ev.title, titleEn: ev.title, subtitle: ev.subtitle, subtitleEn: ev.subtitleEn ?? ev.subtitle,
      startsAt: confirmed ? new Date(Math.max(w.from, 0) || lock - 30 * DAY) : null, endsAt: confirmed ? ceremonyOf(ev) : null,
      dateConfirmed: confirmed, phase, tasksDone: n, tasksTotal: ev.categories.length, achievementsGot: got, achievementsTotal: null,
    });
  }
  return out;
}

app.get('/v1/quests', { preHandler: authenticate }, async (req) => {
  await birthday();
  const now = Date.now();
  const mineEvents = new Set((await pool.query('SELECT DISTINCT event FROM event_achievements WHERE user_id = $1', [req.userId])).rows.map((r) => r.event));
  const evs = allNear(now).filter((e) => {
    if (HIDDEN_PUBLIC_QUESTS.has(e.id)) return false;
    const ph = phaseOf(e, now);
    if (ph === 'active') return true;
    if (ph === 'upcoming') return e.startsAt - now < (e.kind === 'goal' ? 0 : 75 * DAY);
    return now - e.endsAt < 30 * DAY || mineEvents.has(e.id);
  });
  const items = [
    ...await Promise.all(evs.map((e) => summary(e, req.userId))),
    ...await predictionSummaries(req.userId),
  ];
  const ord = { active: 0, upcoming: 1, ended: 2 };
  items.sort((a, b) => ord[a.phase] - ord[b.phase]
    || (a.phase === 'ended' ? new Date(b.endsAt ?? 0) - new Date(a.endsAt ?? 0) : new Date(a.startsAt ?? 8.64e15) - new Date(b.startsAt ?? 8.64e15)));
  return { items };
});

app.get('/v1/quests/:id', { preHandler: authenticate }, async (req) => {
  await birthday();
  if (HIDDEN_PUBLIC_QUESTS.has(String(req.params.id))) throw httpError(404, 'not_found');
  const ev = questById(String(req.params.id));
  if (!ev) throw httpError(404, 'not_found');
  const phase = phaseOf(ev);
  const prog = phase === 'upcoming' ? Object.fromEntries(ev.tasks.map((t) => [t.id, 0]))
    : phase === 'active' ? await evaluate(ev, req.userId) : await progressOf(ev, req.userId);
  const got = new Map((await pool.query('SELECT code, unlocked_at FROM event_achievements WHERE user_id = $1 AND event = $2', [req.userId, ev.id])).rows
    .map((r) => [r.code, r.unlocked_at]));
  const players = (await pool.query('SELECT count(DISTINCT user_id)::int AS n FROM event_achievements WHERE event = $1', [ev.id])).rows[0].n;
  return {
    ...(await summary(ev, req.userId)), platformId: ev.platformId ?? null, years: ev.years ?? null, players,
    tasks: ev.tasks.map((t) => ({ id: t.id, title: t.ru, titleEn: t.en, need: t.need, have: prog[t.id] ?? 0, done: got.has(`t_${t.id}`) })),
    achievements: ev.achievements.map((a) => ({
      code: a.code, gold: a.gold, title: a.ru, titleEn: a.en, description: a.dRu, descriptionEn: a.dEn, emoji: a.emoji,
      unlockedAt: got.get(a.code) ?? null, event: ev.id, eventTitle: ev.title, eventTitleEn: ev.titleEn,
    })),
    goal: ev.kind === 'goal' && phase !== 'upcoming' ? await goalState(ev, req.userId) : null,
  };
});

// ---------- jobs ----------
/** Every half hour: start notices, task checks for active players, goal rewards. */
async function tick() {
  await birthday();
  const now = Date.now();
  for (const ev of allNear(now)) {
    const ph = phaseOf(ev, now);
    // a last pass right after the end catches what was done in the final minutes
    if (ph === 'upcoming' || now - ev.endsAt > 2 * 3600000) continue;
    if (ph === 'active' && ev.kind === 'quest') {
      const key = `quest_start:${ev.id}`;
      const r = await pool.query(
        "INSERT INTO sync_state (key, data, at) VALUES ($1, '{}', now()) ON CONFLICT (key) DO NOTHING", [key]);
      if (r.rowCount) {
        const users = (await pool.query('SELECT DISTINCT user_id FROM activity_days WHERE day >= current_date - 60')).rows;
        for (const { user_id: id } of users) {
          await notify(id, 'quest_start', { event: ev.id, title: ev.title, titleEn: ev.titleEn, emoji: ev.emoji }).catch(() => {});
        }
      }
    }
    const dayFrom = new Date(ev.startsAt + MSK).toISOString().slice(0, 10);
    const users = (await pool.query(
      `SELECT DISTINCT user_id FROM activity_days WHERE day >= $1::date
        UNION SELECT DISTINCT user_id FROM user_games WHERE completed_at >= $2 OR rated_at >= $2 OR added_at >= $2`,
      [dayFrom, new Date(ev.startsAt)])).rows;
    for (const { user_id: id } of users) await evaluate(ev, id).catch(() => {});
  }
}

export function startQuests() {
  loadSchedule().catch((e) => app.log.warn({ err: e.message }, 'event schedule'));
  const run = () => tick().catch((e) => app.log.warn({ err: e.message }, 'quests'));
  setTimeout(run, 90 * 1000).unref();
  setInterval(run, 30 * 60 * 1000).unref();
}

// the Creator can preview any event (for checking how a future one looks)
app.get('/v1/quests/:id/preview', { preHandler: requireCreator }, async (req) => {
  await birthday();
  const ev = questById(String(req.params.id));
  if (!ev) throw httpError(404, 'not_found');
  return { ...ev, startsAt: new Date(ev.startsAt), endsAt: new Date(ev.endsAt) };
});
