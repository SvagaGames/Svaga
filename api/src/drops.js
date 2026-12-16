// Monthly drops: on the 1st of every month (Moscow time) a new frame, background and badge appear, and from
// January 2027 ten new profile levels with their own rank name. Nothing needs an app update: the app draws
// these frames and backgrounds from the style and colours given here. Month 0 is December 2026.
import { app, pool, authOptional } from './core.js';
import { dropMonth, monthKeyOf, LEVEL_BASE_CAP, levelCap, levelFloor } from './achievements.js';
import { holidayDrops } from './holiday.js';

// style of a frame: sweep (turning gradient ring), pulse (glowing ring), dots (ring with orbiting dots),
// double (two rings turning opposite ways); background: gradient, stars, stripes, grid, glow
export const THEMES = [
  { ru: 'Первый снег', en: 'First Snow', colors: ['#E6FBFF', '#8FE3FF', '#B98BFF'], frame: 'dots', bg: 'stars', emoji: '❄️' },
  { ru: 'Новогодние огни', en: 'New Year Lights', colors: ['#FF5A6A', '#FFD36A', '#3DDC84'], frame: 'double', bg: 'glow', emoji: '🎄' },
  { ru: 'Ледяной замок', en: 'Ice Castle', colors: ['#5BC0EB', '#FFFFFF', '#4F7CFF'], frame: 'sweep', bg: 'gradient', emoji: '🧊' },
  { ru: 'Оттепель', en: 'Thaw', colors: ['#3DDC84', '#8FE3FF', '#FFF06A'], frame: 'pulse', bg: 'gradient', emoji: '🌱' },
  { ru: 'Космос', en: 'Space', colors: ['#7A4DFF', '#3EE0FF', '#FF4FD8'], frame: 'dots', bg: 'stars', emoji: '🚀' },
  { ru: 'Цветущий сад', en: 'Blooming Garden', colors: ['#FF6EA9', '#FFF3C4', '#3DDC84'], frame: 'sweep', bg: 'glow', emoji: '🌸' },
  { ru: 'Летний аркадный зал', en: 'Summer Arcade', colors: ['#FFB547', '#FF4FD8', '#3EE0FF'], frame: 'double', bg: 'grid', emoji: '🕹️' },
  { ru: 'Море', en: 'Sea', colors: ['#0596C2', '#3EE0FF', '#E6FBFF'], frame: 'pulse', bg: 'stripes', emoji: '🌊' },
  { ru: 'Звездопад', en: 'Starfall', colors: ['#FFD36A', '#B98BFF', '#4F7CFF'], frame: 'dots', bg: 'stars', emoji: '🌠' },
  { ru: 'Школьный картридж', en: 'School Cartridge', colors: ['#8A5A2B', '#FFB547', '#FF5A6A'], frame: 'sweep', bg: 'stripes', emoji: '📼' },
  { ru: 'Тыквенный вечер', en: 'Pumpkin Night', colors: ['#FF6A00', '#7A4DFF', '#FFD36A'], frame: 'pulse', bg: 'glow', emoji: '🎃' },
  { ru: 'Туман', en: 'Fog', colors: ['#9AA3B5', '#B98BFF', '#E6FBFF'], frame: 'double', bg: 'gradient', emoji: '🌫️' },
  { ru: 'Северное сияние', en: 'Northern Lights', colors: ['#3DDC84', '#3EE0FF', '#B98BFF'], frame: 'sweep', bg: 'glow', emoji: '🌌' },
  { ru: 'Пиксельная метель', en: 'Pixel Blizzard', colors: ['#FFFFFF', '#3EE0FF', '#3DDC84'], frame: 'dots', bg: 'grid', emoji: '🌨️' },
  { ru: 'Сердце геймера', en: "Gamer's Heart", colors: ['#FF5A6A', '#FF6EA9', '#FFD36A'], frame: 'pulse', bg: 'glow', emoji: '💖' },
  { ru: 'Неоновый город', en: 'Neon City', colors: ['#FF4FD8', '#3EE0FF', '#7A4DFF'], frame: 'double', bg: 'grid', emoji: '🌃' },
  { ru: 'Ретро-ракета', en: 'Retro Rocket', colors: ['#FF5A6A', '#FFF06A', '#4F7CFF'], frame: 'sweep', bg: 'stars', emoji: '🛸' },
  { ru: 'Лесной дух', en: 'Forest Spirit', colors: ['#3DDC84', '#16A35A', '#FFF3C4'], frame: 'dots', bg: 'glow', emoji: '🍃' },
  { ru: 'Закат 16 бит', en: '16-bit Sunset', colors: ['#FF9A4A', '#B3354F', '#FFD36A'], frame: 'sweep', bg: 'stripes', emoji: '🌅' },
  { ru: 'Пляж', en: 'Beach', colors: ['#FFE08A', '#3EE0FF', '#FF7A45'], frame: 'pulse', bg: 'gradient', emoji: '🏖️' },
  { ru: 'Дракон', en: 'Dragon', colors: ['#FF3D2E', '#FFB547', '#7A4DFF'], frame: 'double', bg: 'glow', emoji: '🐉' },
  { ru: 'Библиотека', en: 'Library', colors: ['#B9781E', '#FFE08A', '#8A5A2B'], frame: 'dots', bg: 'stripes', emoji: '📚' },
  { ru: 'Призрачный замок', en: 'Haunted Castle', colors: ['#7A4DFF', '#3DDC84', '#B98BFF'], frame: 'pulse', bg: 'stars', emoji: '👻' },
  { ru: 'Листопад', en: 'Leaf Fall', colors: ['#FF7A45', '#FFB547', '#8A5A2B'], frame: 'sweep', bg: 'gradient', emoji: '🍂' },
];

// rank names of the monthly profile levels: month 1 (January 2027) opens levels 101–110, and so on
export const RANKS = [
  ['Звёздный странник', 'Star Wanderer'], ['Повелитель льда', 'Ice Lord'], ['Вестник весны', 'Herald of Spring'],
  ['Покоритель космоса', 'Space Conqueror'], ['Хранитель сада', 'Garden Keeper'], ['Король аркад', 'Arcade King'],
  ['Владыка морей', 'Sea Lord'], ['Ловец звёзд', 'Star Catcher'], ['Магистр картриджей', 'Cartridge Master'],
  ['Тыквенный рыцарь', 'Pumpkin Knight'], ['Дух тумана', 'Fog Spirit'], ['Сияющий', 'The Radiant'],
  ['Пиксельный шторм', 'Pixel Storm'], ['Сердце геймеров', 'Heart of Gamers'], ['Неоновый страж', 'Neon Warden'],
  ['Пилот ракеты', 'Rocket Pilot'], ['Лесной мудрец', 'Forest Sage'], ['Рыцарь заката', 'Sunset Knight'],
  ['Повелитель волн', 'Wave Master'], ['Укротитель драконов', 'Dragon Tamer'], ['Архивариус', 'Archivist'],
  ['Охотник за призраками', 'Ghost Hunter'], ['Осенний король', 'Autumn King'], ['Вечная Свага', 'Eternal Svaga'],
];

const ROMAN = ['I', 'II', 'III', 'IV', 'V', 'VI', 'VII', 'VIII', 'IX', 'X'];
const cycle = (i, n) => (i >= n ? ` ${ROMAN[Math.min(Math.floor(i / n), 9)]}` : '');

/** The drop of month m: theme, codes, what unlocks each item. */
export function dropOf(m) {
  const t = THEMES[m % THEMES.length];
  const suffix = cycle(m, THEMES.length);
  const key = monthKeyOf(m);
  const code = `m${key.replace('-', '')}`;
  const name = { ru: t.ru + suffix, en: t.en + suffix };
  return {
    month: m, key, theme: name,
    frame: { code, ru: `${name.ru}`, en: `${name.en}`, style: t.frame, colors: t.colors, need: ['level', 10 + 2 * m] },
    background: { code, ru: `${name.ru}`, en: `${name.en}`, style: t.bg, colors: t.colors, need: ['activeDays', 10 + 5 * m] },
    // the badge of the month can only be earned during that month: 7 active days
    badge: { code, ru: `${name.ru}`, en: `${name.en}`, emoji: t.emoji, need: [`monthDays:${key}`, 7], onlyIn: key },
  };
}

/** Every drop that is already out. */
export function dropsSoFar(now = new Date()) {
  const cur = dropMonth(now);
  return Array.from({ length: cur + 1 }, (_, m) => dropOf(m));
}

/** Rank of the monthly levels opened in month m (m >= 1): levels from..to. */
export function rankOf(m) {
  const [ru, en] = RANKS[(m - 1) % RANKS.length];
  const suffix = cycle(m - 1, RANKS.length);
  const from = LEVEL_BASE_CAP + (m - 1) * 10 + 1;
  return { month: m, key: monthKeyOf(m), from, to: from + 9, ru: ru + suffix, en: en + suffix };
}

/** The start of month m in Moscow time (the drop moment). */
export function dropStart(m) {
  const y = 2026 + Math.floor((11 + m) / 12);
  const mo = (11 + m) % 12;
  return new Date(Date.UTC(y, mo, 1) - 3 * 3600 * 1000);
}

const publicDrop = (d) => ({
  month: d.month, key: d.key, theme: d.theme,
  frame: { code: d.frame.code, ru: d.frame.ru, en: d.frame.en, style: d.frame.style, colors: d.frame.colors },
  background: { code: d.background.code, ru: d.background.ru, en: d.background.en, style: d.background.style, colors: d.background.colors },
  badge: { code: d.badge.code, ru: d.badge.ru, en: d.badge.en, emoji: d.badge.emoji },
});

// everything the app needs to draw drops and name levels (open to guests: other players' frames show everywhere)
app.get('/v1/drops', { preHandler: authOptional }, async () => {
  const cur = dropMonth();
  const ranks = Array.from({ length: cur }, (_, i) => rankOf(i + 1));
  const next = cur + 1;
  return {
    month: cur,
    // the New Year collection rides along as extra entries, so every app draws those frames too
    drops: [...dropsSoFar().map(publicDrop), ...holidayDrops()],
    levels: { cap: levelCap(), ranks },
    next: { at: dropStart(next), theme: dropOf(next).theme, rank: rankOf(next) },
  };
});

// the profile level ladder: SP needed for every open level
app.get('/v1/levels', { preHandler: authOptional }, async (req) => {
  const cap = levelCap();
  const me = req.userId ? (await pool.query('SELECT sp, level FROM user_points WHERE user_id = $1', [req.userId])).rows[0] : null;
  const next = rankOf(dropMonth() + 1);
  return {
    cap,
    levels: Array.from({ length: cap }, (_, i) => ({ level: i + 1, sp: levelFloor(i + 1) })),
    ranks: Array.from({ length: dropMonth() }, (_, i) => rankOf(i + 1)),
    me: me ? { sp: me.sp, level: me.level } : null,
    next: { at: dropStart(dropMonth() + 1), ...next, sp: levelFloor(next.from) },
  };
});

/** On the 1st: everyone active in the last 60 days hears about the new levels and items. */
async function announceDrop() {
  const m = dropMonth();
  if (m === 0) return; // December 2026 is the launch month: nothing to announce
  const st = (await pool.query("SELECT data FROM sync_state WHERE key = 'monthly_drop'")).rows[0];
  if (st?.data?.month === m) return;
  await pool.query(
    `INSERT INTO sync_state (key, data, at) VALUES ('monthly_drop', $1, now())
     ON CONFLICT (key) DO UPDATE SET data = EXCLUDED.data, at = now()`, [JSON.stringify({ month: m })]);
  const d = dropOf(m);
  const r = rankOf(m);
  const users = (await pool.query('SELECT DISTINCT user_id FROM activity_days WHERE day >= current_date - 60')).rows;
  const { notify } = await import('./core.js');
  for (const { user_id: id } of users) {
    await notify(id, 'monthly_drop', { name: d.theme.ru, nameEn: d.theme.en, from: r.from, to: r.to, rank: r.ru, rankEn: r.en }).catch(() => {});
  }
}

export function startDrops() {
  const tick = () => announceDrop().catch((e) => console.error('monthly drop', e.message));
  setTimeout(tick, 60 * 1000).unref();
  setInterval(tick, 30 * 60 * 1000).unref();
}
