// The Creator's reports: one simple format that every app version draws the same way.
//   report  = { id, title, at, summary: [{ label, value, tone }], sections: [section], actions: [action] }
//   section = { title, note, columns: [text], rows: [{ cells: [text], tone, actions: [action] }], actions: [action] }
//   action  = { label, method, path, body, fields: [{ name, label, multiline, value }], options: { name, items: [{ label, value }] }, confirm }
// The app sends body + the filled fields / the chosen option to path, then reloads the report.
// tone: 'red' | 'amber' | 'green' | null.
// Also: server health — request counts, errors and slow answers, kept in memory for the last 24 hours —
// and a Telegram message to the Creator when errors pile up.
import os from 'node:os';
import { statfs, readFile } from 'node:fs/promises';
import { app, pool, httpError, requireCreator, env, reqStats } from './core.js';
import { bingoBalance, bingoSwap } from './flair.js';
import { platformQuality, storyOrders, setStoryOrder, resetStoryOrder, applyMobileSeed, recentCatalogEditors, searchCatalogEditors, catalogHistoryRows } from './catalog.js';
import { tellCreators } from './telegram.js';
import { qualityRows } from './catalog-quality.js';

const STARTED = Date.now();

// ---------- request statistics (collected in core.js) ----------
const hours = reqStats.hours;
let lastAlert = 0;
// 20 server errors in 10 minutes: tell the Creator, at most once an hour
setInterval(() => {
  const n = reqStats.recent.filter((t) => t > Date.now() - 10 * 60000).length;
  if (n >= 20 && Date.now() - lastAlert > 3600000) {
    lastAlert = Date.now();
    tellCreators(`⚠️ Svaga API: ${n} ошибок сервера за 10 минут. Подробности — в отчёте «Сервер» панели создателя.`, 'creator').catch(() => {});
  }
}, 60000).unref();

const fmtBytes = (n) => (n >= 1e9 ? `${(n / 1e9).toFixed(1)} ГБ` : `${Math.round(n / 1e6)} МБ`);
const fmtAgo = (ms) => {
  const m = Math.round(ms / 60000);
  if (m < 60) return `${m} мин`;
  const h = Math.round(m / 60);
  return h < 48 ? `${h} ч` : `${Math.round(h / 24)} дн`;
};

async function serverReport() {
  const day = [...hours.entries()].filter(([h]) => h > Date.now() - 24 * 3600000);
  const sum = (k) => day.reduce((a, [, b]) => a + b[k], 0);
  const n = sum('n');
  const avg = n ? Math.round(sum('ms') / n) : 0;
  let disk = null;
  try {
    const s = await statfs(env.AVATAR_DIR);
    disk = { free: s.bavail * s.bsize, total: s.blocks * s.bsize };
  } catch { /* not available */ }
  const db = (await pool.query("SELECT pg_database_size(current_database())::bigint AS size, (SELECT count(*) FROM pg_stat_activity WHERE datname = current_database())::int AS conns")).rows[0];
  let backup = null;
  try { backup = JSON.parse(await readFile(new URL('file:///opt/svaga/data/backup-status.json'), 'utf8')); } catch { /* none yet */ }
  const backupAge = backup?.at ? Date.now() - new Date(backup.at).getTime() : null;
  const mem = process.memoryUsage();
  const freePct = disk ? Math.round((disk.free / disk.total) * 100) : null;
  const errPct = n ? (sum('e5') / n) * 100 : 0;
  return {
    id: 'server', title: 'Сервер', at: new Date(),
    summary: [
      { label: 'Работает без перезапуска', value: fmtAgo(Date.now() - STARTED) },
      { label: 'Запросов за 24 ч', value: String(n) },
      { label: 'Ошибок сервера (5xx)', value: `${sum('e5')}${n ? ` · ${errPct.toFixed(1)}%` : ''}`, tone: errPct > 1 ? 'red' : sum('e5') ? 'amber' : 'green' },
      { label: 'Медленных ответов (> 2 с)', value: String(sum('slow')), tone: sum('slow') > 50 ? 'amber' : null },
      { label: 'Среднее время ответа', value: `${avg} мс`, tone: avg > 800 ? 'amber' : null },
      { label: 'Свободно на диске', value: disk ? `${fmtBytes(disk.free)} · ${freePct}%` : '—', tone: freePct != null && freePct < 10 ? 'red' : freePct != null && freePct < 20 ? 'amber' : 'green' },
      { label: 'База данных', value: `${fmtBytes(Number(db.size))} · подключений ${db.conns}` },
      { label: 'Память API', value: fmtBytes(mem.rss) },
      { label: 'Нагрузка (1 / 5 / 15 мин)', value: os.loadavg().map((x) => x.toFixed(2)).join(' / ') },
      { label: 'Последняя резервная копия', value: backupAge == null ? 'нет сведений' : `${fmtAgo(backupAge)} назад${backup.size ? ` · ${backup.size}` : ''}`, tone: backupAge == null || backupAge > 36 * 3600000 ? 'red' : 'green' },
    ],
    sections: [{
      title: 'По часам (московское время)',
      note: 'Счёт идёт с последнего запуска API. Ежеминутную проверку доступности ведёт служба svaga-monitor: она пишет создателю в Telegram, если API, диск, копия или сертификат в беде.',
      columns: ['Час', 'Запросов', '5xx', '4xx', '> 2 с', 'Среднее'],
      rows: day.sort((a, b) => b[0] - a[0]).map(([h, b]) => ({
        cells: [new Date(h + 3 * 3600000).toISOString().slice(11, 16), String(b.n), String(b.e5), String(b.e4), String(b.slow), `${b.n ? Math.round(b.ms / b.n) : 0} мс`],
        tone: b.e5 ? 'red' : null,
      })),
    }],
  };
}

const VERDICT = { hard: ['трудно', 'red'], easy: ['легко', 'amber'], ok: ['в норме', 'green'], few: ['мало данных', null] };

async function bingoReport() {
  const b = await bingoBalance();
  const options = { name: 'withId', items: b.spares.map((s) => ({ label: `${s.emoji} ${s.ru}`, value: s.id })) };
  return {
    id: 'bingo', title: 'Баланс ретро-бинго', at: new Date(),
    summary: [
      { label: 'Сезон', value: b.season },
      { label: 'Игроков с карточкой', value: String(b.players) },
      { label: 'Линий в среднем', value: String(b.avgLines) },
      { label: 'Полных карточек', value: String(b.fullCards) },
    ],
    sections: [{
      title: 'Задания карточки',
      note: '«Трудно» — сделали меньше 5% игроков и средний прогресс ниже 25%; «легко» — сделали больше 80%. Пока игроков меньше пяти, оценки нет. Замена действует для всех сразу: прогресс считается заново по новому заданию, закрытые линии не пропадают.',
      columns: ['Задание', 'Сделали', 'Средний прогресс', 'Оценка'],
      rows: b.tasks.map((t) => ({
        cells: [`${t.emoji} ${t.ru}${t.swappedFrom ? ' (замена)' : ''}`, `${t.done} · ${t.donePct}%`, `${t.avgPct}%`, VERDICT[t.verdict][0]],
        tone: VERDICT[t.verdict][1],
        actions: [
          ...(b.spares.length ? [{ label: 'Заменить', method: 'POST', path: '/v1/admin/bingo/swap', body: { taskId: t.id }, options }] : []),
          ...(t.swappedFrom ? [{ label: 'Вернуть прежнее', method: 'POST', path: '/v1/admin/bingo/swap', body: { taskId: t.id, withId: '' }, confirm: 'Вернуть исходное задание этой клетки?' }] : []),
        ],
      })),
    }, {
      title: 'Запасные задания',
      columns: ['Задание'],
      rows: b.spares.map((s) => ({ cells: [`${s.emoji} ${s.ru}`] })),
    }],
  };
}

const PLATFORMS = [[8000001, 'Java ME (J2ME)'], [8000002, 'Symbian (N-Gage)'], [34, 'Android']];

async function catalogReport() {
  const sections = [];
  const summary = [];
  for (const [id, name] of PLATFORMS) {
    const q = await platformQuality(id);
    const pct = (x) => (q.total ? Math.round((x / q.total) * 100) : 0);
    summary.push({ label: name, value: `${q.total} игр`, tone: q.total < 50 ? 'amber' : 'green' });
    const rows = [
      { cells: ['Без года выхода', `${q.noYear} · ${pct(q.noYear)}%`], tone: pct(q.noYear) > 20 ? 'amber' : null },
      { cells: ['Без обложки', `${q.noCover} · ${pct(q.noCover)}%`], tone: pct(q.noCover) > 50 ? 'amber' : null },
      { cells: ['Без описания', `${q.noText} · ${pct(q.noText)}%`], tone: pct(q.noText) > 50 ? 'amber' : null },
      { cells: ['Без разработчика', `${q.noDev} · ${pct(q.noDev)}%`] },
      { cells: ['Возможные дубли', String(q.dupes)], tone: q.dupes ? 'red' : null },
    ];
    sections.push({ title: name, note: id === 34 ? 'Android: игры из IGDB, которые уже встречались игрокам Svaga Archive (у IGDB карточки полные).' : null, columns: ['Проверка', 'Игр'], rows });
    const examples = [
      ...qualityRows(q.lists),
      ...q.lists.dupes.slice(0, 10).map((d) => ({ cells: [d.map((g) => g.name).join(' / '), 'дубль?', d.map((g) => `#${g.id}`).join(' ')], tone: 'red', actions: d.filter(g => g.editor).slice(0, 8).map(g => ({ ...g.editor, label: `Редактировать #${g.id}` })) })),
    ];
    if (examples.length) sections.push({ title: `${name}: что поправить`, note: '«Дополнить» заполняет только отсутствующие поля локальной карточки. «Редактировать карточку» позволяет изменить заполненные поля. IGDB и возможные дубли требуют отдельной проверки; автоматически ничего не объединяется.', columns: ['Игра', 'Проблема', 'id'], rows: examples });
  }
  sections.push({ title: 'Последние 60 локальных карточек', note: 'Включая карточки без пропусков, для исправления уже внесённых сведений.', columns: ['Игра', 'Платформы', 'id'], rows: await recentCatalogEditors() });
  return {
    id: 'catalog', title: 'Карточки J2ME, Symbian и Android', at: new Date(), summary, sections,
    actions: [{ label: 'Добавить стартовый набор ещё раз', method: 'POST', path: '/v1/admin/catalog/mobile-seed', confirm: 'Добавить недостающие игры стартового набора Java ME и Symbian? Удалённые не вернутся.' }],
  };
}

async function storyReport() {
  const { own, seed } = await storyOrders();
  const ownKeys = new Set(own.map((o) => o.title.toLowerCase()));
  const edit = (title, games) => ({
    label: 'Изменить', method: 'PUT', path: '/v1/admin/story-orders', body: { title },
    fields: [{ name: 'games', label: 'Игры по порядку сюжета, по одной в строке: #ID карточки или прежний формат Название|год', multiline: true, value: games.join('\n') }],
  });
  return {
    id: 'story', title: 'Хронология внутри игровых миров', at: new Date(),
    summary: [{ label: 'Готовых порядков', value: String(seed.length) }, { label: 'Своих и изменённых', value: String(own.length) }],
    sections: [{
      title: 'Свои порядки',
      note: 'Порядок со списком игр заменяет готовый; пустой список выключает хронологию у серии. Для независимого мира укажите произвольное название и не менее двух #ID существующих карточек, по одному в строке. Не смешивайте ID и названия.',
      columns: ['Серия', 'Игр', 'Изменено'],
      rows: own.map((o) => ({
        cells: [o.title, o.games.length ? String(o.games.length) : 'выключено', new Date(o.updated_at).toISOString().slice(0, 10)],
        actions: [edit(o.title, o.games), { label: 'Сбросить', method: 'POST', path: '/v1/admin/story-orders/reset', body: { title: o.title }, confirm: 'Удалить свой порядок этой серии?' }],
      })),
    }, {
      title: 'Готовые порядки',
      columns: ['Серия', 'Игр'],
      rows: seed.filter((o) => !ownKeys.has(o.title.toLowerCase())).map((o) => ({
        cells: [o.title, String(o.games.length)],
        actions: [edit(o.title, o.games), { label: 'Выключить', method: 'PUT', path: '/v1/admin/story-orders', body: { title: o.title, games: [] }, confirm: 'Не показывать хронологию по сюжету у этой серии?' }],
      })),
    }],
    actions: [{
      label: 'Новый порядок', method: 'PUT', path: '/v1/admin/story-orders',
      fields: [{ name: 'title', label: 'Серия' }, { name: 'games', label: 'Игры по порядку сюжета: #ID карточки, по одному в строке', multiline: true }],
    }],
  };
}

async function catalogSearchReport(query) {
  let page;
  try { page = await searchCatalogEditors(query); }
  catch (e) { if (['invalid_catalog_query', 'invalid_catalog_offset', 'invalid_game'].includes(e.message)) throw httpError(400, e.message); throw e; }
  return {
    id: 'catalog-search', title: 'Поиск локальных карточек', at: new Date(),
    summary: [{ label: 'Показано', value: String(page.rows.length) }, { label: 'Страница', value: String(page.offset / 40 + 1) }],
    sections: [{ title: 'Карточки', note: page.hasMore ? 'Есть ещё карточки на следующей странице.' : null,
      columns: ['Игра', 'Платформы', 'ID'], rows: page.rows }],
  };
}

async function catalogHistoryReport() {
  const rows=await catalogHistoryRows();
  return {id:'catalog-history',title:'История изменений карточек',at:new Date(),
    summary:[{label:'Последние изменения',value:String(rows.length)}],
    sections:[{title:'Журнал',note:'Показаны последние 100 операций. Отмена доступна только для последнего изменения конкретной карточки, если после него данные не менялись.',
      columns:['Карточка','Изменения','Дата','Создатель'],rows}]};
}

const REPORTS = { server: serverReport, bingo: bingoReport, catalog: catalogReport, story: storyReport, 'catalog-search': catalogSearchReport, 'catalog-history': catalogHistoryReport };
const TITLES = [
  { id: 'server', title: 'Сервер', icon: '🖥️' },
  { id: 'bingo', title: 'Баланс ретро-бинго', icon: '🎯' },
  { id: 'catalog', title: 'Карточки J2ME, Symbian и Android', icon: '📱' },
  { id: 'story', title: 'Хронология внутри игровых миров', icon: '🧭' },
  { id: 'catalog-search', title: 'Поиск локальных карточек', icon: '🔎' },
  { id: 'catalog-history', title: 'История изменений карточек', icon: '📝' },
];

app.get('/v1/admin/reports', { preHandler: requireCreator }, async () => ({ items: TITLES }));
app.get('/v1/admin/reports/:id', { preHandler: requireCreator }, async (req) => {
  const f = REPORTS[req.params.id];
  if (!Object.hasOwn(REPORTS, req.params.id)) throw httpError(404, 'not_found');
  return f(req.query);
});

app.post('/v1/admin/bingo/swap', { preHandler: requireCreator }, async (req) => {
  await bingoSwap(String(req.body?.taskId ?? ''), String(req.body?.withId ?? ''));
  return { ok: true };
});
app.put('/v1/admin/story-orders', { preHandler: requireCreator }, async (req) => setStoryOrder(req.body?.title, req.body?.games, req.userId));
app.post('/v1/admin/story-orders/reset', { preHandler: requireCreator }, async (req) => {
  await resetStoryOrder(String(req.body?.title ?? ''));
  return { ok: true };
});
app.post('/v1/admin/catalog/mobile-seed', { preHandler: requireCreator }, async () => applyMobileSeed());
