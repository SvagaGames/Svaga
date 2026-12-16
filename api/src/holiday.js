// New Year 2027: the holiday look (15 December – 14 January), the New Year calendar (20 doors from
// 20 December to 8 January, one a day, missed doors can be opened later while the calendar runs) and the
// holiday collection of frames, backgrounds and badges, earned only during the holidays and kept forever.
import { app, pool, httpError, authenticate, authOptional, notify } from './core.js';
import { addSpBonusAt } from './achievements.js';

const MSK = 3 * 3600 * 1000;
export const HOLIDAY = {
  key: 'ny2027',
  decorFrom: '2026-12-15', decorTo: '2027-01-14', // the look of the apps
  from: '2026-12-20', to: '2027-01-14', // when holiday items can be earned
  adventFrom: '2026-12-20', adventDays: 20, // 20 December – 8 January
};

const mskToday = (now = Date.now()) => new Date(now + MSK).toISOString().slice(0, 10);
const addDays = (d, n) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
export const decorOn = (d = mskToday()) => d >= HOLIDAY.decorFrom && d <= HOLIDAY.decorTo;
export const holidayOn = (d = mskToday()) => d >= HOLIDAY.from && d <= HOLIDAY.to;

/** Door n (1..20): its date and its gift. 31 December and 1 January are bigger. */
export function doorOf(n) {
  const date = addDays(HOLIDAY.adventFrom, n - 1);
  let sp = n % 5 === 0 ? 50 : 20;
  let ru = 'Подарок: SP';
  let en = 'Gift: SP';
  if (date === '2026-12-31') { sp = 100; ru = 'Новогодний подарок'; en = 'New Year gift'; }
  if (date === '2027-01-01') { sp = 100; ru = 'Первый подарок 2027 года'; en = 'The first gift of 2027'; }
  if (date === '2027-01-07') { sp = 70; ru = 'Рождественский подарок'; en = 'Christmas gift'; }
  return { day: n, date, sp, ru, en, emoji: date === '2026-12-31' ? '🎆' : date === '2027-01-01' ? '🥂' : date === '2027-01-07' ? '⭐' : n % 5 === 0 ? '🎁' : '🍬' };
}

// ---------- the holiday collection (drawn by the apps from style + colours, like the monthly drops) ----------
// frame styles garland and snowcap, background styles snow and fireworks are new in Archive 1.0.3;
// older apps draw them as a turning ring and a gradient.
const C_GARLAND = ['#FF5A6A', '#FFD36A', '#3DDC84', '#3EE0FF'];
const C_SNOW = ['#FFFFFF', '#8FE3FF', '#4F7CFF'];
const C_NIGHT = ['#FFD36A', '#FF5A6A', '#7A4DFF'];
export const HOLIDAY_ITEMS = {
  frames: [
    { code: 'ny_garland', ru: 'Гирлянда', en: 'Garland', style: 'garland', colors: C_GARLAND, need: ['holidayDays', 3],
      hintRu: 'Заходи 3 дня в праздники (20.12–14.01)', hintEn: 'Visit on 3 days of the holidays (20 Dec – 14 Jan)' },
    { code: 'ny_snowcap', ru: 'Снежная шапка', en: 'Snow Cap', style: 'snowcap', colors: C_SNOW, need: ['holidayCompleted', 1],
      hintRu: 'Пройди игру в праздники', hintEn: 'Complete a game during the holidays' },
  ],
  backgrounds: [
    { code: 'ny_snowfall', ru: 'Снегопад', en: 'Snowfall', style: 'snow', colors: C_SNOW, need: ['holidayDays', 1],
      hintRu: 'Загляни в праздники', hintEn: 'Drop in during the holidays' },
    { code: 'ny_night', ru: 'Новогодняя ночь', en: 'New Year Night', style: 'fireworks', colors: C_NIGHT, need: ['nyEve', 1],
      hintRu: 'Зайди 31 декабря или 1 января', hintEn: 'Visit on 31 December or 1 January' },
  ],
  badges: [
    { code: 'ny_tree', ru: 'Ёлка', en: 'Christmas Tree', emoji: '🎄', need: ['holidayDays', 5],
      hintRu: 'Заходи 5 дней в праздники', hintEn: 'Visit on 5 days of the holidays' },
    { code: 'ny_gift', ru: 'Подарок', en: 'Gift', emoji: '🎁', need: ['adventDoors', 10],
      hintRu: 'Открой 10 окошек новогоднего календаря', hintEn: 'Open 10 doors of the New Year calendar' },
    { code: 'ny_snowman', ru: 'Снеговик', en: 'Snowman', emoji: '☃️', need: ['holidayCompleted', 3],
      hintRu: 'Пройди 3 игры в праздники', hintEn: 'Complete 3 games during the holidays' },
    { code: 'ny_2027', ru: '2027', en: '2027', emoji: '🎆', need: ['adventDoors', 20],
      hintRu: 'Открой все 20 окошек календаря', hintEn: 'Open all 20 calendar doors' },
  ],
};

/** As cosmetics entries: need + meta, like the monthly drops. */
const asCos = (x) => ({
  code: x.code, need: x.need,
  meta: { ru: x.ru, en: x.en, style: x.style ?? null, colors: x.colors ?? null, emoji: x.emoji ?? null, month: HOLIDAY.key, hintRu: x.hintRu, hintEn: x.hintEn, holiday: true },
});
export const holidayCos = (kind) => HOLIDAY_ITEMS[kind].map(asCos);

/** The holiday collection in the /v1/drops shape: one entry per frame/background/badge triple. */
export function holidayDrops() {
  const n = Math.max(HOLIDAY_ITEMS.frames.length, HOLIDAY_ITEMS.backgrounds.length, HOLIDAY_ITEMS.badges.length);
  const pub = (x) => x && { code: x.code, ru: x.ru, en: x.en, style: x.style ?? null, colors: x.colors ?? null, emoji: x.emoji ?? null };
  return Array.from({ length: n }, (_, i) => ({
    month: -1, key: HOLIDAY.key, holiday: true, theme: { ru: 'Новый год 2027', en: 'New Year 2027' },
    frame: pub(HOLIDAY_ITEMS.frames[i]), background: pub(HOLIDAY_ITEMS.backgrounds[i]), badge: pub(HOLIDAY_ITEMS.badges[i]),
  })).map((d) => Object.fromEntries(Object.entries(d).filter(([, v]) => v != null)));
}

/** The holiday numbers for cosmetics: days visited, games completed, New Year's Eve, calendar doors. */
export async function holidayStats(userId) {
  const r = (await pool.query(
    `SELECT (SELECT count(*) FROM activity_days WHERE user_id = $1 AND day >= $2::date AND day <= $3::date)::int AS "holidayDays",
            (SELECT count(*) FROM user_games WHERE user_id = $1 AND status = 'completed'
                AND (completed_at AT TIME ZONE 'Europe/Moscow')::date BETWEEN $2::date AND $3::date)::int AS "holidayCompleted",
            (SELECT count(*) FROM activity_days WHERE user_id = $1 AND day IN ('2026-12-31', '2027-01-01'))::int AS "nyEve",
            (SELECT count(*) FROM holiday_doors WHERE user_id = $1 AND season = $4)::int AS "adventDoors"`,
    [userId, HOLIDAY.from, HOLIDAY.to, HOLIDAY.key]).catch(() => ({ rows: [{}] }))).rows[0];
  return r;
}

function doorState(n, opened, today) {
  const d = doorOf(n);
  if (opened.has(n)) return 'opened';
  if (d.date > today) return 'locked';
  const lastDoor = doorOf(HOLIDAY.adventDays).date;
  if (today > lastDoor) return 'missed';
  return d.date === today ? 'today' : 'late';
}

app.get('/v1/holiday', { preHandler: authOptional }, async (req) => {
  const today = mskToday();
  const opened = new Set(req.userId
    ? (await pool.query('SELECT day FROM holiday_doors WHERE user_id = $1 AND season = $2', [req.userId, HOLIDAY.key])).rows.map((x) => x.day)
    : []);
  const doors = Array.from({ length: HOLIDAY.adventDays }, (_, i) => {
    const d = doorOf(i + 1);
    const state = doorState(d.day, opened, today);
    // what is inside stays a surprise until the door is opened, except the big days
    const shown = state === 'opened' || ['2026-12-31', '2027-01-01', '2027-01-07'].includes(d.date);
    return { day: d.day, date: d.date, state, emoji: shown ? d.emoji : null, sp: state === 'opened' ? d.sp : null };
  });
  return {
    key: HOLIDAY.key, today, decor: decorOn(today), active: holidayOn(today),
    decorFrom: HOLIDAY.decorFrom, decorTo: HOLIDAY.decorTo, from: HOLIDAY.from, to: HOLIDAY.to,
    advent: { from: HOLIDAY.adventFrom, days: HOLIDAY.adventDays, opened: opened.size, doors },
    stats: req.userId ? await holidayStats(req.userId) : null,
    items: {
      frames: HOLIDAY_ITEMS.frames.map(({ need, ...x }) => ({ ...x, goal: need[1], kind: need[0] })),
      backgrounds: HOLIDAY_ITEMS.backgrounds.map(({ need, ...x }) => ({ ...x, goal: need[1], kind: need[0] })),
      badges: HOLIDAY_ITEMS.badges.map(({ need, ...x }) => ({ ...x, goal: need[1], kind: need[0] })),
    },
  };
});

app.post('/v1/holiday/doors/:day', { preHandler: authenticate, config: { rateLimit: { max: 30, timeWindow: '1 minute' } } }, async (req) => {
  const n = Number(req.params.day);
  if (!Number.isInteger(n) || n < 1 || n > HOLIDAY.adventDays) throw httpError(404, 'not_found');
  const today = mskToday();
  const d = doorOf(n);
  if (d.date > today) throw httpError(409, 'door_locked');
  if (today > doorOf(HOLIDAY.adventDays).date) throw httpError(409, 'calendar_over');
  const r = await pool.query(
    'INSERT INTO holiday_doors (user_id, season, day) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING', [req.userId, HOLIDAY.key, n]);
  if (r.rowCount) await addSpBonusAt(req.userId, `advent:${HOLIDAY.key}`, n, d.sp);
  const opened = (await pool.query('SELECT count(*)::int AS n FROM holiday_doors WHERE user_id = $1 AND season = $2', [req.userId, HOLIDAY.key])).rows[0].n;
  return { day: n, sp: d.sp, emoji: d.emoji, ru: d.ru, en: d.en, fresh: r.rowCount > 0, opened };
});

// ---------- greetings: the calendar opens (20 December) and New Year's Eve (31 December, from 12:00) ----------
const GREETINGS = [
  { id: 'advent', date: '2026-12-20', hour: 10,
    text: 'Новогодний календарь открыт! Каждый день — окошко с подарком, а в праздники можно собрать новогодние рамки, фоны и значки.',
    textEn: 'The New Year calendar is open! A door with a gift every day, and holiday frames, backgrounds and badges to collect.' },
  { id: 'eve', date: '2026-12-31', hour: 12,
    text: 'С наступающим 2027! Сегодня в календаре большой подарок, а фон «Новогодняя ночь» ждёт тех, кто заглянет 31 декабря или 1 января.',
    textEn: 'Happy New Year 2027! A big gift waits in the calendar today, and the New Year Night background is for everyone who drops in on 31 December or 1 January.' },
];

async function greet() {
  const now = new Date(Date.now() + MSK);
  const today = now.toISOString().slice(0, 10);
  for (const g of GREETINGS) {
    if (g.date !== today || now.getUTCHours() < g.hour) continue;
    const key = `holiday_${HOLIDAY.key}_${g.id}`;
    const done = await pool.query(
      `INSERT INTO sync_state (key, data, at) VALUES ($1, '{}', now()) ON CONFLICT (key) DO NOTHING`, [key]);
    if (!done.rowCount) continue;
    const users = (await pool.query('SELECT DISTINCT user_id FROM activity_days WHERE day >= current_date - 60')).rows;
    for (const { user_id: id } of users) await notify(id, 'holiday', { id: g.id, text: g.text, textEn: g.textEn }).catch(() => {});
  }
}

export function startHoliday() {
  const tick = () => greet().catch((e) => console.error('holiday', e.message));
  setTimeout(tick, 90 * 1000).unref();
  setInterval(tick, 15 * 60 * 1000).unref();
}
