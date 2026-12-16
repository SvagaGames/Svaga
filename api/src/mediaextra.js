// Svaga Movies / Books 1.0, the rest of the features: where to watch, trailers, alerts about new episodes and premieres,
// import of a list (Letterboxd / Goodreads / any CSV the app has read), the player's own tags, and the viewing streak.
import { app, pool, httpError, authenticate, requireCreator, STATUSES, displayNameOf } from './core.js';
import {
  tmdb, tmdbDetails, details, entryRow, itemOf, kindOf, booksSearch, poster, tmdbCard, cached, getJson, GBOOKS, gbKey, gbCard,
} from './media.js';

const FRIENDS_OF = (who) => `(SELECT CASE WHEN f.requester = ${who} THEN f.addressee ELSE f.requester END
    FROM friendships f WHERE f.status = 'accepted' AND (f.requester = ${who} OR f.addressee = ${who}))`;
const limit = { config: { rateLimit: { max: 120, timeWindow: '1 minute' } } };
const MSK = 3 * 3600 * 1000;
const mskDay = (t = Date.now()) => new Date(t + MSK).toISOString().slice(0, 10);
const addDays = (d, n) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
const dayNumber = (d) => Math.floor(Date.parse(`${d}T00:00:00Z`) / 86400000);
const tmdbPath = (id) => { const [p, raw] = id.split(':'); return `/${p === 'm' ? 'movie' : 'tv'}/${raw}`; };

// ---------------------------------------------------------------- where to watch (TMDB, data by JustWatch)

app.get('/v1/movies/items/:item/where', { preHandler: authenticate, ...limit }, async (req) => {
  const id = itemOf(req, 'movies');
  if (id.startsWith('c:')) return { region: null, available: false, groups: [] };
  const region = /^[A-Za-z]{2}$/.test(req.query?.region ?? '') ? String(req.query.region).toUpperCase() : 'RU';
  const r = await tmdb(`${tmdbPath(id)}/watch/providers`, {}, 6 * 3600);
  const all = r.results ?? {};
  const mk = (list) => (list ?? []).map((p) => ({ name: p.provider_name, logo: poster(p.logo_path, 'w92') }));
  const here = all[region];
  const groups = here ? [
    { type: 'flatrate', items: mk(here.flatrate) },
    { type: 'free', items: mk([...(here.free ?? []), ...(here.ads ?? [])]) },
    { type: 'rent', items: mk(here.rent) },
    { type: 'buy', items: mk(here.buy) },
  ].filter((g) => g.items.length) : [];
  const others = Object.keys(all).filter((c) => c !== region && (all[c].flatrate?.length || all[c].free?.length)).slice(0, 12);
  return { region, available: groups.length > 0, link: here?.link ?? null, groups, others, source: 'JustWatch' };
});

// ---------------------------------------------------------------- trailers

app.get('/v1/movies/items/:item/trailers', { preHandler: authenticate, ...limit }, async (req) => {
  const id = itemOf(req, 'movies');
  if (id.startsWith('c:')) return { items: [] };
  const r = await tmdb(`${tmdbPath(id)}/videos`, { include_video_language: 'ru,en,null' }, 12 * 3600);
  const rank = (v) => (v.type === 'Trailer' ? 0 : v.type === 'Teaser' ? 1 : 2) * 2 + (v.iso_639_1 === 'ru' ? 0 : 1);
  const items = (r.results ?? []).filter((v) => v.site === 'YouTube' && /^[\w-]{6,20}$/.test(v.key))
    .sort((a, b) => rank(a) - rank(b) || String(b.published_at).localeCompare(String(a.published_at)))
    .slice(0, 6)
    .map((v) => ({ key: v.key, name: String(v.name ?? '').slice(0, 100), type: v.type, lang: v.iso_639_1 ?? null }));
  return { items };
});

// ---------------------------------------------------------------- alerts (the phone asks now and then and shows them as notifications)

app.post('/v1/:kind/alerts/check', { preHandler: authenticate, config: { rateLimit: { max: 30, timeWindow: '1 hour' } } }, async (req) => {
  if (kindOf(req) === 'books') return booksAlerts(req.userId);
  const today = mskDay();
  const tomorrow = addDays(today, 1);
  const lib = await pool.query(
    `SELECT item_id, title, cover, status FROM media_library
      WHERE user_id = $1 AND kind = 'movies' AND item_id NOT LIKE 'c:%'
        AND (status IN ('playing', 'backlog') OR (item_id LIKE 'tv:%' AND status = 'completed'))
      ORDER BY updated_at DESC LIMIT 80`, [req.userId]);
  const sent = new Set((await pool.query('SELECT key FROM media_alerts_sent WHERE user_id = $1', [req.userId])).rows.map((x) => x.key));
  const out = [];
  const add = (key, a) => { if (!sent.has(key)) out.push({ key, ...a }); };
  for (const x of lib.rows) {
    try {
      const raw = x.item_id;
      const [p, n] = raw.split(':');
      if (p === 'tv') {
        const d = await tmdb(`/tv/${n}`, {}, 6 * 3600);
        const last = d.last_episode_to_air;
        if (last?.air_date && last.air_date <= today && last.air_date >= addDays(today, -2) && x.status !== 'backlog') {
          add(`ep:${raw}:${last.season_number}x${last.episode_number}`, { id: raw, title: x.title, cover: x.cover, kind: 'episode', season: last.season_number, episode: last.episode_number, date: last.air_date });
        }
        const next = d.next_episode_to_air;
        if (next?.air_date === tomorrow && x.status !== 'backlog') {
          add(`epsoon:${raw}:${next.season_number}x${next.episode_number}`, { id: raw, title: x.title, cover: x.cover, kind: 'episode_soon', season: next.season_number, episode: next.episode_number, date: next.air_date });
        }
      } else if (p === 'm') {
        const d = await tmdb(`/movie/${n}`, {}, 6 * 3600);
        const rd = d.release_date;
        if (rd && rd <= today && rd >= addDays(today, -3) && x.status !== 'completed') add(`pm:${raw}`, { id: raw, title: x.title, cover: x.cover, kind: 'premiere', date: rd });
        else if (rd === tomorrow) add(`pmsoon:${raw}`, { id: raw, title: x.title, cover: x.cover, kind: 'premiere_soon', date: rd });
      }
    } catch { /* skip this one */ }
  }
  // a friend rated something that is on your list
  try {
    const fr = await pool.query(
      `SELECT l.item_id, l.title, l.cover, l.rating, l.user_id AS fid
         FROM media_library l
         JOIN users u ON u.id = l.user_id AND u.library_public
        WHERE l.kind = 'movies' AND l.rating IS NOT NULL AND l.updated_at > now() - interval '2 days'
          AND l.user_id IN ${FRIENDS_OF('$1')}
          AND l.item_id IN (SELECT item_id FROM media_library WHERE user_id = $1 AND kind = 'movies' AND status IN ('backlog', 'playing'))
        ORDER BY l.updated_at DESC LIMIT 10`, [req.userId]);
    for (const r of fr.rows) {
      add(`fr:${r.item_id}:${r.fid}`, { id: r.item_id, title: r.title, cover: r.cover, kind: 'friend_rated', season: 0, episode: 0, date: null, friend: await displayNameOf(r.fid), rating: r.rating });
    }
  } catch (e) { req.log.warn({ err: e?.message }, 'friend alerts failed'); }
  if (out.length) {
    await pool.query(
      `INSERT INTO media_alerts_sent (user_id, key) SELECT $1, unnest($2::text[]) ON CONFLICT DO NOTHING`, [req.userId, out.map((o) => o.key)]);
  }
  pool.query("DELETE FROM media_alerts_sent WHERE sent_at < now() - interval '90 days'").catch(() => {});
  return { items: out.slice(0, 20) };
});

// ---------------------------------------------------------------- import

const pickYear = (list, y) => (y ? list.find((c) => c.year && Math.abs(c.year - y) <= 1) ?? list[0] : list[0]);
const normTitle = (s) => String(s ?? '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

async function matchRow(kind, row) {
  const title = String(row.title ?? '').trim().slice(0, 150);
  if (title.length < 1) return null;
  if (kind === 'movies') {
    const r = await tmdb('/search/multi', { query: title, include_adult: 'false' }, 86400);
    const list = (r.results ?? []).map((x) => tmdbCard(x)).filter(Boolean);
    const exact = list.filter((c) => normTitle(c.title) === normTitle(title) || normTitle(c.original) === normTitle(title));
    return pickYear(exact.length ? exact : list, row.year) ?? null;
  }
  const q = row.author ? `${title} ${row.author}` : title;
  const list = await booksSearch(q).catch(() => []);
  const exact = list.filter((c) => normTitle(c.title) === normTitle(title));
  return (exact.length ? exact : list)[0] ?? null;
}

async function putEntry(userId, kind, id, patch) {
  const it = await details(kind, id);
  const cur = (await pool.query('SELECT * FROM media_library WHERE user_id = $1 AND kind = $2 AND item_id = $3', [userId, kind, id])).rows[0];
  if (cur && cur.status === 'completed' && patch.status === 'completed') return 'exists';
  const total = it.size ?? null;
  const progress = patch.status === 'completed' && total ? total : cur?.progress ?? 0;
  await pool.query(
    `INSERT INTO media_library (user_id, kind, item_id, status, rating, notes, favorite, progress, total, started_at, finished_at,
                                title, cover, year, type, genres, people, size)
     VALUES ($1,$2,$3,$4,$5,$6,false,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)
     ON CONFLICT (user_id, kind, item_id) DO UPDATE SET status = EXCLUDED.status, rating = COALESCE(EXCLUDED.rating, media_library.rating),
       progress = EXCLUDED.progress, total = EXCLUDED.total, finished_at = COALESCE(EXCLUDED.finished_at, media_library.finished_at),
       title = EXCLUDED.title, cover = EXCLUDED.cover, year = EXCLUDED.year, type = EXCLUDED.type, genres = EXCLUDED.genres,
       people = EXCLUDED.people, size = EXCLUDED.size, updated_at = now()`,
    [userId, kind, id, patch.status, patch.rating, patch.notes ?? null, progress, total, null, patch.finishedAt,
      it.title, it.cover, it.year, it.type, JSON.stringify(it.genres ?? []), JSON.stringify((it.people ?? it.authors ?? []).slice(0, 5)), it.size ?? null]);
  return cur ? 'updated' : 'added';
}

// Rows come from the phone, which has read the file (Letterboxd, Goodreads, Kinopoisk export or any CSV): up to 20 per call.
app.post('/v1/:kind/import', { preHandler: authenticate, config: { rateLimit: { max: 40, timeWindow: '1 minute' } } }, async (req) => {
  const kind = kindOf(req);
  const rows = Array.isArray(req.body?.rows) ? req.body.rows.slice(0, 20) : [];
  if (!rows.length) throw httpError(400, 'empty');
  const today = mskDay();
  const res = [];
  for (const raw of rows) {
    const title = String(raw?.title ?? '').slice(0, 150);
    try {
      const m = await matchRow(kind, { title, year: Number.isInteger(raw?.year) ? raw.year : null, author: raw?.author });
      if (!m) { res.push({ title, result: 'notfound' }); continue; }
      const rating = Number.isInteger(raw?.rating) && raw.rating >= 1 && raw.rating <= 10 ? raw.rating : null;
      const date = /^\d{4}-\d{2}-\d{2}$/.test(raw?.date ?? '') && raw.date <= today ? raw.date : null;
      let status = STATUSES.includes(raw?.status) ? raw.status : (date || rating ? 'completed' : 'backlog');
      if (status === 'completed' && !date) { /* no date: finished today is wrong, leave it empty */ }
      const r = await putEntry(req.userId, kind, m.id, { status, rating, notes: null, finishedAt: status === 'completed' ? date : null });
      res.push({ title, result: r, matched: m.title, id: m.id });
    } catch (e) {
      req.log.warn({ err: e?.message }, 'import row failed');
      res.push({ title, result: 'error' });
    }
  }
  return { items: res };
});

// ---------------------------------------------------------------- the player's own tags

const cleanTags = (a) => [...new Set((Array.isArray(a) ? a : []).map((t) => String(t).replace(/\s+/g, ' ').trim().slice(0, 24)).filter(Boolean))].slice(0, 8);

app.put('/v1/:kind/library/:item/tags', { preHandler: authenticate, config: { rateLimit: { max: 90, timeWindow: '1 minute' } } }, async (req) => {
  const kind = kindOf(req);
  const id = itemOf(req, kind);
  const tags = cleanTags(req.body?.tags);
  const r = await pool.query('UPDATE media_library SET tags = $4 WHERE user_id = $1 AND kind = $2 AND item_id = $3 RETURNING *',
    [req.userId, kind, id, JSON.stringify(tags)]);
  if (!r.rowCount) throw httpError(404, 'not_in_library');
  return { entry: entryRow(r.rows[0]) };
});

// ---------------------------------------------------------------- the viewing streak

/** Days on which the player finished something, ticked an episode or wrote a review (Moscow time). */
export async function activityDays(userId, kind) {
  const r = await pool.query(
    `SELECT d::text AS day FROM (
        SELECT finished_at AS d FROM media_library WHERE user_id = $1 AND kind = $2 AND finished_at IS NOT NULL
        UNION SELECT started_at FROM media_library WHERE user_id = $1 AND kind = $2 AND started_at IS NOT NULL
        UNION SELECT (watched_at AT TIME ZONE 'Europe/Moscow')::date FROM media_episodes WHERE user_id = $1 AND $2 = 'movies'
        UNION SELECT day FROM media_pages WHERE user_id = $1 AND $2 = 'books'
        UNION SELECT (created_at AT TIME ZONE 'Europe/Moscow')::date FROM media_reviews WHERE user_id = $1 AND kind = $2
     ) x WHERE d IS NOT NULL ORDER BY d`, [userId, kind]);
  return r.rows.map((x) => x.day);
}

const STREAK_SP = { 3: 20, 7: 50, 14: 100, 30: 250, 60: 400, 100: 700, 200: 1200, 365: 2500 };

export async function streakOf(userId, kind) {
  const days = await activityDays(userId, kind);
  const nums = days.map(dayNumber);
  const today = dayNumber(mskDay());
  let best = 0;
  let run = 0;
  let prev = null;
  for (const n of nums) { run = prev !== null && n === prev + 1 ? run + 1 : 1; best = Math.max(best, run); prev = n; }
  const set = new Set(nums);
  let cur = 0;
  let d = set.has(today) ? today : today - 1;
  while (set.has(d)) { cur++; d--; }
  // a milestone is paid once, for the best run so far
  for (const [n, sp] of Object.entries(STREAK_SP)) {
    if (best >= Number(n)) {
      await pool.query('INSERT INTO media_bonus (user_id, kind, source, idx, sp) VALUES ($1, $2, $3, 0, $4) ON CONFLICT DO NOTHING',
        [userId, kind, `streak:${n}`, sp]).catch(() => {});
    }
  }
  const nextGoal = Object.keys(STREAK_SP).map(Number).find((n) => n > cur) ?? null;
  return { current: cur, best, doneToday: set.has(today), nextGoal, nextSp: nextGoal ? STREAK_SP[nextGoal] : null };
}

app.get('/v1/:kind/streak', { preHandler: authenticate }, async (req) => streakOf(req.userId, kindOf(req)));

// ---------------------------------------------------------------- watching / reading together

const sortedPair = (a, b) => (String(a) < String(b) ? [a, b] : [b, a]);

async function roomOf(userId, kind, room) {
  if (!/^[0-9a-f-]{36}$/i.test(room)) throw httpError(404, 'not_found');
  const r = await pool.query('SELECT * FROM media_together WHERE id = $1 AND kind = $2 AND (user_a = $3 OR user_b = $3)', [room, kind, userId]);
  if (!r.rowCount) throw httpError(404, 'not_found');
  return r.rows[0];
}

app.get('/v1/:kind/together', { preHandler: authenticate }, async (req) => {
  const kind = kindOf(req);
  const rooms = (await pool.query('SELECT * FROM media_together WHERE kind = $1 AND (user_a = $2 OR user_b = $2) ORDER BY created_at', [kind, req.userId])).rows;
  const out = [];
  for (const r of rooms) {
    const fid = r.user_a === req.userId ? r.user_b : r.user_a;
    const items = (await pool.query(
      `SELECT i.item_id, i.title, i.cover, i.year, i.added_by,
              (SELECT vote FROM media_together_votes v WHERE v.room_id = i.room_id AND v.item_id = i.item_id AND v.user_id = $2) AS mine,
              (SELECT vote FROM media_together_votes v WHERE v.room_id = i.room_id AND v.item_id = i.item_id AND v.user_id = $3) AS theirs,
              (SELECT status FROM media_library l WHERE l.user_id = $2 AND l.kind = $4 AND l.item_id = i.item_id) AS my_status
         FROM media_together_items i WHERE i.room_id = $1 ORDER BY i.added_at DESC`, [r.id, req.userId, fid, kind])).rows;
    out.push({
      id: r.id, friend: { id: fid, name: await displayNameOf(fid) },
      items: items.map((x) => ({ id: x.item_id, title: x.title, cover: x.cover, year: x.year, mine: x.mine ?? 0, theirs: x.theirs ?? 0, mine_added: x.added_by === req.userId, status: x.my_status ?? null })),
    });
  }
  return { rooms: out };
});

app.post('/v1/:kind/together', { preHandler: authenticate }, async (req) => {
  const kind = kindOf(req);
  const fid = String(req.body?.friend ?? '');
  if (!/^[0-9a-f-]{36}$/i.test(fid) || fid === req.userId) throw httpError(400, 'bad_friend');
  const ok = await pool.query(
    `SELECT 1 FROM friendships WHERE status = 'accepted' AND ((requester = $1 AND addressee = $2) OR (requester = $2 AND addressee = $1))`, [req.userId, fid]);
  if (!ok.rowCount) throw httpError(403, 'not_friends');
  const [a, b] = sortedPair(req.userId, fid);
  const r = await pool.query(
    `INSERT INTO media_together (kind, user_a, user_b) VALUES ($1, $2, $3)
     ON CONFLICT (kind, user_a, user_b) DO UPDATE SET kind = EXCLUDED.kind RETURNING id`, [kind, a, b]);
  return { id: r.rows[0].id };
});

app.post('/v1/:kind/together/:room/items', { preHandler: authenticate, config: { rateLimit: { max: 60, timeWindow: '1 minute' } } }, async (req) => {
  const kind = kindOf(req);
  const room = await roomOf(req.userId, kind, req.params.room);
  const id = String(req.body?.item ?? '');
  if (!/^(m|tv|gb|ol|c):[A-Za-z0-9_-]{1,64}$/.test(id)) throw httpError(400, 'bad_item');
  const n = (await pool.query('SELECT count(*)::int AS n FROM media_together_items WHERE room_id = $1', [room.id])).rows[0].n;
  if (n >= 60) throw httpError(400, 'too_many');
  const it = await details(kind, id);
  await pool.query(
    `INSERT INTO media_together_items (room_id, item_id, title, cover, year, added_by) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING`,
    [room.id, id, it.title, it.cover, it.year, req.userId]);
  await pool.query(
    `INSERT INTO media_together_votes (room_id, item_id, user_id, vote) VALUES ($1,$2,$3,1) ON CONFLICT DO NOTHING`, [room.id, id, req.userId]);
  return { ok: true };
});

app.put('/v1/:kind/together/:room/vote', { preHandler: authenticate }, async (req) => {
  const room = await roomOf(req.userId, kindOf(req), req.params.room);
  const id = String(req.body?.item ?? '');
  const vote = Number(req.body?.vote);
  if (![-1, 0, 1].includes(vote)) throw httpError(400, 'bad_vote');
  const has = await pool.query('SELECT 1 FROM media_together_items WHERE room_id = $1 AND item_id = $2', [room.id, id]);
  if (!has.rowCount) throw httpError(404, 'not_found');
  if (vote === 0) await pool.query('DELETE FROM media_together_votes WHERE room_id = $1 AND item_id = $2 AND user_id = $3', [room.id, id, req.userId]);
  else await pool.query(
    `INSERT INTO media_together_votes (room_id, item_id, user_id, vote) VALUES ($1,$2,$3,$4)
     ON CONFLICT (room_id, item_id, user_id) DO UPDATE SET vote = EXCLUDED.vote`, [room.id, id, req.userId, vote]);
  return { ok: true };
});

app.delete('/v1/:kind/together/:room/items/:item', { preHandler: authenticate }, async (req) => {
  const room = await roomOf(req.userId, kindOf(req), req.params.room);
  await pool.query('DELETE FROM media_together_items WHERE room_id = $1 AND item_id = $2', [room.id, req.params.item]);
  return { ok: true };
});

app.delete('/v1/:kind/together/:room', { preHandler: authenticate }, async (req) => {
  const room = await roomOf(req.userId, kindOf(req), req.params.room);
  await pool.query('DELETE FROM media_together WHERE id = $1', [room.id]);
  return { ok: true };
});

// ---------------------------------------------------------------- seasonal events (Movies)

const EVENTS = [
  { id: 'valentine', emoji: '💘', ru: 'Ко Дню всех влюблённых', en: 'For Valentine’s Day', from: '02-01', to: '02-14', genres: '10749' },
  { id: 'oscar', emoji: '🏆', ru: 'К «Оскару»: признанные драмы', en: 'Awards season: acclaimed dramas', from: '02-15', to: '03-15', genres: '18' },
  { id: 'space', emoji: '🚀', ru: 'Ко Дню космонавтики', en: 'Space Day', from: '04-05', to: '04-12', genres: '878' },
  { id: 'victory', emoji: '🎖️', ru: 'Ко Дню Победы', en: 'Victory Day', from: '05-01', to: '05-09', genres: '10752' },
  { id: 'summer', emoji: '☀️', ru: 'Летние блокбастеры', en: 'Summer blockbusters', from: '06-15', to: '08-31', genres: '28|12' },
  { id: 'halloween', emoji: '🎃', ru: 'К Хэллоуину', en: 'For Halloween', from: '10-15', to: '11-01', genres: '27' },
  { id: 'newyear', emoji: '🎄', ru: 'Новогоднее настроение', en: 'Holiday mood', from: '12-15', to: '01-08', genres: '10751' },
];
const inRange = (md, from, to) => (from <= to ? md >= from && md <= to : md >= from || md <= to);

app.get('/v1/movies/events', { preHandler: authenticate, config: { rateLimit: { max: 60, timeWindow: '1 minute' } } }, async () => {
  const md = mskDay().slice(5);
  const out = [];
  for (const e of EVENTS.filter((x) => inRange(md, x.from, x.to))) {
    let items = [];
    try {
      const r = await tmdb('/discover/movie', {
        with_genres: e.genres, 'vote_count.gte': e.id === 'summer' ? 2000 : 1500, sort_by: e.id === 'summer' ? 'popularity.desc' : 'vote_average.desc',
        'primary_release_date.gte': e.id === 'summer' ? `${new Date().getFullYear() - 3}-01-01` : undefined, include_adult: 'false',
      }, 12 * 3600);
      items = (r.results ?? []).map((x) => tmdbCard(x, 'movie')).filter(Boolean).slice(0, 20);
    } catch { /* none */ }
    if (items.length) out.push({ id: e.id, emoji: e.emoji, ru: e.ru, en: e.en, items });
  }
  return { events: out };
});

// ---------------------------------------------------------------- Books: new releases of favourite authors, series

const norm = (s) => String(s ?? '').toLowerCase().replace(/ё/g, 'е').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

async function favouriteAuthors(userId, n = 8) {
  const r = await pool.query(
    `SELECT a AS name, count(*)::int AS c, avg(rating) AS avg FROM media_library l, jsonb_array_elements_text(COALESCE(l.people, '[]'::jsonb)) a
      WHERE l.user_id = $1 AND l.kind = 'books' AND l.status IN ('completed', 'playing')
      GROUP BY a ORDER BY (count(*) * 2 + COALESCE(avg(rating), 5)) DESC LIMIT $2`, [userId, n]);
  return r.rows.map((x) => x.name);
}

/** Newest books by one author from Google Books; only those the author really wrote. */
async function newestBy(author) {
  const q = `inauthor:"${author.replace(/"/g, '')}"`;
  const r = await cached(`gb:new:${norm(author)}`, 12 * 3600, () => getJson(`${GBOOKS}/volumes?q=${encodeURIComponent(q)}&orderBy=newest&maxResults=20&printType=books${gbKey()}`)).catch(() => ({ items: [] }));
  return (r.items ?? []).map((v) => ({ card: gbCard(v), authors: v.volumeInfo?.authors ?? [] }))
    .filter((x) => x.card.title && x.card.date && x.authors.some((a) => norm(a) === norm(author)))
    .map((x) => ({ ...x.card, author }));
}

const monthStart = (d) => d.slice(0, 7);

async function releasesFor(userId, fromDay, withFuture = true) {
  const authors = await favouriteAuthors(userId);
  const have = new Set((await pool.query("SELECT item_id FROM media_library WHERE user_id = $1 AND kind = 'books'", [userId])).rows.map((x) => x.item_id));
  const titles = new Set((await pool.query("SELECT title FROM media_library WHERE user_id = $1 AND kind = 'books'", [userId])).rows.map((x) => norm(x.title)));
  const out = [];
  for (const a of authors) {
    for (const b of await newestBy(a)) {
      const d = b.date.length >= 10 ? b.date : b.date.length === 7 ? `${b.date}-01` : null; // a bare year says nothing
      if (!d || d < fromDay || (!withFuture && d > mskDay()) || have.has(b.id) || titles.has(norm(b.title))) continue;
      out.push({ id: b.id, title: b.title, cover: b.cover, date: d, exact: b.date.length >= 10, author: a });
    }
  }
  const seen = new Set();
  return out.sort((x, y) => y.date.localeCompare(x.date)).filter((x) => (seen.has(norm(x.title)) ? false : seen.add(norm(x.title)))).slice(0, 40);
}

app.get('/v1/books/releases', { preHandler: authenticate, config: { rateLimit: { max: 30, timeWindow: '1 minute' } } }, async (req) => {
  const authors = await favouriteAuthors(req.userId);
  return { authors, items: await releasesFor(req.userId, addDays(mskDay(), -90)) };
});

async function booksAlerts(userId) {
  const sent = new Set((await pool.query('SELECT key FROM media_alerts_sent WHERE user_id = $1', [userId])).rows.map((x) => x.key));
  const today = mskDay();
  const out = (await releasesFor(userId, addDays(today, -14), false)).filter((x) => x.exact && !sent.has(`bk:${x.id}`))
    .slice(0, 10).map((x) => ({ key: `bk:${x.id}`, id: x.id, title: x.title, cover: x.cover, kind: 'release', season: 0, episode: 0, date: x.date, friend: x.author }));
  if (out.length) await pool.query('INSERT INTO media_alerts_sent (user_id, key) SELECT $1, unnest($2::text[]) ON CONFLICT DO NOTHING', [userId, out.map((o) => o.key)]);
  return { items: out };
}

const SERIES_RES = [
  /\(([^()]{2,60}?)[,;]?\s*(?:#|№|кн\.?|книга|book|том|vol\.?)\s*(\d{1,3})\)/i,
  /^(.{2,60}?)[.:,]\s*(?:книга|book|том|часть|vol\.?)\s*(\d{1,3})\b/i,
  /^(.{2,60}?)\s*(?:#|№)\s*(\d{1,3})\b/,
];
function seriesOf(title) {
  for (const re of SERIES_RES) { const m = String(title ?? '').match(re); if (m) return { name: m[1].trim(), n: Number(m[2]) }; }
  return null;
}

app.get('/v1/books/items/:item/series', { preHandler: authenticate, config: { rateLimit: { max: 30, timeWindow: '1 minute' } } }, async (req) => {
  const id = itemOf(req, 'books');
  const it = await details('books', id);
  const s = seriesOf(it.title);
  if (!s) return { series: null };
  const author = (it.people ?? it.authors ?? [])[0] ?? '';
  const found = new Map();
  found.set(s.n, { n: s.n, id, title: it.title, cover: it.cover });
  for (const x of await booksSearch(`${s.name} ${author}`.trim())) {
    const t = seriesOf(x.title);
    if (!t || norm(t.name) !== norm(s.name) || found.has(t.n)) continue;
    if (author && !(x.authors ?? []).some((a) => norm(a) === norm(author))) continue;
    found.set(t.n, { n: t.n, id: x.id, title: x.title, cover: x.cover });
  }
  const books = [...found.values()].sort((a, b) => a.n - b.n);
  const mine = new Set((await pool.query("SELECT item_id FROM media_library WHERE user_id = $1 AND kind = 'books' AND status = 'completed'", [req.userId])).rows.map((x) => x.item_id));
  const next = books.find((b) => b.n > s.n && !mine.has(b.id)) ?? null;
  return { series: s.name, number: s.n, books: books.map((b) => ({ ...b, done: mine.has(b.id) })), next };
});

// ---------------------------------------------------------------- Books: pages by day and the daily goal

app.post('/v1/books/items/:item/pages', { preHandler: authenticate, config: { rateLimit: { max: 90, timeWindow: '1 minute' } } }, async (req) => {
  const id = itemOf(req, 'books');
  const pages = Number(req.body?.pages);
  if (!Number.isInteger(pages) || pages < 1 || pages > 2000) throw httpError(400, 'bad_pages');
  const today = mskDay();
  const day = /^\d{4}-\d{2}-\d{2}$/.test(req.body?.day ?? '') && req.body.day <= today && req.body.day >= addDays(today, -30) ? req.body.day : today;
  let cur = (await pool.query("SELECT * FROM media_library WHERE user_id = $1 AND kind = 'books' AND item_id = $2", [req.userId, id])).rows[0];
  if (!cur) { await putEntry(req.userId, 'books', id, { status: 'playing', rating: null, finishedAt: null }); cur = (await pool.query("SELECT * FROM media_library WHERE user_id = $1 AND kind = 'books' AND item_id = $2", [req.userId, id])).rows[0]; }
  const total = cur.total ?? null;
  const progress = total ? Math.min(total, (cur.progress ?? 0) + pages) : (cur.progress ?? 0) + pages;
  const finished = total && progress >= total;
  await pool.query(
    `UPDATE media_library SET progress = $4,
       status = CASE WHEN $5 THEN 'completed' WHEN status IN ('backlog') OR status IS NULL THEN 'playing' ELSE status END,
       started_at = COALESCE(started_at, $6::date), finished_at = CASE WHEN $5 THEN COALESCE(finished_at, $6::date) ELSE finished_at END, updated_at = now()
     WHERE user_id = $1 AND kind = 'books' AND item_id = $3 AND $2 > 0`, [req.userId, pages, id, progress, !!finished, day]);
  await pool.query(
    `INSERT INTO media_pages (user_id, item_id, day, pages) VALUES ($1, $2, $3, $4)
     ON CONFLICT (user_id, item_id, day) DO UPDATE SET pages = media_pages.pages + EXCLUDED.pages`, [req.userId, id, day, pages]);
  const r = (await pool.query("SELECT * FROM media_library WHERE user_id = $1 AND kind = 'books' AND item_id = $2", [req.userId, id])).rows[0];
  return { entry: entryRow(r) };
});

app.get('/v1/books/pages', { preHandler: authenticate }, async (req) => {
  const today = mskDay();
  const rows = (await pool.query(
    `SELECT day::text AS day, sum(pages)::int AS pages FROM media_pages WHERE user_id = $1 AND day >= $2::date GROUP BY day ORDER BY day`,
    [req.userId, addDays(today, -89)])).rows;
  const goal = (await pool.query("SELECT daily_pages FROM media_settings WHERE user_id = $1 AND kind = 'books'", [req.userId])).rows[0]?.daily_pages ?? null;
  const byDay = Object.fromEntries(rows.map((r) => [r.day, r.pages]));
  const week = [...Array(7)].reduce((s, _, i) => s + (byDay[addDays(today, -i)] ?? 0), 0);
  let hit = 0;
  if (goal) { let d = byDay[today] >= goal ? today : addDays(today, -1); while (byDay[d] >= goal) { hit++; d = addDays(d, -1); } }
  return { today: byDay[today] ?? 0, week, total90: rows.reduce((s, r) => s + r.pages, 0), goal, goalStreak: hit, days: rows };
});

app.put('/v1/books/pages/goal', { preHandler: authenticate }, async (req) => {
  const n = Number(req.body?.pages);
  if (!Number.isInteger(n) || n < 0 || n > 5000) throw httpError(400, 'bad_goal');
  if (n === 0) await pool.query("DELETE FROM media_settings WHERE user_id = $1 AND kind = 'books'", [req.userId]);
  else await pool.query(
    `INSERT INTO media_settings (user_id, kind, daily_pages) VALUES ($1, 'books', $2)
     ON CONFLICT (user_id, kind) DO UPDATE SET daily_pages = EXCLUDED.daily_pages`, [req.userId, n]);
  return { ok: true };
});

// ---------------------------------------------------------------- Oscars (Movies): an event that switches itself on by the dates

// Key dates of each ceremony (Academy schedule). The nominees and the winners are entered by the creator
// (PUT /v1/movies/oscar/data); until they are there the event shows the countdown and acclaimed films.
const OSCARS = {
  2027: { number: 99, shortlist: '2026-12-15', nominations: '2027-01-21', ceremony: '2027-03-14' },
};
const OSCAR_AFTER_DAYS = 14;

function oscarState(today = mskDay(), now = Date.now()) {
  for (const [year, d] of Object.entries(OSCARS)) {
    if (today < d.shortlist || today > addDays(d.ceremony, OSCAR_AFTER_DAYS)) continue;
    // the ceremony starts at 4 pm Pacific, which is 00:00 UTC the next day: picks close then
    const lockAt = Date.parse(`${addDays(d.ceremony, 1)}T00:00:00Z`);
    const phase = today < d.nominations ? 'shortlist' : now < lockAt ? 'nominees' : 'ceremony';
    return { year: Number(year), ...d, phase, lockAt };
  }
  return null;
}

/** Lines like «Лучший фильм | Sinners (2025); One Battle After Another (2025)*»: * marks the winner. */
function parseOscarText(text) {
  const cats = [];
  for (const raw of String(text ?? '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const [name, rest] = line.split('|').map((x) => x.trim());
    if (!name || !rest) continue;
    const nominees = rest.split(';').map((x) => x.trim()).filter(Boolean).map((x) => {
      const winner = x.endsWith('*');
      const t = x.replace(/\*$/, '').trim();
      const m = t.match(/^(.*?)\s*\((\d{4})\)$/);
      const idm = t.match(/^m:\d+$/);
      return idm ? { id: t, winner } : { title: (m ? m[1] : t).trim(), year: m ? Number(m[2]) : null, winner };
    });
    cats.push({ id: `c${cats.length + 1}`, name, nominees });
  }
  return cats;
}

async function resolveNominee(n) {
  if (n.id) return n;
  const r = await tmdb('/search/movie', { query: n.title, ...(n.year ? { primary_release_year: n.year } : {}), include_adult: 'false' }, 7 * 86400);
  const x = (r.results ?? [])[0];
  const card = x ? tmdbCard(x, 'movie') : null;
  return { ...n, id: card?.id ?? null, title: card?.title ?? n.title, year: card?.year ?? n.year, cover: card?.cover ?? null };
}

app.put('/v1/movies/oscar/data', { preHandler: requireCreator, config: { rateLimit: { max: 10, timeWindow: '1 minute' } } }, async (req) => {
  const year = Number(req.body?.year);
  if (!OSCARS[year]) throw httpError(400, 'invalid_year');
  const cats = parseOscarText(req.body?.text);
  if (!cats.length) throw httpError(400, 'empty');
  const out = [];
  for (const c of cats.slice(0, 30)) {
    const nominees = [];
    for (const n of c.nominees.slice(0, 12)) nominees.push(await resolveNominee(n));
    out.push({ ...c, nominees });
  }
  await pool.query(
    `INSERT INTO media_oscar (year, data, text, updated_at) VALUES ($1, $2, $3, now())
     ON CONFLICT (year) DO UPDATE SET data = EXCLUDED.data, text = EXCLUDED.text, updated_at = now()`,
    [year, JSON.stringify(out), String(req.body.text).slice(0, 20000)]);
  return { ok: true, categories: out.length, unresolved: out.flatMap((c) => c.nominees.filter((n) => !n.id).map((n) => n.title)) };
});

app.get('/v1/movies/oscar', { preHandler: authenticate, ...limit }, async (req) => {
  const st = oscarState();
  if (!st) return { active: false };
  const row = (await pool.query('SELECT data, text FROM media_oscar WHERE year = $1', [st.year])).rows[0];
  const cats = row?.data ?? [];
  const ids = cats.flatMap((c) => c.nominees.map((n) => n.id)).filter(Boolean);
  const seen = new Set(ids.length ? (await pool.query(
    "SELECT item_id FROM media_library WHERE user_id = $1 AND kind = 'movies' AND status = 'completed' AND item_id = ANY($2)", [req.userId, ids])).rows.map((x) => x.item_id) : []);
  const picks = Object.fromEntries((await pool.query('SELECT category, item_id FROM media_oscar_picks WHERE year = $1 AND user_id = $2', [st.year, req.userId]))
    .rows.map((x) => [x.category, x.item_id]));
  const announced = cats.some((c) => c.nominees.some((n) => n.winner));
  let correct = 0; let decided = 0;
  const categories = cats.map((c) => {
    const win = c.nominees.find((n) => n.winner)?.id ?? null;
    if (win) { decided += 1; if (picks[c.id] === win) correct += 1; }
    return { id: c.id, name: c.name, winner: win, pick: picks[c.id] ?? null,
      nominees: c.nominees.map((n) => ({ id: n.id, title: n.title, year: n.year, cover: n.cover ?? null, winner: Boolean(n.winner), watched: seen.has(n.id) })) };
  });
  let picksOfYear = [];
  if (!cats.length) {
    try {
      const r = await tmdb('/discover/movie', { with_genres: '18', 'vote_count.gte': 800, sort_by: 'vote_average.desc',
        'primary_release_date.gte': `${st.year - 1}-01-01`, include_adult: 'false' }, 12 * 3600);
      picksOfYear = (r.results ?? []).map((x) => tmdbCard(x, 'movie')).filter(Boolean).slice(0, 20);
    } catch { /* none */ }
  }
  const bp = categories[0];
  return {
    active: true, year: st.year, number: st.number, phase: st.phase, announced,
    dates: { shortlist: st.shortlist, nominations: st.nominations, ceremony: st.ceremony },
    locked: st.phase === 'ceremony', categories, score: { correct, decided, total: categories.length },
    marathon: bp ? { seen: bp.nominees.filter((n) => n.watched).length, total: bp.nominees.length } : null,
    picks: picksOfYear, text: req.role === 'creator' ? row?.text ?? '' : undefined,
  };
});

app.put('/v1/movies/oscar/picks', { preHandler: authenticate, config: { rateLimit: { max: 60, timeWindow: '1 minute' } } }, async (req) => {
  const st = oscarState();
  if (!st || st.phase !== 'nominees') throw httpError(409, 'picks_closed');
  const row = (await pool.query('SELECT data FROM media_oscar WHERE year = $1', [st.year])).rows[0];
  const cat = (row?.data ?? []).find((c) => c.id === req.body?.category);
  const id = String(req.body?.itemId ?? '');
  if (!cat || !cat.nominees.some((n) => n.id === id)) throw httpError(400, 'invalid_pick');
  await pool.query(
    `INSERT INTO media_oscar_picks (year, user_id, category, item_id) VALUES ($1, $2, $3, $4)
     ON CONFLICT (year, user_id, category) DO UPDATE SET item_id = EXCLUDED.item_id`, [st.year, req.userId, cat.id, id]);
  return { ok: true };
});
