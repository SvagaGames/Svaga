// Svaga Movies and Svaga Books: the same Svaga ID accounts and friends as Svaga Archive.
// Films and series come from TMDB (key in TMDB_API_KEY), books from Google Books with Open Library as a fallback.
// Anything a provider does not know can be added by hand. Covers go through /v1/media/img so phones in any country see them.
import crypto from 'node:crypto';
import {
  app, pool, env, httpError, authenticate, intParam, avatarVersion, NAME_SQL, UUID_RE, STATUSES,
} from './core.js';
import { translateText } from './catalog.js';

const KINDS = new Set(['movies', 'books']);
const TMDB = 'https://api.themoviedb.org/3';
const GBOOKS = 'https://www.googleapis.com/books/v1';
const OL = 'https://openlibrary.org';
const IMG_HOSTS = new Set(['image.tmdb.org', 'books.google.com', 'books.googleusercontent.com', 'covers.openlibrary.org']);
const mediaLimit = { config: { rateLimit: { max: 120, timeWindow: '1 minute' } } };

export const tmdbConfigured = () => Boolean(env.TMDB_API_KEY);

const kindOf = (req) => {
  const k = req.params.kind;
  if (!KINDS.has(k)) throw httpError(404, 'not_found');
  return k;
};
const ITEM_RE = /^(m|tv|gb|ol|c):[A-Za-z0-9_-]{1,64}$/;
const itemOf = (req, kind) => {
  const id = String(req.params.item ?? '');
  if (!ITEM_RE.test(id)) throw httpError(400, 'invalid_item');
  const p = id.split(':')[0];
  const ok = kind === 'movies' ? ['m', 'tv', 'c'].includes(p) : ['gb', 'ol', 'c'].includes(p);
  if (!ok) throw httpError(400, 'invalid_item');
  return id;
};

// ---------------------------------------------------------------- http cache

async function cached(key, ttlSec, load) {
  const hit = await pool.query('SELECT data, fetched_at FROM media_http_cache WHERE key = $1', [key]);
  const row = hit.rows[0];
  if (row && Date.now() - new Date(row.fetched_at).getTime() < ttlSec * 1000) return row.data;
  try {
    const data = await load();
    await pool.query(
      `INSERT INTO media_http_cache (key, data) VALUES ($1, $2)
       ON CONFLICT (key) DO UPDATE SET data = EXCLUDED.data, fetched_at = now()`, [key, JSON.stringify(data)]);
    return data;
  } catch (e) {
    if (row) return row.data; // stale is better than nothing
    throw e;
  }
}

async function getJson(url, headers = {}) {
  const r = await fetch(url, { headers: { accept: 'application/json', 'user-agent': 'SvagaGames/1.0 (svagagames.github.io)', ...headers }, signal: AbortSignal.timeout(15000) });
  if (r.status === 404) throw httpError(404, 'not_found');
  if (!r.ok) throw httpError(502, 'provider_error', { provider: new URL(url).host, status: r.status });
  return r.json();
}

const img = (u) => {
  if (!u) return null;
  const s = String(u).replace(/^http:/, 'https:');
  return `/v1/media/img?u=${encodeURIComponent(s)}`;
};
const year = (d) => (d && /^\d{4}/.test(d) ? Number(String(d).slice(0, 4)) : null);
const clean = (s, n = 6000) => (s ? String(s).replace(/<br\s*\/?>/gi, '\n').replace(/<\/p>/gi, '\n\n').replace(/<[^>]+>/g, '').replace(/&quot;/g, '"').replace(/&amp;/g, '&').replace(/&#39;/g, "'").replace(/\n{3,}/g, '\n\n').trim().slice(0, n) : null);

// ---------------------------------------------------------------- TMDB

function tmdbUrl(path, params = {}) {
  if (!env.TMDB_API_KEY) throw httpError(503, 'movies_not_configured');
  const q = new URLSearchParams({ language: 'ru-RU', ...params });
  // a v4 token (long JWT) goes in the header, a v3 key in the query
  if (env.TMDB_API_KEY.length < 60) q.set('api_key', env.TMDB_API_KEY);
  return `${TMDB}${path}?${q}`;
}
const tmdbHeaders = () => (env.TMDB_API_KEY.length >= 60 ? { authorization: `Bearer ${env.TMDB_API_KEY}` } : {});
const tmdb = (path, params, ttl) => cached(`tmdb:${path}?${new URLSearchParams(params ?? {})}`, ttl, () => getJson(tmdbUrl(path, params), tmdbHeaders()));
const poster = (p, size = 'w342') => (p ? img(`https://image.tmdb.org/t/p/${size}${p}`) : null);

function tmdbCard(x, forced) {
  const type = forced ?? x.media_type ?? (x.title ? 'movie' : 'tv');
  if (type !== 'movie' && type !== 'tv') return null;
  return {
    id: `${type === 'movie' ? 'm' : 'tv'}:${x.id}`,
    type: type === 'movie' ? 'movie' : 'series',
    title: x.title ?? x.name ?? '',
    original: x.original_title ?? x.original_name ?? null,
    year: year(x.release_date ?? x.first_air_date),
    date: x.release_date ?? x.first_air_date ?? null,
    cover: poster(x.poster_path),
    score: x.vote_count >= 5 ? Math.round((x.vote_average ?? 0) * 10) / 10 : null,
  };
}

async function tmdbDetails(id, ttl = 7 * 86400) {
  const [p, raw] = id.split(':');
  const type = p === 'm' ? 'movie' : 'tv';
  const d = await tmdb(`/${type}/${raw}`, { append_to_response: 'credits,recommendations' }, ttl);
  let overview = d.overview || null;
  if (!overview) {
    try {
      const en = await tmdb(`/${type}/${raw}`, { language: 'en-US' }, 30 * 86400);
      if (en.overview) overview = await cached(`tr:${id}`, 365 * 86400, () => translateText(en.overview, 'ru'));
    } catch { /* no description then */ }
  }
  const crew = d.credits?.crew ?? [];
  const people = type === 'movie'
    ? crew.filter((c) => c.job === 'Director').map((c) => c.name)
    : (d.created_by ?? []).map((c) => c.name);
  return {
    ...tmdbCard(d, type),
    description: overview,
    genres: (d.genres ?? []).map((g) => g.name),
    people,
    cast: (d.credits?.cast ?? []).slice(0, 10).map((c) => ({ name: c.name, role: c.character ?? null, photo: poster(c.profile_path, 'w185') })),
    runtime: type === 'movie' ? (d.runtime || null) : (d.episode_run_time?.[0] || d.last_episode_to_air?.runtime || null),
    seasons: type === 'tv' ? d.number_of_seasons ?? null : null,
    episodes: type === 'tv' ? d.number_of_episodes ?? null : null,
    nextEpisode: type === 'tv' && d.next_episode_to_air
      ? { date: d.next_episode_to_air.air_date, season: d.next_episode_to_air.season_number, episode: d.next_episode_to_air.episode_number, name: d.next_episode_to_air.name }
      : null,
    state: d.status ?? null,
    countries: (d.production_countries ?? d.origin_country ?? []).map((c) => (typeof c === 'string' ? c : c.iso_3166_1)),
    backdrop: d.backdrop_path ? img(`https://image.tmdb.org/t/p/w780${d.backdrop_path}`) : null,
    similar: (d.recommendations?.results ?? []).slice(0, 12).map((x) => tmdbCard(x, type)).filter(Boolean),
    size: type === 'movie' ? (d.runtime || null) : (d.number_of_episodes ?? null),
  };
}

const MOVIE_SECTIONS = {
  trending: ['Популярно на неделе', '/trending/all/week', {}],
  now: ['Сейчас в кино', '/movie/now_playing', { region: 'RU' }],
  upcoming: ['Скоро в кино', '/movie/upcoming', { region: 'RU' }],
  series: ['Популярные сериалы', '/tv/popular', {}],
  airing: ['Сериалы в эфире', '/tv/on_the_air', {}],
  top: ['Лучшие фильмы', '/movie/top_rated', {}],
};

/** Films and series from the cached catalogue sections: the pool for the daily quiz. */
export async function quizCards() {
  if (!tmdbConfigured()) return [];
  const seen = new Map();
  for (const [, [, path, params]] of Object.entries(MOVIE_SECTIONS)) {
    try {
      const r = await tmdb(path, params, 6 * 3600);
      const forced = path.startsWith('/tv') ? 'tv' : path.startsWith('/movie') ? 'movie' : undefined;
      for (const x of r.results ?? []) {
        const c = tmdbCard(x, forced);
        if (c && c.year && c.cover) seen.set(c.id, c);
      }
    } catch { /* the section is skipped */ }
  }
  return [...seen.values()];
}

// ---------------------------------------------------------------- books

const gbKey = () => (env.GOOGLE_BOOKS_KEY ? `&key=${encodeURIComponent(env.GOOGLE_BOOKS_KEY)}` : '');

function gbCard(v) {
  const i = v.volumeInfo ?? {};
  const cover = i.imageLinks?.thumbnail ?? i.imageLinks?.smallThumbnail ?? null;
  return {
    id: `gb:${v.id}`,
    type: 'book',
    title: [i.title, i.subtitle].filter(Boolean).join('. ') || '',
    original: null,
    year: year(i.publishedDate),
    date: i.publishedDate ?? null,
    cover: cover ? img(cover.replace('&edge=curl', '')) : null,
    authors: i.authors ?? [],
    score: i.ratingsCount >= 3 ? i.averageRating * 2 : null,
  };
}

function olCard(d) {
  const key = String(d.key ?? '').replace('/works/', '');
  return {
    id: `ol:${key}`,
    type: 'book',
    title: d.title ?? '',
    original: null,
    year: d.first_publish_year ?? null,
    date: d.first_publish_year ? String(d.first_publish_year) : null,
    cover: d.cover_i ? img(`https://covers.openlibrary.org/b/id/${d.cover_i}-M.jpg`) : null,
    authors: d.author_name ?? [],
    score: null,
  };
}

async function booksSearch(q) {
  try {
    const r = await cached(`gb:s:${q}`, 86400, () => getJson(`${GBOOKS}/volumes?q=${encodeURIComponent(q)}&maxResults=30&printType=books${gbKey()}`));
    const items = (r.items ?? []).map(gbCard).filter((x) => x.title);
    if (items.length) return items;
  } catch (e) { app.log.warn({ err: e?.message }, 'google books search failed'); }
  const r = await cached(`ol:s:${q}`, 86400, () => getJson(`${OL}/search.json?q=${encodeURIComponent(q)}&limit=30&fields=key,title,author_name,first_publish_year,cover_i,number_of_pages_median,subject`));
  const docs = r.docs ?? [];
  // remember what search knew: the work page has no authors or pages
  for (const d of docs.slice(0, 30)) {
    const key = String(d.key ?? '').replace('/works/', '');
    if (key) await pool.query(
      `INSERT INTO media_http_cache (key, data) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET data = EXCLUDED.data, fetched_at = now()`,
      [`ol:doc:${key}`, JSON.stringify(d)]);
  }
  return docs.map(olCard).filter((x) => x.title);
}

async function booksDetails(id) {
  const [p, raw] = id.split(':');
  if (p === 'gb') {
    const v = await cached(`gb:v:${raw}`, 14 * 86400, () => getJson(`${GBOOKS}/volumes/${encodeURIComponent(raw)}?${gbKey().slice(1)}`));
    const i = v.volumeInfo ?? {};
    const big = i.imageLinks?.medium ?? i.imageLinks?.small ?? i.imageLinks?.thumbnail ?? null;
    const isbn = (i.industryIdentifiers ?? []).find((x) => x.type === 'ISBN_13')?.identifier ?? (i.industryIdentifiers ?? [])[0]?.identifier ?? null;
    const cats = [...new Set((i.categories ?? []).flatMap((c) => c.split('/').map((s) => s.trim())).filter(Boolean))].slice(0, 6);
    return {
      ...gbCard(v),
      cover: big ? img(big.replace('&edge=curl', '')) : gbCard(v).cover,
      description: clean(i.description),
      genres: cats,
      people: i.authors ?? [],
      publisher: i.publisher ?? null,
      pages: i.pageCount || null,
      size: i.pageCount || null,
      language: i.language ?? null,
      isbn,
      similar: [],
    };
  }
  const w = await cached(`ol:w:${raw}`, 14 * 86400, () => getJson(`${OL}/works/${encodeURIComponent(raw)}.json`));
  const doc = (await pool.query('SELECT data FROM media_http_cache WHERE key = $1', [`ol:doc:${raw}`])).rows[0]?.data ?? {};
  const desc = typeof w.description === 'string' ? w.description : w.description?.value;
  return {
    id, type: 'book', title: w.title ?? doc.title ?? '', original: null,
    year: doc.first_publish_year ?? null, date: doc.first_publish_year ? String(doc.first_publish_year) : null,
    cover: w.covers?.[0] ? img(`https://covers.openlibrary.org/b/id/${w.covers[0]}-L.jpg`) : (doc.cover_i ? img(`https://covers.openlibrary.org/b/id/${doc.cover_i}-L.jpg`) : null),
    authors: doc.author_name ?? [], people: doc.author_name ?? [],
    description: clean(desc), genres: (w.subjects ?? doc.subject ?? []).slice(0, 6),
    pages: doc.number_of_pages_median ?? null, size: doc.number_of_pages_median ?? null,
    publisher: null, language: null, isbn: null, score: null, similar: [],
  };
}

const BOOK_SECTIONS = {
  new: ['Новинки', 'subject:fiction', 'newest'],
  fantasy: ['Фэнтези', 'subject:fantasy', 'relevance'],
  scifi: ['Фантастика', 'subject:"science fiction"', 'relevance'],
  detective: ['Детективы', 'subject:detective', 'relevance'],
  classics: ['Классика', 'subject:classics', 'relevance'],
  nonfiction: ['Нон-фикшн', 'subject:history', 'relevance'],
};

const OL_SUBJECTS = { new: 'fiction', fantasy: 'fantasy', scifi: 'science_fiction', detective: 'mystery_and_detective_stories', classics: 'classic_literature', nonfiction: 'history' };

/** A shelf of the home screen: Google Books first; when it fails or is empty, the same subject from Open Library. */
async function booksSection(key) {
  const [, q, order] = BOOK_SECTIONS[key];
  try {
    const r = await cached(`gb:d:${key}`, 12 * 3600, () => getJson(`${GBOOKS}/volumes?q=${encodeURIComponent(q)}&langRestrict=ru&orderBy=${order}&maxResults=20&printType=books${gbKey()}`));
    const items = (r.items ?? []).map(gbCard).filter((x) => x.title && x.cover);
    if (items.length >= 4) return items;
  } catch (e) { app.log.warn({ err: e?.message, key }, 'google books section failed, trying Open Library'); }
  const r = await cached(`ol:d:${key}`, 24 * 3600, () => getJson(`${OL}/subjects/${OL_SUBJECTS[key]}.json?limit=24`));
  const out = [];
  for (const w of r.works ?? []) {
    const d = { key: w.key, title: w.title, author_name: (w.authors ?? []).map((a) => a.name), first_publish_year: w.first_publish_year, cover_i: w.cover_id };
    const k = String(w.key ?? '').replace('/works/', '');
    if (k) await pool.query(
      `INSERT INTO media_http_cache (key, data) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET data = EXCLUDED.data, fetched_at = now()`, [`ol:doc:${k}`, JSON.stringify(d)]);
    out.push(olCard(d));
  }
  return out.filter((x) => x.title && x.cover);
}

// ---------------------------------------------------------------- custom items

async function customItem(id) {
  const r = await pool.query('SELECT data FROM media_custom WHERE id = $1', [id.slice(2)]);
  if (!r.rowCount) throw httpError(404, 'not_found');
  return r.rows[0].data;
}

async function details(kind, id) {
  if (id.startsWith('c:')) return customItem(id);
  if (kind === 'movies') return tmdbDetails(id);
  const b = await booksDetails(id);
  // book blurbs come mostly in English: show them in Russian (cached for a year; the original stays if translation fails)
  if (b.description && !/[А-Яа-яЁё]/.test(b.description)) {
    try {
      const ru = await cached(`tr:${id}`, 365 * 86400, () => translateText(b.description, 'ru'));
      if (ru) return { ...b, description: ru, translated: true };
    } catch { /* keep the original text */ }
  }
  return b;
}

// ---------------------------------------------------------------- library rows

const day = (d) => {
  if (!d) return null;
  if (typeof d === 'string') return d.slice(0, 10);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
};

const entryRow = (x) => (x ? {
  itemId: x.item_id, status: x.status, rating: x.rating, notes: x.notes, favorite: x.favorite,
  progress: x.progress, total: x.total, startedAt: day(x.started_at), finishedAt: day(x.finished_at),
  addedAt: x.created_at, updatedAt: x.updated_at,
  title: x.title, cover: x.cover, year: x.year, type: x.type, genres: x.genres ?? [], people: x.people ?? [], size: x.size,
  tags: x.tags ?? [],
} : null);

async function entryOf(userId, kind, id) {
  const r = await pool.query('SELECT * FROM media_library WHERE user_id = $1 AND kind = $2 AND item_id = $3', [userId, kind, id]);
  return entryRow(r.rows[0]);
}

async function community(kind, id, me) {
  const [agg, revs] = await Promise.all([
    pool.query(
      `SELECT count(*) FILTER (WHERE status IS NOT NULL)::int AS users, avg(rating)::float AS avg, count(rating)::int AS rated,
              count(*) FILTER (WHERE status = 'completed')::int AS done, count(*) FILTER (WHERE status = 'playing')::int AS now
         FROM media_library WHERE kind = $1 AND item_id = $2`, [kind, id]),
    pool.query(
      `SELECT r.id, r.user_id, r.rating, r.text, r.created_at, ${NAME_SQL} AS name, u.avatar_at,
              (SELECT count(*) FROM media_review_likes l WHERE l.review_id = r.id)::int AS likes,
              EXISTS (SELECT 1 FROM media_review_likes l WHERE l.review_id = r.id AND l.user_id = $3) AS liked
         FROM media_reviews r JOIN users u ON u.id = r.user_id
        WHERE r.kind = $1 AND r.item_id = $2 AND u.banned_at IS NULL
        ORDER BY (r.user_id = $3) DESC, likes DESC, r.created_at DESC LIMIT 50`, [kind, id, me]),
  ]);
  const a = agg.rows[0];
  return {
    users: a.users, done: a.done, now: a.now, rated: a.rated, avg: a.avg ? Math.round(a.avg * 10) / 10 : null,
    reviews: revs.rows.map(reviewRow),
  };
}

const reviewRow = (x) => ({
  id: x.id, userId: x.user_id, name: x.name, avatarVersion: avatarVersion(x.avatar_at),
  rating: x.rating, text: x.text, createdAt: x.created_at, likes: x.likes ?? 0, liked: x.liked ?? false,
});

// ---------------------------------------------------------------- routes

app.get('/v1/media/img', { config: { rateLimit: { max: 600, timeWindow: '1 minute' } } }, async (req, reply) => {
  let u;
  try { u = new URL(String(req.query?.u ?? '')); } catch { throw httpError(400, 'bad_url'); }
  if (u.protocol !== 'https:' || !IMG_HOSTS.has(u.host)) throw httpError(400, 'bad_url');
  const r = await fetch(u, { signal: AbortSignal.timeout(15000), headers: { 'user-agent': 'SvagaGames/1.0' } });
  // a redirect must not lead the server anywhere outside the allowed image hosts
  let final;
  try { final = new URL(r.url); } catch { throw httpError(502, 'image_error'); }
  if (final.protocol !== 'https:' || !IMG_HOSTS.has(final.host)) throw httpError(502, 'image_error');
  if (!r.ok) throw httpError(r.status === 404 ? 404 : 502, 'image_error');
  const type = r.headers.get('content-type') ?? 'image/jpeg';
  if (!/^image\/(jpeg|png|webp|gif|avif)\b/.test(type)) throw httpError(502, 'image_error');
  if (Number(r.headers.get('content-length') ?? 0) > 8 * 1024 * 1024) throw httpError(502, 'image_too_large');
  const buf = Buffer.from(await r.arrayBuffer());
  if (buf.length > 8 * 1024 * 1024) throw httpError(502, 'image_too_large');
  return reply.header('cache-control', 'public, max-age=2592000, immutable').type(type).send(buf);
});

app.get('/v1/:kind/status', { preHandler: authenticate }, async (req) => {
  const kind = kindOf(req);
  return { kind, catalog: kind === 'movies' ? tmdbConfigured() : true };
});

app.get('/v1/:kind/search', { preHandler: authenticate, ...mediaLimit }, async (req) => {
  const kind = kindOf(req);
  const q = String(req.query?.q ?? '').trim().slice(0, 100);
  if (q.length < 2) return { items: [] };
  const custom = await pool.query(
    `SELECT data FROM media_custom WHERE kind = $1 AND lower(data->>'title') LIKE '%' || lower($2) || '%' ORDER BY created_at DESC LIMIT 10`,
    [kind, q.replace(/[\\%_]/g, (c) => `\\${c}`)]);
  let items;
  if (kind === 'movies') {
    const r = await tmdb('/search/multi', { query: q, include_adult: 'false' }, 86400);
    items = (r.results ?? []).map((x) => tmdbCard(x)).filter(Boolean);
  } else {
    items = await booksSearch(q);
  }
  return { items: [...custom.rows.map((x) => x.data), ...items] };
});

app.get('/v1/:kind/discover', { preHandler: authenticate, ...mediaLimit }, async (req) => {
  const kind = kindOf(req);
  if (kind === 'movies') {
    if (!tmdbConfigured()) return { sections: [], configured: false };
    const out = await Promise.all(Object.entries(MOVIE_SECTIONS).map(async ([key, [title, path, params]]) => {
      try {
        const r = await tmdb(path, params, 6 * 3600);
        const forced = path.startsWith('/tv') ? 'tv' : path.startsWith('/movie') ? 'movie' : undefined;
        return { key, title, items: (r.results ?? []).map((x) => tmdbCard(x, forced)).filter((x) => x && x.cover).slice(0, 20) };
      } catch (e) { req.log.warn({ err: e?.message, key }, 'tmdb section failed'); return { key, title, items: [] }; }
    }));
    return { sections: out.filter((s) => s.items.length), configured: true };
  }
  const out = await Promise.all(Object.entries(BOOK_SECTIONS).map(async ([key, [title]]) => {
    try { return { key, title, items: await booksSection(key) }; } catch (e) { req.log.warn({ err: e?.message, key }, 'books section failed'); return { key, title, items: [] }; }
  }));
  return { sections: out.filter((s) => s.items.length), configured: true };
});

app.get('/v1/:kind/items/:item', { preHandler: authenticate, ...mediaLimit }, async (req) => {
  const kind = kindOf(req);
  const id = itemOf(req, kind);
  const [item, mine, comm] = await Promise.all([details(kind, id), entryOf(req.userId, kind, id), community(kind, id, req.userId)]);
  const friends = await pool.query(
    `SELECT u.id, ${NAME_SQL} AS name, u.avatar_at, l.status, l.rating
       FROM media_library l JOIN users u ON u.id = l.user_id
      WHERE l.kind = $1 AND l.item_id = $2 AND u.banned_at IS NULL AND l.status IS NOT NULL
        AND EXISTS (SELECT 1 FROM friendships f WHERE f.status = 'accepted'
                    AND ((f.requester = $3 AND f.addressee = u.id) OR (f.requester = u.id AND f.addressee = $3)))
      LIMIT 20`, [kind, id, req.userId]);
  const shelves = await pool.query(
    `SELECT s.id FROM media_shelves s JOIN media_shelf_items i ON i.shelf_id = s.id WHERE s.user_id = $1 AND s.kind = $2 AND i.item_id = $3`,
    [req.userId, kind, id]);
  return {
    item, mine, community: comm,
    friends: friends.rows.map((x) => ({ id: x.id, name: x.name, avatarVersion: avatarVersion(x.avatar_at), status: x.status, rating: x.rating })),
    shelves: shelves.rows.map((x) => x.id),
  };
});

// Add a film, series or book by hand.
app.post('/v1/:kind/custom', { preHandler: authenticate, config: { rateLimit: { max: 20, timeWindow: '1 minute' } } }, async (req) => {
  const kind = kindOf(req);
  const b = req.body ?? {};
  const title = String(b.title ?? '').trim().slice(0, 200);
  if (title.length < 1) throw httpError(400, 'invalid_title');
  const yr = Number.isInteger(b.year) && b.year > 1400 && b.year < 2100 ? b.year : null;
  const size = Number.isInteger(b.size) && b.size > 0 && b.size < 100000 ? b.size : null;
  const people = Array.isArray(b.people) ? b.people.filter((x) => typeof x === 'string').map((x) => x.trim().slice(0, 80)).filter(Boolean).slice(0, 5) : [];
  const type = kind === 'books' ? 'book' : (b.type === 'series' ? 'series' : 'movie');
  const raw = crypto.randomUUID().replace(/-/g, '');
  const data = {
    id: `c:${raw}`, type, title, original: null, year: yr, date: yr ? String(yr) : null, cover: null, score: null,
    authors: kind === 'books' ? people : [], people, description: b.description ? String(b.description).slice(0, 4000) : null,
    genres: [], size, pages: kind === 'books' ? size : null, runtime: type === 'movie' ? size : null,
    episodes: type === 'series' ? size : null, similar: [], custom: true,
  };
  await pool.query('INSERT INTO media_custom (id, kind, user_id, data) VALUES ($1, $2, $3, $4)', [raw, kind, req.userId, data]);
  return { item: data };
});

// ---------- library ----------

const LIB_SORT = { updated: 'updated_at DESC', added: 'created_at DESC', title: 'lower(title)', rating: 'rating DESC NULLS LAST, updated_at DESC', year: 'year DESC NULLS LAST' };

async function libraryOf(userId, kind, status) {
  const ok = status && STATUSES.includes(status);
  const r = await pool.query(
    `SELECT * FROM media_library WHERE user_id = $1 AND kind = $2 ${ok ? 'AND status = $3' : ''}
      ORDER BY ${LIB_SORT.updated} LIMIT 5000`, ok ? [userId, kind, status] : [userId, kind]);
  return r.rows.map(entryRow);
}

app.get('/v1/:kind/library', { preHandler: authenticate }, async (req) => {
  const kind = kindOf(req);
  return { items: await libraryOf(req.userId, kind, req.query?.status) };
});

app.get('/v1/:kind/users/:id', { preHandler: authenticate }, async (req) => {
  const kind = kindOf(req);
  if (!UUID_RE.test(req.params.id)) throw httpError(404, 'not_found');
  const u = (await pool.query(`SELECT u.id, ${NAME_SQL} AS name, u.avatar_at, u.library_public, u.created_at FROM users u WHERE u.id = $1 AND u.banned_at IS NULL`, [req.params.id])).rows[0];
  if (!u) throw httpError(404, 'not_found');
  const hidden = !u.library_public && u.id !== req.userId;
  const reviews = await pool.query(
    `SELECT r.*, ${NAME_SQL} AS name, u.avatar_at, l.title, l.cover FROM media_reviews r JOIN users u ON u.id = r.user_id
       LEFT JOIN media_library l ON l.user_id = r.user_id AND l.kind = r.kind AND l.item_id = r.item_id
      WHERE r.user_id = $1 AND r.kind = $2 ORDER BY r.created_at DESC LIMIT 30`, [u.id, kind]);
  return {
    user: { id: u.id, name: u.name, avatarVersion: avatarVersion(u.avatar_at), since: u.created_at },
    hidden,
    items: hidden ? [] : (await libraryOf(u.id, kind)).map(({ tags, ...x }) => x),
    reviews: reviews.rows.map((x) => ({ ...reviewRow(x), itemId: x.item_id, title: x.title, cover: x.cover })),
  };
});

const STATUS_OK = new Set([...STATUSES, null]);
const dateOrNull = (v) => (v === null || v === undefined ? null : (/^\d{4}-\d{2}-\d{2}$/.test(String(v)) ? String(v) : undefined));

app.put('/v1/:kind/library/:item', { preHandler: authenticate, config: { rateLimit: { max: 90, timeWindow: '1 minute' } } }, async (req) => {
  const kind = kindOf(req);
  const id = itemOf(req, kind);
  const b = req.body ?? {};
  const cur = await entryOf(req.userId, kind, id);
  const next = {
    status: 'status' in b ? b.status : cur?.status ?? null,
    rating: 'rating' in b ? b.rating : cur?.rating ?? null,
    notes: 'notes' in b ? (b.notes ? String(b.notes).slice(0, 4000) : null) : cur?.notes ?? null,
    favorite: 'favorite' in b ? Boolean(b.favorite) : cur?.favorite ?? false,
    progress: 'progress' in b ? b.progress : cur?.progress ?? 0,
    startedAt: 'startedAt' in b ? dateOrNull(b.startedAt) : cur?.startedAt ?? null,
    finishedAt: 'finishedAt' in b ? dateOrNull(b.finishedAt) : cur?.finishedAt ?? null,
  };
  if (!STATUS_OK.has(next.status)) throw httpError(400, 'invalid_status');
  if (next.rating !== null && !(Number.isInteger(next.rating) && next.rating >= 1 && next.rating <= 10)) throw httpError(400, 'invalid_rating');
  if (!(Number.isInteger(next.progress) && next.progress >= 0 && next.progress < 1000000)) throw httpError(400, 'invalid_progress');
  if (next.startedAt === undefined || next.finishedAt === undefined) throw httpError(400, 'invalid_date');
  const today = new Date().toISOString().slice(0, 10);
  if (next.status === 'playing' && !next.startedAt) next.startedAt = today;
  if (next.status === 'completed' && !next.finishedAt) next.finishedAt = today;
  if (next.status !== 'completed' && cur?.status === 'completed' && !('finishedAt' in b)) next.finishedAt = null;
  if (!next.status && !next.rating && !next.favorite && !next.notes) {
    await pool.query('DELETE FROM media_library WHERE user_id = $1 AND kind = $2 AND item_id = $3', [req.userId, kind, id]);
    return { entry: null };
  }
  const it = await details(kind, id);
  const total = it.size ?? null;
  if (next.status === 'completed' && total && next.progress < total) next.progress = total;
  const r = await pool.query(
    `INSERT INTO media_library (user_id, kind, item_id, status, rating, notes, favorite, progress, total, started_at, finished_at,
                                title, cover, year, type, genres, people, size)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)
     ON CONFLICT (user_id, kind, item_id) DO UPDATE SET status = EXCLUDED.status, rating = EXCLUDED.rating, notes = EXCLUDED.notes,
       favorite = EXCLUDED.favorite, progress = EXCLUDED.progress, total = EXCLUDED.total, started_at = EXCLUDED.started_at,
       finished_at = EXCLUDED.finished_at, title = EXCLUDED.title, cover = EXCLUDED.cover, year = EXCLUDED.year, type = EXCLUDED.type,
       genres = EXCLUDED.genres, people = EXCLUDED.people, size = EXCLUDED.size, updated_at = now()
     RETURNING *`,
    [req.userId, kind, id, next.status, next.rating, next.notes, next.favorite, next.progress, total, next.startedAt, next.finishedAt,
      it.title, it.cover, it.year, it.type, JSON.stringify(it.genres ?? []), JSON.stringify((it.people ?? it.authors ?? []).slice(0, 5)), it.size ?? null]);
  // "Watched" for a whole series ticks every episode, so later ticks start from there
  if (id.startsWith('tv:') && next.status === 'completed' && cur?.status !== 'completed') {
    try {
      const marks = [];
      for (const sz of (await seasonsOf(id)).filter((x) => x.season > 0)) for (const e of await seasonOf(id, sz.season)) marks.push([e.season, e.episode]);
      if (marks.length) await pool.query(
        `INSERT INTO media_episodes (user_id, item_id, season, episode) SELECT $1, $2, s, e FROM unnest($3::int[], $4::int[]) AS t(s, e) ON CONFLICT DO NOTHING`,
        [req.userId, id, marks.map((m) => m[0]), marks.map((m) => m[1])]);
    } catch (e) { req.log.warn({ err: e?.message }, 'marking all episodes failed'); }
  }
  return { entry: entryRow(r.rows[0]) };
});

app.delete('/v1/:kind/library/:item', { preHandler: authenticate }, async (req) => {
  const kind = kindOf(req);
  const id = itemOf(req, kind);
  await pool.query('DELETE FROM media_library WHERE user_id = $1 AND kind = $2 AND item_id = $3', [req.userId, kind, id]);
  await pool.query('DELETE FROM media_episodes WHERE user_id = $1 AND item_id = $2', [req.userId, id]);
  return { ok: true };
});

// ---------- reviews ----------

app.put('/v1/:kind/items/:item/review', { preHandler: authenticate, config: { rateLimit: { max: 20, timeWindow: '1 minute' } } }, async (req) => {
  const kind = kindOf(req);
  const id = itemOf(req, kind);
  const text = String(req.body?.text ?? '').trim();
  if (text.length < 3 || text.length > 5000) throw httpError(400, 'invalid_text');
  const mine = await entryOf(req.userId, kind, id);
  const r = await pool.query(
    `INSERT INTO media_reviews (user_id, kind, item_id, rating, text) VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (user_id, kind, item_id) DO UPDATE SET text = EXCLUDED.text, rating = EXCLUDED.rating, updated_at = now()
     RETURNING id`, [req.userId, kind, id, mine?.rating ?? null, text]);
  return { id: r.rows[0].id };
});

app.delete('/v1/:kind/items/:item/review', { preHandler: authenticate }, async (req) => {
  const kind = kindOf(req);
  const id = itemOf(req, kind);
  await pool.query('DELETE FROM media_reviews WHERE user_id = $1 AND kind = $2 AND item_id = $3', [req.userId, kind, id]);
  return { ok: true };
});

app.post('/v1/media-reviews/:id/like', { preHandler: authenticate, config: { rateLimit: { max: 60, timeWindow: '1 minute' } } }, async (req) => {
  if (!UUID_RE.test(req.params.id)) throw httpError(404, 'not_found');
  await pool.query('INSERT INTO media_review_likes (review_id, user_id) SELECT id, $2 FROM media_reviews WHERE id = $1 ON CONFLICT DO NOTHING', [req.params.id, req.userId]);
  return { ok: true };
});
app.delete('/v1/media-reviews/:id/like', { preHandler: authenticate }, async (req) => {
  if (!UUID_RE.test(req.params.id)) throw httpError(404, 'not_found');
  await pool.query('DELETE FROM media_review_likes WHERE review_id = $1 AND user_id = $2', [req.params.id, req.userId]);
  return { ok: true };
});
// the creator can remove any review
app.delete('/v1/media-reviews/:id', { preHandler: authenticate }, async (req) => {
  if (!UUID_RE.test(req.params.id)) throw httpError(404, 'not_found');
  const me = (await pool.query('SELECT role FROM users WHERE id = $1', [req.userId])).rows[0];
  const r = await pool.query('DELETE FROM media_reviews WHERE id = $1 AND (user_id = $2 OR $3) RETURNING id', [req.params.id, req.userId, me?.role === 'creator']);
  if (!r.rowCount) throw httpError(404, 'not_found');
  return { ok: true };
});

// ---------- shelves (collections) ----------

app.get('/v1/:kind/shelves', { preHandler: authenticate }, async (req) => {
  const kind = kindOf(req);
  const r = await pool.query(
    `SELECT s.*, (SELECT count(*) FROM media_shelf_items i WHERE i.shelf_id = s.id)::int AS n,
            (SELECT array_agg(item_id ORDER BY added_at DESC) FROM media_shelf_items i WHERE i.shelf_id = s.id) AS items
       FROM media_shelves s WHERE s.user_id = $1 AND s.kind = $2 ORDER BY s.created_at`, [req.userId, kind]);
  return { shelves: r.rows.map((x) => ({ id: x.id, name: x.name, emoji: x.emoji, count: x.n, items: x.items ?? [] })) };
});

app.post('/v1/:kind/shelves', { preHandler: authenticate, config: { rateLimit: { max: 20, timeWindow: '1 minute' } } }, async (req) => {
  const kind = kindOf(req);
  const name = String(req.body?.name ?? '').trim().slice(0, 60);
  const emoji = String(req.body?.emoji ?? '📚').slice(0, 8);
  if (!name) throw httpError(400, 'invalid_name');
  const n = await pool.query('SELECT count(*)::int AS n FROM media_shelves WHERE user_id = $1 AND kind = $2', [req.userId, kind]);
  if (n.rows[0].n >= 50) throw httpError(409, 'too_many');
  const r = await pool.query('INSERT INTO media_shelves (user_id, kind, name, emoji) VALUES ($1, $2, $3, $4) RETURNING id', [req.userId, kind, name, emoji]);
  return { id: r.rows[0].id };
});

app.delete('/v1/:kind/shelves/:sid', { preHandler: authenticate }, async (req) => {
  kindOf(req);
  if (!UUID_RE.test(req.params.sid)) throw httpError(404, 'not_found');
  await pool.query('DELETE FROM media_shelves WHERE id = $1 AND user_id = $2', [req.params.sid, req.userId]);
  return { ok: true };
});

async function ownShelf(req) {
  if (!UUID_RE.test(req.params.sid)) throw httpError(404, 'not_found');
  const r = await pool.query('SELECT 1 FROM media_shelves WHERE id = $1 AND user_id = $2', [req.params.sid, req.userId]);
  if (!r.rowCount) throw httpError(404, 'not_found');
}

app.put('/v1/:kind/shelves/:sid/items/:item', { preHandler: authenticate }, async (req) => {
  const kind = kindOf(req);
  const id = itemOf(req, kind);
  await ownShelf(req);
  await pool.query('INSERT INTO media_shelf_items (shelf_id, item_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [req.params.sid, id]);
  return { ok: true };
});

app.delete('/v1/:kind/shelves/:sid/items/:item', { preHandler: authenticate }, async (req) => {
  const kind = kindOf(req);
  const id = itemOf(req, kind);
  await ownShelf(req);
  await pool.query('DELETE FROM media_shelf_items WHERE shelf_id = $1 AND item_id = $2', [req.params.sid, id]);
  return { ok: true };
});

// ---------- yearly goal ----------

app.get('/v1/:kind/goal', { preHandler: authenticate }, async (req) => {
  const kind = kindOf(req);
  const y = intParam(req.query?.year, new Date().getUTCFullYear(), 2100);
  const g = await pool.query('SELECT target FROM media_goals WHERE user_id = $1 AND kind = $2 AND year = $3', [req.userId, kind, y]);
  const d = await pool.query(
    `SELECT count(*)::int AS n FROM media_library WHERE user_id = $1 AND kind = $2 AND status = 'completed' AND extract(year FROM finished_at) = $3`,
    [req.userId, kind, y]);
  return { year: y, target: g.rows[0]?.target ?? null, done: d.rows[0].n };
});

app.put('/v1/:kind/goal', { preHandler: authenticate }, async (req) => {
  const kind = kindOf(req);
  const y = intParam(req.body?.year, new Date().getUTCFullYear(), 2100);
  const t = req.body?.target;
  if (t === null) {
    await pool.query('DELETE FROM media_goals WHERE user_id = $1 AND kind = $2 AND year = $3', [req.userId, kind, y]);
    return { ok: true };
  }
  if (!Number.isInteger(t) || t < 1 || t > 10000) throw httpError(400, 'invalid_target');
  await pool.query(
    `INSERT INTO media_goals (user_id, kind, year, target) VALUES ($1, $2, $3, $4)
     ON CONFLICT (user_id, kind, year) DO UPDATE SET target = EXCLUDED.target`, [req.userId, kind, y, t]);
  return { ok: true };
});

// ---------- friends' feed ----------

app.get('/v1/:kind/feed', { preHandler: authenticate }, async (req) => {
  const kind = kindOf(req);
  const offset = intParam(req.query?.offset, 0, 2000);
  const r = await pool.query(
    `SELECT u.id AS user_id, ${NAME_SQL} AS name, u.avatar_at, l.item_id, l.title, l.cover, l.status, l.rating, l.favorite, l.updated_at
       FROM media_library l JOIN users u ON u.id = l.user_id
      WHERE l.kind = $2 AND u.banned_at IS NULL AND u.library_public
        AND EXISTS (SELECT 1 FROM friendships f WHERE f.status = 'accepted'
                    AND ((f.requester = $1 AND f.addressee = u.id) OR (f.requester = u.id AND f.addressee = $1)))
      ORDER BY l.updated_at DESC LIMIT 40 OFFSET $3`, [req.userId, kind, offset]);
  return {
    items: r.rows.map((x) => ({
      userId: x.user_id, name: x.name, avatarVersion: avatarVersion(x.avatar_at), itemId: x.item_id, title: x.title, cover: x.cover,
      status: x.status, rating: x.rating, favorite: x.favorite, at: x.updated_at,
    })),
  };
});

// Everyone's latest reviews (the community tab).
app.get('/v1/:kind/reviews', { preHandler: authenticate }, async (req) => {
  const kind = kindOf(req);
  const offset = intParam(req.query?.offset, 0, 2000);
  const r = await pool.query(
    `SELECT r.*, ${NAME_SQL} AS name, u.avatar_at, l.title, l.cover,
            (SELECT count(*) FROM media_review_likes k WHERE k.review_id = r.id)::int AS likes,
            EXISTS (SELECT 1 FROM media_review_likes k WHERE k.review_id = r.id AND k.user_id = $1) AS liked
       FROM media_reviews r JOIN users u ON u.id = r.user_id
       LEFT JOIN media_library l ON l.user_id = r.user_id AND l.kind = r.kind AND l.item_id = r.item_id
      WHERE r.kind = $2 AND u.banned_at IS NULL ORDER BY r.created_at DESC LIMIT 30 OFFSET $3`, [req.userId, kind, offset]);
  return { items: r.rows.map((x) => ({ ...reviewRow(x), itemId: x.item_id, title: x.title, cover: x.cover })) };
});

// Who has the most finished this year (friends and me).
app.get('/v1/:kind/leaders', { preHandler: authenticate }, async (req) => {
  const kind = kindOf(req);
  const y = new Date().getUTCFullYear();
  const r = await pool.query(
    `SELECT u.id, ${NAME_SQL} AS name, u.avatar_at, count(*)::int AS n, coalesce(sum(l.size), 0)::int AS size
       FROM media_library l JOIN users u ON u.id = l.user_id
      WHERE l.kind = $2 AND l.status = 'completed' AND extract(year FROM l.finished_at) = $3 AND u.banned_at IS NULL
        AND (u.id = $1 OR EXISTS (SELECT 1 FROM friendships f WHERE f.status = 'accepted'
                    AND ((f.requester = $1 AND f.addressee = u.id) OR (f.requester = u.id AND f.addressee = $1))))
      GROUP BY u.id ORDER BY n DESC, size DESC LIMIT 50`, [req.userId, kind, y]);
  return { year: y, items: r.rows.map((x) => ({ id: x.id, name: x.name, avatarVersion: avatarVersion(x.avatar_at), count: x.n, size: x.size })) };
});

// ---------- episodes of a series ----------
// Each watched episode is kept; the entry's progress is the number of watched episodes (specials not counted).

const tvId = (req) => {
  const id = itemOf(req, 'movies');
  if (!id.startsWith('tv:')) throw httpError(400, 'not_a_series');
  return id;
};
const tvRaw = (id) => id.slice(3);

async function seasonsOf(id) {
  const d = await tmdb(`/tv/${tvRaw(id)}`, {}, 24 * 3600);
  return (d.seasons ?? []).map((x) => ({ season: x.season_number, name: x.name, episodes: x.episode_count ?? 0, airDate: x.air_date ?? null, poster: poster(x.poster_path, 'w185') }));
}

async function seasonOf(id, n) {
  const d = await tmdb(`/tv/${tvRaw(id)}/season/${n}`, {}, 12 * 3600);
  let en = null;
  // many episodes have no Russian synopsis: fall back to the English one and say so
  if ((d.episodes ?? []).some((e) => !e.overview)) en = await tmdb(`/tv/${tvRaw(id)}/season/${n}`, { language: 'en-US' }, 12 * 3600).catch(() => null);
  const enBy = new Map((en?.episodes ?? []).map((e) => [e.episode_number, e]));
  return (d.episodes ?? []).map((e) => {
    const alt = !e.overview ? enBy.get(e.episode_number) : null;
    return {
      season: e.season_number, episode: e.episode_number, name: e.name || alt?.name || null, airDate: e.air_date || null,
      runtime: e.runtime || null, still: e.still_path ? img(`https://image.tmdb.org/t/p/w300${e.still_path}`) : null,
      overview: e.overview || alt?.overview || null, overviewLang: e.overview ? 'ru' : alt?.overview ? 'en' : null,
      rating: e.vote_count >= 3 ? Math.round(e.vote_average * 10) / 10 : null,
    };
  });
}

async function watchedOf(userId, id) {
  const r = await pool.query('SELECT season, episode FROM media_episodes WHERE user_id = $1 AND item_id = $2', [userId, id]);
  return new Set(r.rows.map((x) => `${x.season}:${x.episode}`));
}

/** Writes progress (watched episodes) into the library entry: watching while something is left, watched when all aired ones are seen. */
async function syncSeriesEntry(userId, id) {
  const it = await tmdbDetails(id);
  const n = (await pool.query('SELECT count(*)::int AS n FROM media_episodes WHERE user_id = $1 AND item_id = $2 AND season > 0', [userId, id])).rows[0].n;
  const cur = await entryOf(userId, 'movies', id);
  const total = it.episodes ?? null;
  let status = cur?.status ?? null;
  if (n > 0 && (!status || status === 'backlog' || status === 'wont_play')) status = 'playing';
  if (total && n >= total && status === 'playing' && !it.nextEpisode) status = 'completed';
  if (total && n < total && status === 'completed') status = 'playing';
  if (n === 0 && !cur) return null;
  const today = new Date().toISOString().slice(0, 10);
  const r = await pool.query(
    `INSERT INTO media_library (user_id, kind, item_id, status, progress, total, started_at, finished_at, title, cover, year, type, genres, people, size)
     VALUES ($1, 'movies', $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
     ON CONFLICT (user_id, kind, item_id) DO UPDATE SET status = EXCLUDED.status, progress = EXCLUDED.progress, total = EXCLUDED.total,
       started_at = coalesce(media_library.started_at, EXCLUDED.started_at),
       finished_at = CASE WHEN EXCLUDED.status = 'completed' THEN coalesce(media_library.finished_at, EXCLUDED.finished_at) ELSE NULL END,
       title = EXCLUDED.title, cover = EXCLUDED.cover, size = EXCLUDED.size, updated_at = now()
     RETURNING *`,
    [userId, id, status, n, total, n > 0 ? today : null, status === 'completed' ? today : null, it.title, it.cover, it.year, it.type,
      JSON.stringify(it.genres ?? []), JSON.stringify((it.people ?? []).slice(0, 5)), it.size ?? null]);
  return entryRow(r.rows[0]);
}

/** The first aired episode not yet watched (seasons in order, specials last). */
async function nextUnwatched(userId, id) {
  const watched = await watchedOf(userId, id);
  const today = new Date().toISOString().slice(0, 10);
  const seasons = (await seasonsOf(id)).filter((x) => x.season > 0 && x.episodes > 0);
  for (const s of seasons) {
    if ([...Array(s.episodes).keys()].every((i) => watched.has(`${s.season}:${i + 1}`))) continue;
    for (const e of await seasonOf(id, s.season)) {
      if (!watched.has(`${e.season}:${e.episode}`) && (!e.airDate || e.airDate <= today)) return e;
    }
  }
  return null;
}

app.get('/v1/movies/items/:item/seasons', { preHandler: authenticate, ...mediaLimit }, async (req) => {
  const id = tvId(req);
  const [seasons, watched] = await Promise.all([seasonsOf(id), watchedOf(req.userId, id)]);
  const next = await nextUnwatched(req.userId, id).catch(() => null);
  return {
    seasons: seasons.map((x) => ({ ...x, watched: [...watched].filter((k) => k.startsWith(`${x.season}:`)).length })),
    next,
  };
});

app.get('/v1/movies/items/:item/season/:n', { preHandler: authenticate, ...mediaLimit }, async (req) => {
  const id = tvId(req);
  const n = intParam(req.params.n, 1, 500);
  const [eps, watched] = await Promise.all([seasonOf(id, n), watchedOf(req.userId, id)]);
  return { episodes: eps.map((e) => ({ ...e, watched: watched.has(`${e.season}:${e.episode}`) })) };
});

// Russian text for an episode that only has an English synopsis (translated on demand, cached for a year).
app.get('/v1/movies/items/:item/season/:n/episode/:e/ru', { preHandler: authenticate, config: { rateLimit: { max: 60, timeWindow: '1 minute' } } }, async (req) => {
  const id = tvId(req);
  const n = intParam(req.params.n, 0, 500);
  const e = intParam(req.params.e, 1, 5000);
  const ep = (await seasonOf(id, n)).find((x) => x.episode === e);
  if (!ep?.overview) return { overview: null };
  if (ep.overviewLang !== 'en') return { overview: ep.overview };
  const ru = await cached(`tr:${id}:${n}:${e}`, 365 * 86400, () => translateText(ep.overview, 'ru'));
  return { overview: ru };
});

// Body: { season, episodes: [1,2,3], watched } | { season, all: true, watched } | { upTo: { season, episode } } | { next: true }
app.put('/v1/movies/items/:item/episodes', { preHandler: authenticate, config: { rateLimit: { max: 120, timeWindow: '1 minute' } } }, async (req) => {
  const id = tvId(req);
  const b = req.body ?? {};
  const marks = []; // [season, episode]
  let on = b.watched !== false;
  if (b.next === true) {
    const e = await nextUnwatched(req.userId, id);
    if (!e) return { entry: await entryOf(req.userId, 'movies', id), marked: null, next: null };
    marks.push([e.season, e.episode]);
    on = true;
  } else if (b.upTo && Number.isInteger(b.upTo.season) && Number.isInteger(b.upTo.episode)) {
    on = true;
    for (const s of (await seasonsOf(id)).filter((x) => x.season > 0 && x.season <= b.upTo.season)) {
      for (const e of await seasonOf(id, s.season)) {
        if (s.season < b.upTo.season || e.episode <= b.upTo.episode) marks.push([e.season, e.episode]);
      }
    }
  } else if (Number.isInteger(b.season) && b.season >= 0 && b.season < 500) {
    const list = b.all === true ? (await seasonOf(id, b.season)).map((e) => e.episode)
      : (Array.isArray(b.episodes) ? b.episodes.filter((x) => Number.isInteger(x) && x > 0 && x < 10000).slice(0, 1000) : []);
    for (const e of list) marks.push([b.season, e]);
  } else throw httpError(400, 'invalid_episodes');
  if (marks.length) {
    if (on) {
      await pool.query(
        `INSERT INTO media_episodes (user_id, item_id, season, episode)
         SELECT $1, $2, s, e FROM unnest($3::int[], $4::int[]) AS t(s, e) ON CONFLICT DO NOTHING`,
        [req.userId, id, marks.map((m) => m[0]), marks.map((m) => m[1])]);
    } else {
      await pool.query(
        `DELETE FROM media_episodes WHERE user_id = $1 AND item_id = $2 AND (season, episode) IN (SELECT * FROM unnest($3::int[], $4::int[]))`,
        [req.userId, id, marks.map((m) => m[0]), marks.map((m) => m[1])]);
    }
  }
  const entry = await syncSeriesEntry(req.userId, id);
  const next = await nextUnwatched(req.userId, id).catch(() => null);
  return { entry, marked: marks.length === 1 ? { season: marks[0][0], episode: marks[0][1] } : null, count: marks.length, next };
});

// ---------- premieres (films and series) ----------

app.get('/v1/movies/calendar', { preHandler: authenticate, ...mediaLimit }, async (req) => {
  if (!tmdbConfigured()) return { mine: [], upcoming: [] };
  const today = new Date().toISOString().slice(0, 10);
  const lib = await pool.query(
    `SELECT item_id, title, cover, status FROM media_library
      WHERE user_id = $1 AND kind = 'movies' AND item_id NOT LIKE 'c:%'
        AND (status IN ('playing', 'backlog') OR (item_id LIKE 'tv:%' AND status = 'completed'))
      ORDER BY updated_at DESC LIMIT 80`, [req.userId]);
  const mine = [];
  for (const x of lib.rows) {
    try {
      const d = await tmdbDetails(x.item_id, 12 * 3600);
      if (d.type === 'series' && d.nextEpisode?.date && d.nextEpisode.date >= today) {
        mine.push({ id: d.id, title: d.title, cover: d.cover, date: d.nextEpisode.date, season: d.nextEpisode.season, episode: d.nextEpisode.episode, kind: 'episode' });
      } else if (d.type === 'movie' && d.date && d.date >= today) {
        mine.push({ id: d.id, title: d.title, cover: d.cover, date: d.date, kind: 'premiere' });
      }
    } catch { /* skip */ }
  }
  mine.sort((a, b) => a.date.localeCompare(b.date));
  let upcoming = [];
  try {
    const r = await tmdb('/movie/upcoming', { region: 'RU' }, 6 * 3600);
    upcoming = (r.results ?? []).map((x) => tmdbCard(x, 'movie')).filter((x) => x && x.date && x.date >= today)
      .sort((a, b) => a.date.localeCompare(b.date)).slice(0, 30);
  } catch { /* none */ }
  return { mine, upcoming };
});

setInterval(() => {
  pool.query("DELETE FROM media_http_cache WHERE fetched_at < now() - interval '60 days'").catch(() => {});
}, 24 * 3600 * 1000).unref();

// used by mediaextra.js (where to watch, trailers, alerts, import, tags, streak)
export { tmdb, tmdbDetails, tmdbCard, details, entryOf, entryRow, itemOf, kindOf, libraryOf, booksSearch, poster, cached, getJson, GBOOKS, gbKey, gbCard };
