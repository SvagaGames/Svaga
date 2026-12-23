import { parseQualityFields } from './catalog-quality.js';
import { cardEditorAction, parseCardEdit } from './catalog-card-editor.js';
import { snapshotCard, sameCard, changedCardFields, recordCardChange, validateUndo, resolveEditedPlatforms } from './catalog-card-history.js';
import { readCatalogSearchPage } from './catalog-search.js';
import { mergeCardBlock, mergeReferenceBlock, mergePreview, MOVABLE, LOCK_TABLES } from './catalog-merge-guard.js';
// Game catalog: IGDB proxy with DB cache, custom (user-added) games, platforms, translations.
import { readFileSync } from 'node:fs';
import {
  app, pool, env, httpError, sha256, authenticate, requireCreator, intParam, CUSTOM_ID_BASE, UUID_RE, NAME_SQL, touchActivity, authOptional, requireModerator } from './core.js';

const { TWITCH_CLIENT_ID, TWITCH_CLIENT_SECRET, TRANSLATE_PROVIDER, YANDEX_API_KEY, YANDEX_FOLDER_ID, LIBRE_URL, LIBRE_API_KEY } = env;

export const catalogConfigured = () => Boolean(TWITCH_CLIENT_ID && TWITCH_CLIENT_SECRET);
// MyMemory works without keys, so translation is always available; Yandex/Libre are used first when configured.
export function translationConfigured() {
  return true;
}

// ---------- IGDB access ----------
const GAME_FIELDS =
  'name,summary,first_release_date,total_rating,total_rating_count,cover.image_id,genres.name,platforms.name,' +
  'screenshots.image_id,involved_companies.developer,involved_companies.company.name,parent_game,version_parent';
const DETAIL_FIELDS = GAME_FIELDS
  + ',language_supports.language.name,language_supports.language.native_name,language_supports.language_support_type.name'
  + ',external_games.external_game_source,external_games.category,external_games.uid,external_games.url'
  + ',websites.url,websites.category,websites.type'
  + ',videos.video_id,videos.name';

// ---------- where the game is sold ----------
// IGDB external game sources and website types -> our store codes
const EXT_STORE = { 1: 'steam', 5: 'gog', 11: 'microsoft', 13: 'appstore', 15: 'googleplay', 20: 'amazon', 26: 'epic', 30: 'itch', 31: 'xbox', 36: 'playstation', 55: 'gamejolt' };
const WEB_STORE = { 10: 'appstore', 11: 'appstore', 12: 'googleplay', 13: 'steam', 15: 'itch', 16: 'epic', 17: 'gog' };
const STORE_ORDER = ['steam', 'epic', 'gog', 'playstation', 'xbox', 'microsoft', 'nintendo', 'itch', 'appstore', 'googleplay', 'amazon', 'gamejolt'];

function storeUrl(code, x) {
  if (x.url && /^https?:\/\//.test(x.url)) return x.url;
  const uid = x.uid ? encodeURIComponent(x.uid) : null;
  if (!uid) return null;
  switch (code) {
    case 'steam': return `https://store.steampowered.com/app/${uid}`;
    case 'googleplay': return `https://play.google.com/store/apps/details?id=${uid}`;
    case 'appstore': return /^\d+$/.test(x.uid) ? `https://apps.apple.com/app/id${uid}` : null;
    case 'amazon': return `https://www.amazon.com/dp/${uid}`;
    default: return null;
  }
}

/** Store links of a game: real links from IGDB first, then a search in the store of each platform it is on. */
function mapStores(g, platformIds) {
  const out = new Map();
  for (const x of g.external_games ?? []) {
    const code = EXT_STORE[x.external_game_source ?? x.category];
    const url = code && storeUrl(code, x);
    if (url && !out.has(code)) out.set(code, { store: code, url, search: false });
  }
  for (const w of g.websites ?? []) {
    const code = WEB_STORE[w.type ?? w.category];
    if (code && w.url && !out.has(code)) out.set(code, { store: code, url: w.url, search: false });
  }
  const q = encodeURIComponent(g.name ?? '');
  const on = (ids) => platformIds.some((p) => ids.includes(p));
  if (q) {
    if (on([48, 167]) && !out.has('playstation')) out.set('playstation', { store: 'playstation', url: `https://store.playstation.com/search/${q}`, search: true });
    if (on([49, 169]) && !out.has('xbox')) out.set('xbox', { store: 'xbox', url: `https://www.xbox.com/search/results/games?q=${q}`, search: true });
    if (on([130, 508]) && !out.has('nintendo')) out.set('nintendo', { store: 'nintendo', url: `https://www.nintendo.com/search/#q=${q}&cat=gme`, search: true });
    if (on([6]) && !out.has('steam')) out.set('steam', { store: 'steam', url: `https://store.steampowered.com/search/?term=${q}`, search: true });
  }
  return [...out.values()].sort((a, b) => STORE_ORDER.indexOf(a.store) - STORE_ORDER.indexOf(b.store));
}

const img = (id, size) => (id ? `https://images.igdb.com/igdb/image/upload/t_${size}/${id}.jpg` : null);

let twitchToken = { value: null, exp: 0 };
async function getTwitchToken() {
  if (!catalogConfigured()) throw httpError(503, 'catalog_not_configured');
  if (twitchToken.value && Date.now() < twitchToken.exp) return twitchToken.value;
  const url = 'https://id.twitch.tv/oauth2/token?' + new URLSearchParams({
    client_id: TWITCH_CLIENT_ID, client_secret: TWITCH_CLIENT_SECRET, grant_type: 'client_credentials',
  });
  const r = await fetch(url, { method: 'POST' });
  if (!r.ok) throw httpError(502, 'catalog_auth_failed');
  const j = await r.json();
  twitchToken = { value: j.access_token, exp: Date.now() + (j.expires_in - 300) * 1000 };
  return twitchToken.value;
}

export async function igdbRaw(endpoint, body) {
  const token = await getTwitchToken();
  const r = await fetch(`https://api.igdb.com/v4/${endpoint}`, {
    method: 'POST',
    headers: { 'Client-ID': TWITCH_CLIENT_ID, Authorization: `Bearer ${token}`, 'Content-Type': 'text/plain' },
    body,
  });
  if (r.status === 401) {
    twitchToken = { value: null, exp: 0 };
    throw httpError(502, 'catalog_auth_failed');
  }
  if (!r.ok) throw httpError(502, 'catalog_unavailable');
  return r.json();
}

export async function igdbQuery(endpoint, body, ttlSec) {
  const key = sha256(`${endpoint}\n${body}`);
  const hit = await pool.query('SELECT body FROM igdb_cache WHERE key = $1 AND expires_at > now()', [key]);
  if (hit.rowCount) return hit.rows[0].body;
  try {
    const data = await igdbRaw(endpoint, body);
    await pool.query(
      `INSERT INTO igdb_cache (key, body, expires_at) VALUES ($1, $2, now() + make_interval(secs => $3))
       ON CONFLICT (key) DO UPDATE SET body = EXCLUDED.body, expires_at = EXCLUDED.expires_at`,
      [key, JSON.stringify(data), ttlSec],
    );
    return data;
  } catch (e) {
    const stale = await pool.query('SELECT body FROM igdb_cache WHERE key = $1', [key]);
    if (stale.rowCount) {
      app.log.warn({ err: e.message }, 'serving stale catalog cache');
      return stale.rows[0].body;
    }
    throw e;
  }
}

// tries the queries one after another: a field name unknown to IGDB must not break the whole screen
export async function igdbFirst(endpoint, bodies, ttl) {
  let last;
  for (const b of bodies) {
    try {
      return await igdbQuery(endpoint, b, ttl);
    } catch (e) {
      last = e;
    }
  }
  throw last;
}

// ---------- mapping, grouping versions of one game ----------
export const norm = (s) => String(s ?? '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
  .replace(/\(.*?\)/g, ' ').replace(/^the\s+/, '').replace(/[^a-z0-9а-яё]+/gi, '');
const yearOf = (g) => (g.releaseDate ? Number(String(g.releaseDate).slice(0, 4)) : null);
const yearsClose = (a, b) => {
  const x = yearOf(a), y = yearOf(b);
  return x == null || y == null || Math.abs(x - y) <= 4;
};

function mapLanguages(g) {
  const out = { audio: [], subtitles: [], interface: [] };
  for (const ls of g.language_supports ?? []) {
    const type = String(ls.language_support_type?.name ?? '').toLowerCase();
    const name = ls.language?.native_name || ls.language?.name;
    if (!name) continue;
    const key = type.startsWith('audio') ? 'audio' : type.startsWith('sub') ? 'subtitles' : type.startsWith('interface') ? 'interface' : null;
    if (key && !out[key].includes(name)) out[key].push(name);
  }
  return out;
}

// "Legacy Mobile Device" (IGDB 55) is the same thing as our Java ME platform: Java takes it over everywhere
export const LEGACY_MOBILE = 55;
export const JAVA_ID = 8000001;
const JAVA_NAME = 'Java ME (J2ME)';
function mobilePlatforms(list) {
  const out = [];
  for (const x of list ?? []) {
    const p = x?.id === LEGACY_MOBILE ? { id: JAVA_ID, name: JAVA_NAME } : x;
    if (!out.some((o) => o.id === p.id)) out.push(p);
  }
  return out;
}

function mapGame(g) {
  g = { ...g, platforms: mobilePlatforms(g.platforms) };
  return {
    id: g.id,
    name: g.name,
    summary: g.summary ?? null,
    releaseDate: g.first_release_date ? new Date(g.first_release_date * 1000).toISOString().slice(0, 10) : null,
    rating: g.total_rating ? Math.round(g.total_rating) : null,
    ratingCount: g.total_rating_count ?? 0,
    cover: img(g.cover?.image_id, 'cover_big'),
    coverSmall: img(g.cover?.image_id, 'cover_small'),
    genres: (g.genres ?? []).map((x) => x.name),
    platforms: (g.platforms ?? []).map((x) => x.name),
    platformIds: (g.platforms ?? []).map((x) => x.id).filter(Number.isInteger),
    screenshots: (g.screenshots ?? []).slice(0, 8).map((s) => img(s.image_id, 'screenshot_big')),
    developers: (g.involved_companies ?? []).filter((c) => c.developer).map((c) => c.company?.name).filter(Boolean),
    custom: false,
    parentId: g.parent_game ?? g.version_parent ?? null,
    variantIds: [],
  };
}

const localDay = (d) => (d instanceof Date
  ? `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
  : String(d).slice(0, 10));

function mapCustom(c) {
  const plats = mobilePlatforms(Array.isArray(c.platforms) ? c.platforms : []);
  return {
    id: c.id, name: c.name, summary: c.summary ?? null,
    releaseDate: c.release_date ? localDay(c.release_date) : null,
    rating: null, ratingCount: 0, cover: c.cover_url ?? null, coverSmall: c.cover_url ?? null,
    genres: c.genres ?? [], platforms: plats.map((p) => p.name), platformIds: plats.map((p) => p.id),
    screenshots: [], developers: c.developers ?? [], custom: true, parentId: null, variantIds: [],
  };
}

function rememberMeta(items) {
  const rows = items.filter((i) => !i.custom && i.platformIds.length);
  if (!rows.length) return;
  pool.query(
    `INSERT INTO game_meta (game_id, name, release_year, platform_ids)
     SELECT a, b, c, string_to_array(d, ',')::int[]
       FROM unnest($1::int[], $2::text[], $3::int[], $4::text[]) AS t(a, b, c, d)
     ON CONFLICT (game_id) DO UPDATE SET name = EXCLUDED.name, release_year = EXCLUDED.release_year,
       platform_ids = EXCLUDED.platform_ids, updated_at = now()`,
    [rows.map((r) => r.id), rows.map((r) => r.name), rows.map((r) => yearOf(r)), rows.map((r) => r.platformIds.join(','))],
  ).catch((e) => app.log.warn({ err: e.message }, 'game_meta write failed'));
}

function mergeVariants(items) {
  const groups = [];
  const byId = new Map();
  for (const it of items) {
    let g = it.parentId ? byId.get(it.parentId) : null;
    if (!g && !it.custom) {
      const key = norm(it.name);
      g = groups.find((c) => !c.primary.custom && c.key === key && yearsClose(c.primary, it)) ?? null;
    }
    if (!g) {
      g = { key: norm(it.name), primary: it, members: [it] };
      groups.push(g);
    } else {
      g.members.push(it);
    }
    byId.set(it.id, g);
  }
  return groups.map((g) => {
    if (g.members.length === 1) return g.primary;
    const sorted = [...g.members].sort((a, b) =>
      (Number(Boolean(a.parentId)) - Number(Boolean(b.parentId))) || (b.ratingCount - a.ratingCount) || (a.id - b.id));
    const p = { ...sorted[0] };
    const uniq = (xs) => [...new Set(xs)];
    p.platforms = uniq(g.members.flatMap((m) => m.platforms));
    p.platformIds = uniq(g.members.flatMap((m) => m.platformIds));
    p.variantIds = g.members.map((m) => m.id).filter((id) => id !== p.id);
    if (!p.cover) {
      const c = g.members.find((m) => m.cover);
      if (c) { p.cover = c.cover; p.coverSmall = c.coverSmall; }
    }
    if (!p.summary) p.summary = g.members.find((m) => m.summary)?.summary ?? null;
    if (!p.releaseDate) p.releaseDate = g.members.map((m) => m.releaseDate).filter(Boolean).sort()[0] ?? null;
    return p;
  });
}

// platforms added by users are layered over what IGDB knows
async function withExtras(items) {
  const ids = items.flatMap((i) => [i.id, ...i.variantIds]);
  if (!ids.length) return items;
  const r = await pool.query('SELECT game_id, platform_id, platform_name FROM game_extra_platforms WHERE game_id = ANY($1)', [ids]);
  if (!r.rowCount) return items;
  const byGame = new Map();
  for (const x of r.rows) {
    if (!byGame.has(x.game_id)) byGame.set(x.game_id, []);
    byGame.get(x.game_id).push(x);
  }
  for (const it of items) {
    for (const id of [it.id, ...it.variantIds]) {
      for (const x of byGame.get(id) ?? []) {
        if (!it.platformIds.includes(x.platform_id)) {
          it.platformIds.push(x.platform_id);
          it.platforms.push(x.platform_name);
        }
      }
    }
  }
  return items;
}

const publicGame = (g) => {
  const { parentId, ...rest } = g;
  return rest;
};

// ---------- games deleted by the creator or a moderator: gone from every list, search and page ----------
let hiddenSet = new Set();
let hiddenAt = 0;
export async function hiddenGames() {
  if (Date.now() - hiddenAt > 60 * 1000) {
    hiddenSet = new Set((await pool.query('SELECT game_id FROM hidden_games')).rows.map((r) => r.game_id));
    hiddenAt = Date.now();
  }
  return hiddenSet;
}
const forgetHidden = () => { hiddenAt = 0; };

async function present(rawItems, { merge = true } = {}) {
  rememberMeta(rawItems);
  const hidden = await hiddenGames();
  const visible = hidden.size ? rawItems.filter((g) => !hidden.has(g.id)) : rawItems;
  const merged = merge ? mergeVariants(visible) : visible;
  return (await withExtras(merged)).map(publicGame);
}

async function customByIds(ids) {
  if (!ids.length) return [];
  const r = await pool.query('SELECT * FROM custom_games WHERE id = ANY($1)', [ids]);
  return r.rows.map(mapCustom);
}

// games by id in the order given (IGDB and custom ones mixed)
export async function gamesByIds(ids) {
  const igdbIds = ids.filter((i) => i < CUSTOM_ID_BASE);
  const customIds = ids.filter((i) => i >= CUSTOM_ID_BASE);
  const found = new Map();
  if (igdbIds.length) {
    const data = await igdbQuery('games', `fields ${GAME_FIELDS}; where id = (${igdbIds.join(',')}); limit 50;`, 24 * 3600);
    const mapped = data.map(mapGame);
    rememberMeta(mapped);
    mapped.forEach((g) => found.set(g.id, g));
  }
  (await customByIds(customIds)).forEach((g) => found.set(g.id, g));
  const hidden = await hiddenGames();
  const items = ids.map((i) => found.get(i)).filter((g) => g && !hidden.has(g.id));
  return (await withExtras(items)).map(publicGame);
}

const idParam = (v) => {
  const n = Number.parseInt(v ?? '', 10);
  return Number.isInteger(n) && n > 0 && n < 100000 ? n : null;
};
const gameIdOf = (req) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) throw httpError(400, 'invalid_game');
  return id;
};
const cleanQuery = (v) => String(v ?? '').replace(/["\;*~]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60);

// ---------- search: every game whose name contains the query ----------
/** Catalog filters shared by browse and search: genre, platform, years, rating. */
function readFilters(req) {
  const genre = idParam(req.query?.genre);
  let platform = idParam(req.query?.platform) ?? (Number.parseInt(req.query?.platform ?? '', 10) >= 8000000 ? Number(req.query.platform) : null);
  if (platform === LEGACY_MOBILE) platform = JAVA_ID;
  const yearFrom = intParam(req.query?.yearFrom, 0, 2100);
  const yearTo = intParam(req.query?.yearTo, 0, 2100);
  const minRating = intParam(req.query?.minRating, 0, 100);
  const where = [];
  if (genre) where.push(`genres = (${genre})`);
  if (platform && platform < 8000000) where.push(`platforms = (${platform})`);
  if (yearFrom) where.push(`first_release_date >= ${Math.floor(Date.UTC(yearFrom, 0, 1) / 1000)}`);
  if (yearTo) where.push(`first_release_date < ${Math.floor(Date.UTC(yearTo + 1, 0, 1) / 1000)}`);
  if (minRating) where.push(`total_rating >= ${minRating}`);
  const fitsYear = (g) => {
    const y = g.releaseDate ? Number(String(g.releaseDate).slice(0, 4)) : null;
    return (!yearFrom || (y ?? 0) >= yearFrom) && (!yearTo || (y ?? 9999) <= yearTo);
  };
  // our own games have no genre/rating from IGDB: with those filters on they are left out
  const fitsCustom = (g) => fitsYear(g) && !genre && !minRating
    && (!platform || (g.platformIds ?? []).includes(platform));
  return { genre, platform, yearFrom, yearTo, minRating, where, fitsYear, fitsCustom, any: Boolean(genre || platform || yearFrom || yearTo || minRating) };
}

app.get('/v1/catalog/search', { preHandler: authOptional }, async (req) => {
  const q = cleanQuery(req.query?.q);
  if (q.length < 2) throw httpError(400, 'query_too_short');
  const offset = intParam(req.query?.offset, 0, 100000);
  const f = readFilters(req);
  const PAGE = 50;
  const nq = norm(q);
  // Java ME / Symbian live in our own catalog: search there by name
  if (f.platform && f.platform >= 8000000) {
    const r = await pool.query(
      `SELECT id FROM (
         SELECT cg.id, cg.name FROM custom_games cg WHERE cg.platforms @> $1::jsonb AND cg.name_norm LIKE $3
         UNION
         SELECT e.game_id AS id, COALESCE(gm.name, cg2.name, '') AS name FROM game_extra_platforms e
           LEFT JOIN game_meta gm ON gm.game_id = e.game_id LEFT JOIN custom_games cg2 ON cg2.id = e.game_id
          WHERE e.platform_id = $2 AND lower(COALESCE(gm.name, cg2.name, '')) LIKE $4
       ) x ORDER BY lower(name), id LIMIT ${PAGE} OFFSET $5`,
      [JSON.stringify([{ id: f.platform }]), f.platform, `%${nq}%`, `%${q.toLowerCase()}%`, offset]);
    const ids = r.rows.map((x) => x.id);
    const items = (await gamesByIds(ids)).filter(f.fitsYear);
    return { items, hasMore: ids.length === PAGE, nextOffset: offset + ids.length };
  }
  const extra = f.where.length ? ` & ${f.where.join(' & ')}` : '';
  let raw = [];
  try {
    raw = await igdbQuery('games',
      `fields ${GAME_FIELDS}; where name ~ *"${q}"*${extra}; sort total_rating_count desc; limit ${PAGE}; offset ${offset};`, 3600);
  } catch (e) {
    if (offset > 0) throw e;
  }
  const got = raw.length;
  if (offset === 0 && raw.length < 8) {
    const fuzzy = await igdbQuery('games',
      `search "${q}"; fields ${GAME_FIELDS};${f.where.length ? ` where ${f.where.join(' & ')};` : ''} limit 20;`, 3600).catch(() => []);
    const seen = new Set(raw.map((g) => g.id));
    raw = raw.concat(fuzzy.filter((g) => !seen.has(g.id)));
  }
  const mapped = raw.map(mapGame);
  if (offset === 0) {
    const c = await pool.query('SELECT * FROM custom_games WHERE name_norm LIKE $1 ORDER BY name LIMIT 30', [`%${nq}%`]);
    mapped.push(...c.rows.map(mapCustom).filter(f.fitsCustom));
  }
  const rank = (g) => (norm(g.name) === nq ? 0 : norm(g.name).startsWith(nq) ? 1 : 2);
  const items = await present(mapped);
  items.sort((a, b) => rank(a) - rank(b) || b.ratingCount - a.ratingCount || String(a.releaseDate ?? '').localeCompare(String(b.releaseDate ?? '')));
  return { items, hasMore: got >= PAGE, nextOffset: offset + got };
});

app.get('/v1/catalog/popular', { preHandler: authOptional }, async (req) => {
  const offset = intParam(req.query?.offset, 0, 500);
  const data = await igdbQuery('games',
    `fields ${GAME_FIELDS}; where cover != null & total_rating_count > 30 & version_parent = null; ` +
    `sort total_rating_count desc; limit 30; offset ${offset};`, 6 * 3600);
  return { items: await present(data.map(mapGame)) };
});

app.get('/v1/catalog/games', { preHandler: authOptional }, async (req) => {
  const ids = String(req.query?.ids ?? '').split(',').map(Number).filter((n) => Number.isInteger(n) && n > 0).slice(0, 50);
  if (!ids.length) throw httpError(400, 'invalid_ids');
  return { items: await gamesByIds(ids) };
});

app.get('/v1/catalog/games/:id', { preHandler: authOptional }, async (req) => {
  const id = gameIdOf(req);
  if ((await hiddenGames()).has(id)) throw httpError(404, 'game_deleted');
  if (id >= CUSTOM_ID_BASE) {
    const [g] = await gamesByIds([id]);
    if (!g) throw httpError(404, 'not_found');
    const by = await pool.query(
      `SELECT ${NAME_SQL} AS name FROM custom_games cg LEFT JOIN users u ON u.id = cg.created_by WHERE cg.id = $1`, [id]);
    return { ...g, languages: { audio: [], subtitles: [], interface: [] }, addedBy: by.rows[0]?.name ?? null };
  }
  const data = await igdbQuery('games', `fields ${DETAIL_FIELDS}; where id = ${id}; limit 1;`, 24 * 3600);
  if (!data.length) throw httpError(404, 'not_found');
  const main = mapGame(data[0]);
  // other releases of the same game (another platform) are shown as one card
  let siblings = [];
  try {
    const nm = cleanQuery(main.name);
    const same = await igdbQuery('games', `fields ${GAME_FIELDS}; where name ~ "${nm}" & id != ${id}; limit 30;`, 12 * 3600);
    siblings = same.map(mapGame).filter((s) => norm(s.name) === norm(main.name) && yearsClose(main, s));
  } catch { /* the card still works without them */ }
  const [item] = await present([main, ...siblings]);
  const base = item.id === id ? item : { ...item, id };
  return { ...base, languages: mapLanguages(data[0]), stores: mapStores(data[0], main.platformIds), videos: mapVideos(data[0]) };
});

/** Trailers and gameplay videos (YouTube ids from IGDB): trailers first, at most 8. */
function mapVideos(g) {
  const list = (g.videos ?? []).filter((v) => /^[A-Za-z0-9_-]{6,20}$/.test(String(v?.video_id ?? '')))
    .map((v) => ({ id: v.video_id, name: String(v.name ?? '').slice(0, 80) }));
  const rank = (v) => (/trailer|трейлер/i.test(v.name) ? 0 : /gameplay/i.test(v.name) ? 1 : 2);
  return list.sort((a, b) => rank(a) - rank(b)).slice(0, 8);
}

// ---------- prequels and sequels ----------
app.get('/v1/catalog/games/:id/related', { preHandler: authOptional }, async (req) => {
  const id = gameIdOf(req);
  if (id >= CUSTOM_ID_BASE) return { prequels: [], sequels: [] };
  const base = await igdbQuery('games', `fields name,first_release_date,collections,franchises; where id = ${id}; limit 1;`, 24 * 3600);
  const me = base[0];
  if (!me) return { prequels: [], sequels: [] };
  const sets = [];
  if (me.collections?.length) sets.push(`collections = (${me.collections.join(',')})`);
  else if (me.franchises?.length) sets.push(`franchises = (${me.franchises.join(',')})`);
  if (!sets.length) return { prequels: [], sequels: [] };
  const tail = `& id != ${id} & first_release_date != null; sort first_release_date asc; limit 60;`;
  const list = await igdbFirst('games', [
    `fields ${GAME_FIELDS}; where ${sets[0]} & parent_game = null & version_parent = null ${tail}`,
    `fields ${GAME_FIELDS}; where ${sets[0]} & version_parent = null ${tail}`,
  ], 12 * 3600);
  const mine = norm(me.name);
  const mapped = list.map(mapGame).filter((g) => norm(g.name) !== mine);
  const items = await present(mapped);
  const t = me.first_release_date ? new Date(me.first_release_date * 1000).toISOString().slice(0, 10) : null;
  if (!t) return { prequels: [], sequels: items.slice(0, 20) };
  return {
    prequels: items.filter((g) => g.releaseDate && g.releaseDate < t).slice(-20),
    sequels: items.filter((g) => g.releaseDate && g.releaseDate >= t).slice(0, 20),
  };
});

// ---------- "games of your childhood": the hits that came out when the player was 6 to 14 ----------
app.get('/v1/catalog/childhood', { preHandler: authOptional }, async (req) => {
  const born = Number.parseInt(req.query?.born ?? '', 10);
  const now = new Date().getUTCFullYear();
  if (!Number.isInteger(born) || born < 1940 || born > now - 4) throw httpError(400, 'invalid_year');
  const from = Math.max(born + 6, 1972);
  const to = Math.min(born + 14, now);
  if (from > to) return { from, to, years: [] };
  const years = [];
  for (let y = from; y <= to; y++) {
    const a = Math.floor(Date.UTC(y, 0, 1) / 1000);
    const b = Math.floor(Date.UTC(y + 1, 0, 1) / 1000);
    let raw = [];
    try {
      raw = await igdbQuery('games',
        `fields ${GAME_FIELDS}; where first_release_date >= ${a} & first_release_date < ${b} & version_parent = null & parent_game = null & cover != null & total_rating_count > 5; sort total_rating_count desc; limit 12;`,
        7 * 86400);
    } catch { raw = []; }
    const items = await present(raw.map(mapGame));
    if (items.length) years.push({ year: y, age: y - born, items });
  }
  return { from, to, years };
});

// ---------- similar games: by IGDB, and what players who have this game also keep ----------
const similarCache = new Map();
app.get('/v1/catalog/games/:id/similar', { preHandler: authOptional }, async (req) => {
  const id = gameIdOf(req);
  const hit = similarCache.get(id);
  let similarIds = hit && Date.now() - hit.at < 6 * 3600 * 1000 ? hit.ids : null;
  if (!similarIds) {
    similarIds = [];
    if (catalogConfigured()) {
      try {
        if (id < CUSTOM_ID_BASE) {
          const me = (await igdbQuery('games', `fields similar_games,genres,platforms; where id = ${id}; limit 1;`, 24 * 3600))[0];
          similarIds = (me?.similar_games ?? []).slice(0, 15);
          // IGDB has no list for this game: the best-known games of the same genre on the same platform
          if (similarIds.length < 4 && me?.genres?.length) {
            const plat = me.platforms?.length ? ` & platforms = (${me.platforms.slice(0, 3).join(',')})` : '';
            const more = await igdbQuery('games',
              `fields id; where genres = (${me.genres.slice(0, 2).join(',')})${plat} & id != ${id} & version_parent = null & total_rating_count > 10; sort total_rating_count desc; limit 15;`, 24 * 3600);
            similarIds = [...new Set([...similarIds, ...more.map((x) => x.id)])].slice(0, 15);
          }
        } else {
          const [g] = await gamesByIds([id]);
          const plats = (g?.platformIds ?? []).filter((p) => p < 8000000);
          if (plats.length) {
            const more = await igdbQuery('games',
              `fields id; where platforms = (${plats.slice(0, 3).join(',')}) & version_parent = null & total_rating_count > 10; sort total_rating_count desc; limit 15;`, 24 * 3600);
            similarIds = more.map((x) => x.id);
          }
        }
      } catch { similarIds = []; }
    }
    similarCache.set(id, { ids: similarIds, at: Date.now() });
    if (similarCache.size > 3000) similarCache.delete(similarCache.keys().next().value);
  }
  // players who keep this game also keep… (at least two of them, so no single library shows through)
  const lib = `(x.status IS NOT NULL OR x.favorite) AND coalesce(x.status, '') <> 'wont_play'`;
  const together = (await pool.query(
    `SELECT b.igdb_id AS id, count(*)::int AS n
       FROM user_games a JOIN user_games b ON b.user_id = a.user_id AND b.igdb_id <> a.igdb_id
       JOIN users u ON u.id = a.user_id AND u.banned_at IS NULL
      WHERE a.igdb_id = $1 AND ${lib.replaceAll('x.', 'a.')} AND ${lib.replaceAll('x.', 'b.')}
      GROUP BY b.igdb_id HAVING count(*) >= 2 ORDER BY n DESC, b.igdb_id LIMIT 12`, [id])).rows;
  const games = await gamesByIds([...new Set([...similarIds, ...together.map((t) => t.id)])]).catch(() => []);
  const byId = new Map(games.map((g) => [g.id, g]));
  return {
    similar: similarIds.map((x) => byId.get(x)).filter(Boolean).slice(0, 12),
    together: together.map((t) => byId.get(t.id) && { ...byId.get(t.id), players: t.n }).filter(Boolean),
  };
});

// ---------- the whole series: main games, spin-offs, remakes, add-ons, timeline ----------
// IGDB game types (game_type, formerly category)
const T_MAIN = 0, T_DLC = 1, T_EXPANSION = 2, T_STANDALONE = 4, T_EPISODE = 6, T_SEASON = 7, T_REMAKE = 8, T_REMASTER = 9, T_EXPANDED = 10, T_PORT = 11;
const typeOf = (g) => (typeof g.game_type === 'number' ? g.game_type : (g.game_type?.id ?? g.category ?? T_MAIN));
const SERIES_SKIP = new Set([3, 5, 12, 13, 14]); // bundles, mods, forks, packs, updates

app.get('/v1/catalog/games/:id/series', { preHandler: authOptional }, async (req) => {
  const id = gameIdOf(req);
  const empty = { name: null, kind: null, main: [], spinoffs: [], remakes: [], related: [], timeline: [] };
  // Explicit Creator worlds also work for custom games and games without IGDB collections.
  const manual = await explicitStoryFor(id);
  if (manual) return manual;
  if (id >= CUSTOM_ID_BASE || !catalogConfigured()) return empty;
  const base = (await igdbFirst('games', [
    `fields name,collections.name,franchises.name,game_type,parent_game,version_parent; where id = ${id}; limit 1;`,
    `fields name,collections.name,franchises.name,category,parent_game,version_parent; where id = ${id}; limit 1;`,
  ], 24 * 3600).catch(() => []))[0];
  if (!base) return empty;
  const cols = (base.collections ?? []).filter((c) => c?.id);
  const frs = (base.franchises ?? []).filter((f) => f?.id);
  if (!cols.length && !frs.length) return empty;
  const where = [cols.length ? `collections = (${cols.map((c) => c.id).join(',')})` : null,
    frs.length ? `franchises = (${frs.map((f) => f.id).join(',')})` : null].filter(Boolean).join(' | ');
  const raw = await igdbFirst('games', [
    `fields ${GAME_FIELDS},game_type,collections,franchises; where (${where}); sort first_release_date asc; limit 300;`,
    `fields ${GAME_FIELDS},category,collections,franchises; where (${where}); sort first_release_date asc; limit 300;`,
  ], 12 * 3600).catch(() => []);
  const colIds = new Set(cols.map((c) => c.id));
  const inCol = (g) => (g.collections ?? []).some((c) => colIds.has(typeof c === 'number' ? c : c.id));
  const buckets = { main: [], spinoffs: [], remakes: [], related: [] };
  const typeById = new Map();
  for (const g of raw) {
    const t = typeOf(g);
    if (SERIES_SKIP.has(t)) continue;
    typeById.set(g.id, t);
    if (t === T_REMAKE || t === T_REMASTER || t === T_EXPANDED || t === T_PORT) buckets.remakes.push(g);
    else if (t === T_DLC || t === T_EXPANSION || t === T_EPISODE || t === T_SEASON) buckets.related.push(g);
    else if (t === T_STANDALONE) buckets.spinoffs.push(g);
    else if (!colIds.size || inCol(g)) buckets.main.push(g);
    else buckets.spinoffs.push(g);
  }
  const show = async (list) => present(list.map(mapGame), { merge: false });
  const out = {
    name: cols[0]?.name ?? frs[0]?.name ?? null,
    kind: cols.length ? 'collection' : 'franchise',
    main: await show(buckets.main),
    spinoffs: await show(buckets.spinoffs),
    remakes: await show(buckets.remakes),
    related: await show(buckets.related),
  };
  // the timeline: everything except add-ons, by release date; undated games go last
  const tl = [...out.main.map((g) => [g, 'main']), ...out.spinoffs.map((g) => [g, 'spinoff']), ...out.remakes.map((g) => [g, 'remake'])]
    .sort((a, b) => String(a[0].releaseDate ?? '9999').localeCompare(String(b[0].releaseDate ?? '9999')));
  out.timeline = tl.map(([g, kind]) => ({ id: g.id, kind, year: g.releaseDate ? Number(String(g.releaseDate).slice(0, 4)) : null }));
  // the order of events inside the game world, where it is known and differs from the release order
  const order = await storyOrderFor([...cols.map((c) => c.name), ...frs.map((f) => f.name)]);
  const ids = order ? storyIds(order, [...out.main, ...out.spinoffs, ...out.remakes]) : [];
  const release = tl.map(([g]) => g.id).filter((x) => ids.includes(x));
  out.story = ids.length >= 2 && (order.source === 'creator' || ids.join() !== release.join()) ? ids : [];
  out.storySource = out.story.length ? order.source : null;
  return out;
});

// ---------- the order of events inside the game world ----------
// Seeded for well-known series (data/story-orders.json); the Creator can set, replace or switch off any of them.
const STORY_SEED = (() => {
  try {
    const j = JSON.parse(readFileSync(new URL('./data/story-orders.json', import.meta.url), 'utf8'));
    const m = new Map();
    for (const o of j.orders ?? []) for (const k of o.keys ?? []) m.set(norm(k), { title: o.keys[0], games: o.games });
    return m;
  } catch { return new Map(); }
})();

export async function storyOrderFor(names) {
  const keys = names.filter(Boolean).map(norm);
  if (!keys.length) return null;
  const own = (await pool.query('SELECT key_norm, title, games FROM story_orders WHERE key_norm = ANY($1)', [keys]).catch(() => ({ rows: [] }))).rows;
  for (const k of keys) {
    const o = own.find((x) => x.key_norm === k);
    if (o) return o.games.length ? { title: o.title, games: o.games, source: 'creator' } : null;
  }
  for (const k of keys) {
    const seed = STORY_SEED.get(k);
    if (seed) return { ...seed, source: 'seed' };
  }
  return null;
}

/** Ids of the series' games in story order; «Name|year» picks one of games with the same name. */
function storyIds(order, games) {
  const used = new Set();
  const ids = [];
  for (const line of order.games) {
    const explicit = /^#([1-9]\d*)$/.exec(String(line));
    if (explicit) {
      const g = games.find((g) => g.id === Number(explicit[1]) && !used.has(g.id));
      if (g) { used.add(g.id); ids.push(g.id); }
      continue;
    }
    const [name, y] = String(line).split('|');
    const n = norm(name);
    const year = y ? Number(y) : null;
    const hits = games.filter((g) => !used.has(g.id) && norm(g.name) === n
      && (!year || (g.releaseDate && Number(String(g.releaseDate).slice(0, 4)) === year)));
    for (const g of hits) { used.add(g.id); ids.push(g.id); }
  }
  return ids;
}

// Existing text[] storage remains compatible; #ID entries are stable catalog references.
async function explicitStoryFor(id) {
  const rows = (await pool.query(
    'SELECT title, games FROM story_orders WHERE $1 = ANY(games) ORDER BY updated_at DESC, key_norm LIMIT 1',
    ['#' + id])).rows;
  if (!rows.length) return null;
  const row = rows[0];
  const ids = [...new Set(row.games.filter((x) => /^#[1-9]\d*$/.test(x)).map((x) => Number(x.slice(1))))];
  const cards = [];
  for (let i = 0; i < ids.length; i += 50) cards.push(...await gamesByIds(ids.slice(i, i + 50)));
  if (cards.length < 2 || !cards.some((g) => g.id === id)) return null;
  const timeline = [...cards].sort((a,b) => String(a.releaseDate ?? '9999').localeCompare(String(b.releaseDate ?? '9999')))
    .map((g) => ({ id: g.id, kind: 'main', year: g.releaseDate ? Number(String(g.releaseDate).slice(0,4)) : null }));
  return { name: row.title, kind: 'creator', main: cards, spinoffs: [], remakes: [], related: [],
    timeline, story: cards.map((g) => g.id), storySource: 'creator' };
}

export function storyOrders() {
  return pool.query('SELECT key_norm, title, games, updated_at FROM story_orders ORDER BY lower(title)').then((r) => ({
    own: r.rows,
    seed: [...new Map([...STORY_SEED.values()].map((o) => [o.title, o])).values()],
  }));
}

export async function setStoryOrder(title, games, userId) {
  const t = String(title ?? '').trim().slice(0, 120);
  if (t.length < 2) throw httpError(400, 'invalid_name');
  const list = (Array.isArray(games) ? games : String(games ?? '').split('\n')).map((x) => String(x).trim()).filter(Boolean).slice(0, 80);
  const explicit = list.some((x) => x.startsWith('#'));
  if (explicit) {
    if (list.length < 2 || list.some((x) => !/^#[1-9]\d*$/.test(x))) throw httpError(400, 'invalid_story_games');
    const ids = list.map((x) => Number(x.slice(1)));
    if (ids.some((x) => !Number.isSafeInteger(x) || x > 2147483647) || new Set(ids).size !== ids.length) throw httpError(400, 'invalid_story_games');
    for (let i = 0; i < ids.length; i += 50) {
      const chunk = ids.slice(i, i + 50);
      const found = await gamesByIds(chunk);
      if (found.length !== chunk.length) throw httpError(400, 'invalid_story_games');
    }
  }
  await pool.query(
    `INSERT INTO story_orders (key_norm, title, games, updated_by, updated_at) VALUES ($1, $2, $3, $4, now())
     ON CONFLICT (key_norm) DO UPDATE SET title = EXCLUDED.title, games = EXCLUDED.games, updated_by = EXCLUDED.updated_by, updated_at = now()`,
    [norm(t), t, list, userId]);
  return { title: t, games: list };
}

export async function resetStoryOrder(title) {
  await pool.query('DELETE FROM story_orders WHERE key_norm = $1', [norm(title)]);
}

// ---------- the map of a player's gaming experience: platforms ----------
const GEN_FALLBACK = {
  59: 2, 18: 3, 64: 3, 19: 4, 29: 4, 33: 4, 35: 4, 86: 4, 80: 4, 78: 4, 7: 5, 4: 5, 32: 5, 22: 5, 30: 5, 87: 5,
  8: 6, 21: 6, 11: 6, 23: 6, 24: 6, 9: 7, 5: 7, 12: 7, 20: 7, 38: 7, 48: 8, 41: 8, 49: 8, 130: 8, 37: 8, 46: 8, 167: 9, 169: 9,
};

async function platformMap(userId) {
  const info = (await pool.query('SELECT id, name, short, generation, release_year FROM platform_info')).rows;
  const byId = new Map(info.map((p) => [p.id, p]));
  const canon = new Map();
  for (const p of info) {
    canon.set(norm(p.name), p);
    if (p.short) canon.set(norm(p.short), p);
  }
  const label = (txt) => {
    const p = canon.get(norm(txt));
    return p ? (p.short || p.name) : txt;
  };
  const rows = (await pool.query(
    `SELECT ug.igdb_id, ug.status, ug.completed_on, gm.platform_ids,
            (SELECT array_agg(DISTINCT uc.platform) FROM user_collection uc WHERE uc.user_id = ug.user_id AND uc.game_id = ug.igdb_id AND uc.platform IS NOT NULL) AS copies,
            coalesce((SELECT up.seconds FROM user_playtime up WHERE up.user_id = ug.user_id AND up.igdb_id = ug.igdb_id), 0)::bigint AS seconds,
            cg.platforms AS custom_platforms
       FROM user_games ug LEFT JOIN game_meta gm ON gm.game_id = ug.igdb_id LEFT JOIN custom_games cg ON cg.id = ug.igdb_id
      WHERE ug.user_id = $1 AND (ug.status IS NOT NULL OR ug.favorite) AND coalesce(ug.status, '') <> 'wont_play'`, [userId])).rows;
  const map = new Map();
  let unassigned = 0;
  const bump = (name, key, n = 1) => {
    const e = map.get(name) ?? { platform: name, games: 0, completed: 0, playing: 0, seconds: 0 };
    e[key] += n;
    map.set(name, e);
  };
  for (const r of rows) {
    // where the player says they played it: completed on -> own copy -> the only platform of the game
    let plats = String(r.completed_on ?? '').split('\n').map((x) => x.trim()).filter(Boolean).map(label);
    if (!plats.length && r.copies?.length) plats = r.copies.map(label);
    if (!plats.length) {
      const ids = r.platform_ids ?? [];
      const custom = Array.isArray(r.custom_platforms) ? r.custom_platforms : [];
      if (ids.length === 1) plats = [label(byId.get(ids[0])?.name ?? String(ids[0]))];
      else if (!ids.length && custom.length === 1) plats = [label(custom[0].name)];
    }
    plats = [...new Set(plats)];
    if (!plats.length) { unassigned++; continue; }
    for (const p of plats) {
      bump(p, 'games');
      if (r.status === 'completed') bump(p, 'completed');
      if (r.status === 'playing') bump(p, 'playing');
      bump(p, 'seconds', Math.round(Number(r.seconds) / plats.length));
    }
  }
  // generation and launch year of each platform, for the "gaming path" through console generations
  // (IGDB leaves the generation empty for some platforms: the well-known ones are filled in here)
  const metaOf = (name) => canon.get(norm(name)) ?? info.find((p) => (p.short || p.name) === name);
  for (const e of map.values()) {
    const m = metaOf(e.platform);
    e.generation = m?.generation ?? GEN_FALLBACK[m?.id] ?? null;
    e.year = m?.release_year ?? null;
  }
  const items = [...map.values()].sort((a, b) => b.games - a.games || b.completed - a.completed || a.platform.localeCompare(b.platform));
  const gens = new Map();
  for (const e of items) {
    if (!e.generation) continue;
    const g = gens.get(e.generation) ?? { generation: e.generation, games: 0, completed: 0, platforms: [] };
    g.games += e.games; g.completed += e.completed; g.platforms.push(e.platform);
    gens.set(e.generation, g);
  }
  const path = [...gens.values()].sort((a, b) => a.generation - b.generation);
  return { items, platforms: items.length, unassigned, total: rows.length, path };
}

app.get('/v1/me/platform-map', { preHandler: authenticate }, async (req) => platformMap(req.userId));

app.get('/v1/users/:id/platform-map', { preHandler: authenticate }, async (req) => {
  if (!UUID_RE.test(req.params.id)) throw httpError(404, 'not_found');
  const u = (await pool.query('SELECT library_public FROM users WHERE id = $1 AND banned_at IS NULL', [req.params.id])).rows[0];
  if (!u) throw httpError(404, 'not_found');
  if (!u.library_public && req.params.id !== req.userId) return { items: [], platforms: 0, unassigned: 0, total: 0, hidden: true };
  return platformMap(req.params.id);
});

// ---------- browse sections and filters ----------
const DAY = 86400;
const dayStart = () => Math.floor(Date.now() / 1000 / DAY) * DAY;
const RETRO_PLATFORMS = '18,19,4,33,22,24,29,23,7,64,32,8,21,5,20';
const SECTIONS = {
  popular: { where: () => ['total_rating_count > 30'], sort: 'total_rating_count desc', ttl: 6 * 3600 },
  top: { where: () => ['total_rating_count > 150', 'total_rating >= 85'], sort: 'total_rating desc', ttl: 12 * 3600 },
  new: {
    where: (now) => [`first_release_date > ${now - 120 * DAY}`, `first_release_date <= ${now}`, '(hypes > 1 | total_rating_count > 1)'],
    sort: 'first_release_date desc', ttl: 3 * 3600,
  },
  upcoming: {
    where: (now) => [`first_release_date > ${now}`, `first_release_date < ${now + 365 * DAY}`, 'hypes > 1'],
    sort: 'hypes desc', ttl: 6 * 3600,
  },
  retro: {
    where: () => [`platforms = (${RETRO_PLATFORMS})`, 'first_release_date < 1136073600', 'total_rating_count > 8'],
    sort: 'total_rating_count desc', ttl: 24 * 3600,
  },
};

app.get('/v1/catalog/browse', { preHandler: authOptional }, async (req) => {
  const section = String(req.query?.section ?? 'popular');
  const offset = intParam(req.query?.offset, 0, 100000);
  if (section === 'svaga') {
    const top = await pool.query(
      `SELECT igdb_id FROM user_games WHERE rating IS NOT NULL
        GROUP BY igdb_id ORDER BY avg(rating) DESC, count(*) DESC, igdb_id LIMIT 30 OFFSET $1`, [offset]);
    const ids = top.rows.map((x) => x.igdb_id);
    if (!ids.length) return { items: [], nextOffset: offset, hasMore: false };
    return { items: await gamesByIds(ids), nextOffset: offset + ids.length, hasMore: ids.length === 30 };
  }
  const def = SECTIONS[section];
  if (!def) throw httpError(400, 'invalid_section');
  const f = readFilters(req);
  const { platform, yearFrom, yearTo } = f;
  const where = ['cover != null', 'version_parent = null', ...def.where(dayStart()), ...f.where];
  // Java ME / Symbian: the catalog is kept locally (games found by the mobile sync plus user additions), paged by name
  if (platform && platform >= 8000000) {
    const r = await pool.query(
      `SELECT id FROM (
         SELECT cg.id, cg.name FROM custom_games cg WHERE cg.platforms @> $1::jsonb
         UNION
         SELECT e.game_id AS id, COALESCE(gm.name, cg2.name, '') AS name FROM game_extra_platforms e
           LEFT JOIN game_meta gm ON gm.game_id = e.game_id LEFT JOIN custom_games cg2 ON cg2.id = e.game_id
          WHERE e.platform_id = $2
       ) x ORDER BY lower(name), id LIMIT 30 OFFSET $3`, [JSON.stringify([{ id: platform }]), platform, offset]);
    const ids = r.rows.map((x) => x.id);
    const found = (await gamesByIds(ids)).filter((g) => {
      const y = g.releaseDate ? Number(String(g.releaseDate).slice(0, 4)) : null;
      return (!yearFrom || (y ?? 0) >= yearFrom) && (!yearTo || (y ?? 9999) <= yearTo);
    });
    return { items: found, rawCount: ids.length, nextOffset: offset + ids.length, hasMore: ids.length === 30 };
  }
  const custom = [];
  if (platform && offset === 0) {
    const c = await pool.query(
      `SELECT cg.* FROM custom_games cg
        WHERE cg.platforms @> $1::jsonb OR cg.id IN (SELECT game_id FROM game_extra_platforms WHERE platform_id = $2 AND game_id >= $3)
        ORDER BY cg.name LIMIT 60`, [JSON.stringify([{ id: platform }]), platform, CUSTOM_ID_BASE]);
    custom.push(...c.rows.map(mapCustom).filter((g) => (!yearFrom || (yearOf(g) ?? 0) >= yearFrom) && (!yearTo || (yearOf(g) ?? 9999) <= yearTo)));
  }
  let raw = [];
  if (!(platform && platform >= 8000000)) {
    raw = await igdbQuery('games',
      `fields ${GAME_FIELDS}; where ${where.join(' & ')}; sort ${def.sort}; limit 30; offset ${offset};`, def.ttl);
  }
  const items = await present([...custom, ...raw.map(mapGame)]);
  // the next page starts after what IGDB gave (merged variants and our own games don't move it)
  return { items, rawCount: raw.length + custom.length, nextOffset: offset + raw.length, hasMore: raw.length === 30 };
});

// ---------- description translation (EN -> other languages), cached in DB ----------
const TRANSLATE_LANGS = new Set(['ru', 'uk', 'be', 'de', 'es', 'fr', 'it', 'pl', 'pt', 'tr', 'zh', 'ja', 'ko']);

// Free fallback: MyMemory public API (no key; up to ~5000 chars/day per server IP, more with MYMEMORY_EMAIL).
// It takes at most 500 bytes per request, so the text is sent sentence by sentence in small chunks.
function chunks(text, max = 450) {
  const parts = text.replace(/\s+/g, ' ').match(/[^.!?]+[.!?]*\s*/g) ?? [text];
  const out = [];
  let cur = '';
  for (let p of parts) {
    while (Buffer.byteLength(p) > max) {
      let cut = p.lastIndexOf(' ', Math.floor(max / 2));
      if (cut <= 0) cut = Math.floor(max / 2);
      if (cur) { out.push(cur); cur = ''; }
      out.push(p.slice(0, cut));
      p = p.slice(cut);
    }
    if (Buffer.byteLength(cur + p) > max) { out.push(cur); cur = p; } else cur += p;
  }
  if (cur.trim()) out.push(cur);
  return out.map((c) => c.trim()).filter(Boolean);
}

async function myMemory(text, lang) {
  const res = [];
  for (const c of chunks(text)) {
    const u = new URL('https://api.mymemory.translated.net/get');
    u.searchParams.set('q', c);
    u.searchParams.set('langpair', `en|${lang === 'zh' ? 'zh-CN' : lang}`);
    if (env.MYMEMORY_EMAIL) u.searchParams.set('de', env.MYMEMORY_EMAIL);
    const r = await fetch(u, { signal: AbortSignal.timeout(15000) });
    if (!r.ok) throw httpError(502, 'translation_failed');
    const j = await r.json();
    const t = j?.responseData?.translatedText;
    if (Number(j?.responseStatus) !== 200 || !t || /MYMEMORY WARNING/i.test(t)) throw httpError(502, 'translation_failed');
    res.push(t);
  }
  if (!res.length) throw httpError(502, 'translation_failed');
  return res.join(' ');
}

async function viaConfigured(src, lang) {
  if (TRANSLATE_PROVIDER === 'yandex' && YANDEX_API_KEY && YANDEX_FOLDER_ID) {
    const r = await fetch('https://translate.api.cloud.yandex.net/translate/v2/translate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Api-Key ${YANDEX_API_KEY}` },
      body: JSON.stringify({ folderId: YANDEX_FOLDER_ID, texts: [src], targetLanguageCode: lang, sourceLanguageCode: 'en' }),
      signal: AbortSignal.timeout(15000),
    });
    if (!r.ok) throw new Error(`yandex ${r.status}: ${(await r.text()).slice(0, 200)}`);
    const out = (await r.json()).translations?.[0]?.text;
    if (!out) throw new Error('yandex: empty answer');
    return out;
  }
  if (TRANSLATE_PROVIDER === 'libre' && LIBRE_URL) {
    const r = await fetch(`${LIBRE_URL.replace(/\/$/, '')}/translate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ q: src, source: 'en', target: lang, format: 'text', api_key: LIBRE_API_KEY || undefined }),
      signal: AbortSignal.timeout(15000),
    });
    if (!r.ok) throw new Error(`libre ${r.status}`);
    const out = (await r.json()).translatedText;
    if (!out) throw new Error('libre: empty answer');
    return out;
  }
  return null;
}

// Second free fallback: the public Google Translate web endpoint (no key). Used when MyMemory's
// daily limit is spent, so descriptions keep translating even without a Yandex key.
async function googleFree(text, lang) {
  const res = [];
  for (const c of chunks(text, 1800)) {
    const u = new URL('https://translate.googleapis.com/translate_a/single');
    u.searchParams.set('client', 'gtx');
    u.searchParams.set('sl', 'en');
    u.searchParams.set('tl', lang === 'zh' ? 'zh-CN' : lang);
    u.searchParams.set('dt', 't');
    u.searchParams.set('q', c);
    const r = await fetch(u, { signal: AbortSignal.timeout(15000), headers: { 'User-Agent': 'Mozilla/5.0' } });
    if (!r.ok) throw new Error(`google ${r.status}`);
    const j = await r.json();
    const t = Array.isArray(j?.[0]) ? j[0].map((x) => x?.[0] ?? '').join('') : '';
    if (!t.trim()) throw new Error('google: empty answer');
    res.push(t.trim());
  }
  if (!res.length) throw new Error('google: nothing translated');
  return res.join(' ');
}

/** Tries the configured translator (Yandex / Libre), then MyMemory, then Google; the first that answers wins. */
async function translateText(text, lang) {
  const src = text.slice(0, 4000);
  const tries = [['configured', () => viaConfigured(src, lang)], ['mymemory', () => myMemory(src, lang)], ['google', () => googleFree(src, lang)]];
  for (const [name, run] of tries) {
    try {
      const out = await run();
      if (out) return out;
    } catch (e) {
      app.log.warn({ err: String(e?.message ?? e), translator: name }, 'translator failed, trying the next one');
    }
  }
  throw httpError(502, 'translation_failed');
}

app.get('/v1/catalog/games/:id/translation', {
  preHandler: authOptional,
  config: { rateLimit: { max: 40, timeWindow: '1 minute' } },
}, async (req) => {
  const id = gameIdOf(req);
  const lang = String(req.query?.lang ?? 'ru');
  if (lang === 'en' || id >= CUSTOM_ID_BASE) return { lang, summary: null };
  if (!TRANSLATE_LANGS.has(lang)) throw httpError(400, 'invalid_lang');
  const hit = await pool.query('SELECT summary FROM translations WHERE game_id = $1 AND lang = $2', [id, lang]);
  if (hit.rowCount) return { lang, summary: hit.rows[0].summary };
  const data = await igdbQuery('games', `fields summary; where id = ${id}; limit 1;`, 24 * 3600);
  const summary = data[0]?.summary;
  if (!summary) return { lang, summary: null };
  const out = await translateText(summary, lang);
  await pool.query(
    `INSERT INTO translations (game_id, lang, summary) VALUES ($1, $2, $3)
     ON CONFLICT (game_id, lang) DO UPDATE SET summary = EXCLUDED.summary, updated_at = now()`,
    [id, lang, out]);
  return { lang, summary: out };
});

// ---------- platforms: name, logo, generation, release year, number of games ----------
const PIN_IDS = [6, 167, 48, 169, 49, 130, 'SWITCH2', 9, 12, 8, 7, 5, 18, 19, 4, 33, 22, 24, 20, 29, 23, 'J2ME', 'SYMBIAN', 34, 39];
const PLATFORM_RICH =
  'id,name,abbreviation,slug,generation,platform_family.name,platform_logo.image_id,' +
  'versions.platform_version_release_dates.date,versions.platform_version_release_dates.y';
const PLATFORM_BASIC = 'id,name,abbreviation,slug,platform_family.name';
let platformsSyncedAt = 0;

function releaseYear(p) {
  const dates = [];
  for (const v of p.versions ?? []) for (const d of v.platform_version_release_dates ?? []) {
    if (d.date) dates.push(new Date(d.date * 1000).getUTCFullYear());
    else if (d.y) dates.push(d.y);
  }
  return dates.length ? Math.min(...dates) : null;
}

async function loadIgdbPlatforms() {
  const data = await igdbFirst('platforms', [
    `fields ${PLATFORM_RICH}; sort name asc; limit 500;`,
    `fields ${PLATFORM_BASIC}; sort name asc; limit 500;`,
  ], 7 * 24 * 3600);
  if (Date.now() - platformsSyncedAt > 3600 * 1000 && data.length) {
    platformsSyncedAt = Date.now();
    await pool.query(
      `INSERT INTO platform_info (id, name, short, family, generation, logo, release_year, custom)
       SELECT * FROM unnest($1::int[], $2::text[], $3::text[], $4::text[], $5::int[], $6::text[], $7::int[], $8::bool[])
       ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, short = EXCLUDED.short, family = EXCLUDED.family,
         generation = COALESCE(EXCLUDED.generation, platform_info.generation),
         logo = COALESCE(EXCLUDED.logo, platform_info.logo),
         release_year = COALESCE(EXCLUDED.release_year, platform_info.release_year), updated_at = now()`,
      [data.map((p) => p.id), data.map((p) => p.name), data.map((p) => p.abbreviation || p.name),
        data.map((p) => p.platform_family?.name ?? null), data.map((p) => p.generation ?? null),
        data.map((p) => p.platform_logo?.image_id ?? null), data.map((p) => releaseYear(p)), data.map(() => false)],
    ).catch((e) => app.log.warn({ err: e.message }, 'platform_info sync failed'));
  }
  return data;
}

export async function refreshPlatformCounts() {
  if (!catalogConfigured()) return;
  try {
    await loadIgdbPlatforms();
    const todo = (await pool.query(
      `SELECT id FROM platform_info WHERE custom = false AND (games IS NULL OR updated_at < now() - interval '7 days'
         OR games = 0) ORDER BY id`)).rows.map((r) => r.id);
    for (let i = 0; i < todo.length; i += 10) {
      const chunk = todo.slice(i, i + 10);
      const body = chunk.map((id) => `query games/count "p${id}" { where platforms = (${id}); };`).join('\n');
      const res = await igdbRaw('multiquery', body);
      for (const x of res) {
        const id = Number(String(x.name).slice(1));
        if (Number.isInteger(id) && Number.isInteger(x.count)) {
          await pool.query('UPDATE platform_info SET games = $2, updated_at = now() WHERE id = $1', [id, x.count]);
        }
      }
      await new Promise((r) => setTimeout(r, 1200));
    }
  } catch (e) {
    app.log.warn({ err: e.message }, 'platform counts refresh failed');
  }
}

export async function platformRows() {
  const igdb = await loadIgdbPlatforms();
  const info = new Map((await pool.query('SELECT * FROM platform_info')).rows.map((r) => [r.id, r]));
  const items = igdb.filter((p) => p.id !== LEGACY_MOBILE).map((p) => {
    const i = info.get(p.id);
    return {
      id: p.id, name: p.name, short: p.abbreviation || p.name, family: p.platform_family?.name ?? null,
      generation: i?.generation ?? p.generation ?? null, logo: (i?.logo ?? p.platform_logo?.image_id)
        ? `https://images.igdb.com/igdb/image/upload/t_logo_med/${i?.logo ?? p.platform_logo.image_id}.png` : null,
      year: i?.release_year ?? releaseYear(p), games: i?.games ?? null, custom: false,
    };
  });
  const has = (re) => items.some((p) => re.test(`${p.name} ${p.short}`));
  const counts = (await pool.query(
    `SELECT p.id, (SELECT count(*) FROM custom_games cg WHERE cg.platforms @> jsonb_build_array(jsonb_build_object('id', p.id)))::int
            + (SELECT count(*) FROM game_extra_platforms e WHERE e.platform_id = p.id)::int AS n
       FROM platform_info p WHERE p.custom`)).rows;
  const cnt = new Map(counts.map((c) => [c.id, c.n]));
  for (const c of (await pool.query('SELECT * FROM platform_info WHERE custom ORDER BY id')).rows) {
    const re = c.id === 8000001 ? /j2me|java/i : /symbian/i;
    if (has(re)) continue;
    items.push({ id: c.id, name: c.name, short: c.short ?? c.name, family: c.family, generation: null, logo: null,
      year: c.release_year, games: cnt.get(c.id) ?? 0, custom: true });
  }
  return items;
}

app.get('/v1/catalog/platforms', { preHandler: authOptional }, async () => {
  const items = await platformRows();
  const find = (re) => items.find((p) => re.test(`${p.name} ${p.short}`))?.id;
  const resolved = { SWITCH2: find(/switch ?2/i), J2ME: find(/j2me|java/i), SYMBIAN: find(/symbian/i) };
  const known = new Set(items.map((p) => p.id));
  const pinned = PIN_IDS.map((x) => (typeof x === 'string' ? resolved[x] : x)).filter((id) => id && known.has(id));
  return { pinned: [...new Set(pinned)], items };
});

// ---------- user contributions: platforms of a game ----------
const contribLimit = { config: { rateLimit: { max: 20, timeWindow: '1 hour' } } };

app.post('/v1/games/:id/platforms', { preHandler: authenticate, ...contribLimit }, async (req, reply) => {
  const gameId = gameIdOf(req);
  const platformId = Number(req.body?.platformId);
  if (!Number.isInteger(platformId) || platformId <= 0) throw httpError(400, 'invalid_platform');
  const items = await platformRows();
  const plat = items.find((p) => p.id === platformId);
  if (!plat) throw httpError(400, 'invalid_platform');
  const [game] = await gamesByIds([gameId]);
  if (!game) throw httpError(404, 'not_found');
  if (game.platformIds.includes(platformId)) throw httpError(409, 'already_has');
  await pool.query(
    `INSERT INTO game_extra_platforms (game_id, platform_id, platform_name, added_by) VALUES ($1, $2, $3, $4)
     ON CONFLICT DO NOTHING`, [gameId, platformId, plat.name, req.userId]);
  touchActivity(req.userId, req.tz).catch(() => {});
  reply.status(201);
  return { ok: true };
});

app.delete('/v1/games/:id/platforms/:pid', { preHandler: authenticate }, async (req) => {
  const gameId = gameIdOf(req);
  const pid = Number(req.params.pid);
  const r = await pool.query('SELECT added_by FROM game_extra_platforms WHERE game_id = $1 AND platform_id = $2', [gameId, pid]);
  if (!r.rowCount) throw httpError(404, 'not_found');
  if (r.rows[0].added_by !== req.userId && req.role !== 'creator') throw httpError(403, 'forbidden');
  await pool.query('DELETE FROM game_extra_platforms WHERE game_id = $1 AND platform_id = $2', [gameId, pid]);
  return { ok: true };
});

// ---------- user contributions: new games ----------
async function findDuplicates(name, year) {
  const nq = norm(name);
  const probe = { releaseDate: year ? `${year}-01-01` : null };
  const out = [];
  const c = await pool.query('SELECT * FROM custom_games WHERE name_norm = $1', [nq]);
  for (const row of c.rows) {
    const g = mapCustom(row);
    if (yearsClose(probe, g)) out.push(g);
  }
  if (catalogConfigured()) {
    const q = cleanQuery(name);
    const list = await igdbQuery('games', `fields ${GAME_FIELDS}; where name ~ "${q}"; limit 40;`, 3600).catch(() => []);
    for (const g of list.map(mapGame)) if (norm(g.name) === nq && yearsClose(probe, g)) out.push(g);
  }
  return out;
}

function cleanList(v, max, len) {
  if (!Array.isArray(v)) return [];
  return [...new Set(v.map((x) => String(x).trim().slice(0, len)).filter(Boolean))].slice(0, max);
}

async function validateCustom(body) {
  const name = typeof body?.name === 'string' ? body.name.trim() : '';
  if (name.length < 2 || name.length > 120) throw httpError(400, 'invalid_name');
  const year = body.year == null || body.year === '' ? null : Number(body.year);
  if (year !== null && !(Number.isInteger(year) && year >= 1950 && year <= 2100)) throw httpError(400, 'invalid_year');
  const summary = typeof body.summary === 'string' ? body.summary.trim().slice(0, 4000) || null : null;
  let cover = typeof body.coverUrl === 'string' ? body.coverUrl.trim() : '';
  if (cover && !/^https:\/\/[^\s]{4,280}$/.test(cover)) throw httpError(400, 'invalid_cover');
  cover = cover || null;
  const ids = [...new Set((Array.isArray(body.platformIds) ? body.platformIds : []).map(Number).filter(Number.isInteger))].slice(0, 12);
  if (!ids.length) throw httpError(400, 'platform_required');
  const all = await platformRows();
  const plats = ids.map((id) => all.find((p) => p.id === id)).filter(Boolean).map((p) => ({ id: p.id, name: p.name }));
  if (!plats.length) throw httpError(400, 'platform_required');
  return {
    name, year, summary, cover, plats,
    genres: cleanList(body.genres, 6, 40), developers: cleanList(body.developers, 6, 80),
  };
}

async function insertCustom(v, userId) {
  const r = await pool.query(
    `INSERT INTO custom_games (name, name_norm, summary, release_date, cover_url, genres, developers, platforms, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING *`,
    [v.name, norm(v.name), v.summary, v.year ? `${v.year}-01-01` : null, v.cover, v.genres, v.developers,
      JSON.stringify(v.plats), userId]);
  return mapCustom(r.rows[0]);
}

app.post('/v1/games', { preHandler: authenticate, ...contribLimit }, async (req, reply) => {
  const v = await validateCustom(req.body);
  const dupes = await findDuplicates(v.name, v.year);
  if (dupes.length && !(req.role === 'creator' && req.body?.force === true)) {
    throw httpError(409, 'duplicate', { matches: (await withExtras(dupes)).map(publicGame).slice(0, 5) });
  }
  const game = await insertCustom(v, req.userId);
  touchActivity(req.userId, req.tz).catch(() => {});
  reply.status(201);
  return publicGame(game);
});

// Delete a game from the app (creator or moderator). A player-added game is removed for good; a catalog (IGDB)
// game cannot be erased there, so it is hidden everywhere in Svaga Archive and can be brought back.
// Either way it leaves every library, list, comment thread, play time, reminder and collection.
app.get('/v1/admin/games/:id/impact', { preHandler: requireModerator }, async (req) => {
  const id = gameIdOf(req);
  const n = async (sql) => Number((await pool.query(sql, [id])).rows[0].n);
  return {
    libraries: await n('SELECT count(*) AS n FROM user_games WHERE igdb_id = $1'),
    comments: await n('SELECT count(*) AS n FROM game_comments WHERE game_id = $1'),
    lists: await n('SELECT count(*) AS n FROM user_list_items WHERE game_id = $1'),
    collection: await n('SELECT count(*) AS n FROM user_collection WHERE game_id = $1'),
  };
});

app.delete('/v1/admin/games/:id', { preHandler: requireModerator }, async (req) => {
  const id = gameIdOf(req);
  const reason = String(req.body?.reason ?? req.query?.reason ?? '').slice(0, 300) || null;
  const name = (await pool.query(
    'SELECT coalesce((SELECT name FROM game_meta WHERE game_id = $1), (SELECT name FROM custom_games WHERE id = $1)) AS n', [id])).rows[0]?.n ?? null;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    for (const sql of [
      'DELETE FROM user_games WHERE igdb_id = $1',
      'DELETE FROM user_list_items WHERE game_id = $1',
      'DELETE FROM game_comments WHERE game_id = $1',
      'DELETE FROM user_playtime WHERE igdb_id = $1',
      'DELETE FROM user_collection WHERE game_id = $1',
      'DELETE FROM release_follows WHERE game_id = $1',
      'DELETE FROM ru_translations WHERE game_id = $1',
      'DELETE FROM game_extra_platforms WHERE game_id = $1',
    ]) await client.query(sql, [id]);
    if (id >= CUSTOM_ID_BASE) {
      await client.query('DELETE FROM custom_games WHERE id = $1', [id]);
    } else {
      await client.query(
        `INSERT INTO hidden_games (game_id, name, reason, hidden_by) VALUES ($1, $2, $3, $4)
         ON CONFLICT (game_id) DO UPDATE SET reason = EXCLUDED.reason, hidden_by = EXCLUDED.hidden_by, hidden_at = now()`,
        [id, name, reason, req.userId]);
    }
    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
  forgetHidden();
  return { ok: true, restorable: id < CUSTOM_ID_BASE };
});

app.get('/v1/admin/hidden-games', { preHandler: requireModerator }, async () => {
  const r = await pool.query(
    `SELECT h.game_id, h.name, h.reason, h.hidden_at, ${NAME_SQL} AS by_name
       FROM hidden_games h LEFT JOIN users u ON u.id = h.hidden_by ORDER BY h.hidden_at DESC LIMIT 200`);
  return { items: r.rows.map((x) => ({ id: x.game_id, name: x.name, reason: x.reason, at: x.hidden_at, by: x.by_name })) };
});

// bring a hidden catalog game back (libraries and comments that were removed stay removed)
app.delete('/v1/admin/hidden-games/:id', { preHandler: requireModerator }, async (req) => {
  await pool.query('DELETE FROM hidden_games WHERE game_id = $1', [gameIdOf(req)]);
  forgetHidden();
  return { ok: true };
});

// bulk import for the Creator (for example the first Java / Symbian titles): [{name, year, platformIds, ...}]
app.post('/v1/admin/import-games', { preHandler: requireCreator }, async (req) => {
  const list = Array.isArray(req.body?.games) ? req.body.games.slice(0, 500) : [];
  let added = 0;
  const skipped = [];
  for (const raw of list) {
    try {
      const v = await validateCustom(raw);
      if ((await findDuplicates(v.name, v.year)).length) { skipped.push(`${v.name}: duplicate`); continue; }
      await insertCustom(v, req.userId);
      added++;
    } catch (e) {
      skipped.push(`${raw?.name ?? '?'}: ${e.message}`);
    }
  }
  return { added, skipped };
});

// ---------- Java ME / Symbian starter set (data/mobile-seed.json) ----------
// Each game once: new ones are added, ones already in IGDB get our platform, and none comes back after deletion.
export async function applyMobileSeed() {
  let list = [];
  try { list = JSON.parse(readFileSync(new URL('./data/mobile-seed.json', import.meta.url), 'utf8')).games ?? []; } catch { return { added: 0, tagged: 0 }; }
  let added = 0, tagged = 0;
  for (const raw of list) {
    const key = `mobile:${norm(raw.name)}:${raw.year ?? ''}`;
    if ((await pool.query('SELECT 1 FROM seed_applied WHERE key = $1', [key])).rowCount) continue;
    try {
      const v = await validateCustom(raw);
      const dupes = await findDuplicates(v.name, v.year);
      if (dupes.length) {
        for (const d of dupes) {
          for (const p of v.plats) {
            const r = await pool.query(
              `INSERT INTO game_extra_platforms (game_id, platform_id, platform_name, added_by) VALUES ($1, $2, $3, NULL) ON CONFLICT DO NOTHING`,
              [d.id, p.id, p.name]);
            tagged += r.rowCount;
          }
        }
      } else {
        await insertCustom(v, null);
        added++;
      }
      await pool.query('INSERT INTO seed_applied (key) VALUES ($1) ON CONFLICT DO NOTHING', [key]);
    } catch (e) {
      // IGDB unavailable: try again at the next start
      app.log.warn({ err: e.message, game: raw.name }, 'mobile seed skipped');
    }
  }
  if (added || tagged) app.log.info({ added, tagged }, 'mobile starter set applied');
  return { added, tagged };
}

// Fill missing fields only. Existing values, game ID, platforms and all user data stay untouched.
app.put('/v1/admin/catalog/cards/:id', { preHandler: requireCreator }, async (req) => {
  const id = gameIdOf(req);
  if (id < CUSTOM_ID_BASE || id > 2147483647) throw httpError(400, 'not_custom');
  let v;
  try { v = parseQualityFields(req.body); }
  catch (e) { throw httpError(400, e.message); }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const old = (await client.query('SELECT * FROM custom_games WHERE id=$1 FOR UPDATE', [id])).rows[0];
    if (!old) throw httpError(404, 'not_found');
    const r = await client.query(
    `UPDATE custom_games SET
       release_date = COALESCE(release_date, $2::date),
       cover_url = COALESCE(NULLIF(cover_url, ''), $3::text, cover_url),
       summary = COALESCE(NULLIF(summary, ''), $4::text, summary),
       developers = CASE WHEN COALESCE(cardinality(developers), 0) = 0 AND $5::text[] IS NOT NULL THEN $5::text[] ELSE developers END
     WHERE id = $1 AND (
       (release_date IS NULL AND $2::date IS NOT NULL) OR
       (COALESCE(cover_url, '') = '' AND $3::text IS NOT NULL) OR
       (COALESCE(summary, '') = '' AND $4::text IS NOT NULL) OR
       (COALESCE(cardinality(developers), 0) = 0 AND $5::text[] IS NOT NULL)
     ) RETURNING *`,
    [id, v.year, v.coverUrl, v.summary, v.developers]);
    if (!r.rowCount) throw httpError(409, 'catalog_fields_already_filled');
    await recordCardChange(client, {id, actor:req.userId, kind:'fill', before:snapshotCard(old), after:snapshotCard(r.rows[0])});
    await client.query('COMMIT');
    return publicGame(mapCustom(r.rows[0]));
  } catch (e) { await client.query('ROLLBACK'); throw e; }
  finally { client.release(); }
});

// Full editor for local cards only: the form is versioned to avoid stale writes.
app.get('/v1/admin/catalog/cards/:id/editor', { preHandler: requireCreator }, async (req) => {
  const id = gameIdOf(req);
  if (id < CUSTOM_ID_BASE || id > 2147483647) throw httpError(400, 'not_custom');
  const r = await pool.query('SELECT * FROM custom_games WHERE id = $1', [id]);
  if (!r.rowCount) throw httpError(404, 'not_found');
  return { action: cardEditorAction(mapCustom(r.rows[0])) };
});

app.put('/v1/admin/catalog/cards/:id/edit', { preHandler: requireCreator }, async (req) => {
  const id = gameIdOf(req);
  if (id < CUSTOM_ID_BASE || id > 2147483647) throw httpError(400, 'not_custom');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const old = await client.query('SELECT * FROM custom_games WHERE id = $1 FOR UPDATE', [id]);
    if (!old.rowCount) throw httpError(404, 'not_found');
    const row = old.rows[0], current = mapCustom(row);
    let v, platforms = row.platforms;
    try {
      v = parseCardEdit(req.body, current);
      if (!sameCard(v.platformIds,current.platformIds)) {
        const known = (await client.query('SELECT id,name FROM platform_info WHERE id=ANY($1::int[])', [v.platformIds])).rows;
        platforms = resolveEditedPlatforms(v.platformIds, current.platformIds.map((id,i)=>({id,name:current.platforms[i]})), known);
      }
    } catch (e) {
      if (e.message === 'catalog_card_changed') throw httpError(409, e.message);
      if (['invalid_platform','invalid_name','invalid_year','invalid_cover','invalid_catalog_field'].includes(e.message)) throw httpError(400, e.message);
      throw e;
    }
    const next = { name:v.name, name_norm:v.name===row.name ? row.name_norm : norm(v.name),
      release_date:v.releaseDate, cover_url:v.coverUrl, summary:v.summary, genres:v.genres, developers:v.developers, platforms };
    const r = await writeCatalogSnapshot(client,id,next);
    await recordCardChange(client,{id,actor:req.userId,kind:'edit',before:snapshotCard(row),after:snapshotCard(r)});
    await client.query('COMMIT');
    return publicGame(mapCustom(r));
  } catch (e) { await client.query('ROLLBACK'); throw e; }
  finally { client.release(); }
});

async function writeCatalogSnapshot(client,id,v) {
  const r = await client.query(
    `UPDATE custom_games SET name=$2, name_norm=$3, release_date=$4::date, cover_url=$5,
      summary=$6, genres=$7::text[], developers=$8::text[], platforms=$9::jsonb WHERE id=$1 RETURNING *`,
    [id,v.name,v.name_norm,v.release_date,v.cover_url,v.summary,v.genres,v.developers,JSON.stringify(v.platforms)]);
  return r.rows[0];
}

app.post('/v1/admin/catalog/cards/:id/undo', { preHandler:requireCreator }, async req=>{
  const id=gameIdOf(req), changeId=String(req.body?.changeId ?? '');
  if (id<CUSTOM_ID_BASE || id>2147483647 || !/^[1-9]\d{0,18}$/.test(changeId)) throw httpError(400,'invalid_game');
  const client=await pool.connect();
  try {
    await client.query('BEGIN');
    const row=(await client.query('SELECT * FROM custom_games WHERE id=$1 FOR UPDATE',[id])).rows[0];
    if (!row) throw httpError(404,'not_found');
    const last=(await client.query('SELECT * FROM catalog_card_changes WHERE game_id=$1 ORDER BY id DESC LIMIT 1',[id])).rows[0];
    const before=snapshotCard(row);
    let restored;
    try { restored=validateUndo(before,last,changeId); }
    catch (e) { throw httpError(409,e.message); }
    const next=await writeCatalogSnapshot(client,id,restored);
    await recordCardChange(client,{id,actor:req.userId,kind:'undo',before,after:snapshotCard(next),restores:last.id});
    await client.query('COMMIT');
    return publicGame(mapCustom(next));
  } catch(e) { await client.query('ROLLBACK'); throw e; }
  finally { client.release(); }
});

export async function catalogHistoryRows() {
  const r=await pool.query(`SELECT h.*, u.display_name, to_jsonb(c) AS current_card,
    NOT EXISTS (SELECT 1 FROM catalog_card_changes newer WHERE newer.game_id=h.game_id AND newer.id>h.id) AS latest
    FROM catalog_card_changes h LEFT JOIN users u ON h.actor=u.id
    LEFT JOIN custom_games c ON h.game_id=c.id ORDER BY h.id DESC LIMIT 100`);
  return r.rows.map(h=>{
    const fields=changedCardFields(h.before_card,h.after_card).join(', ');
    const canUndo=h.latest && h.current_card && sameCard(snapshotCard(h.current_card),h.after_card);
    return {cells:[h.after_card.name+' #'+h.game_id, ({edit:'Редактирование',fill:'Дополнение',undo:'Откат'})[h.kind]+' · '+(fields||'—'),
      new Date(h.created_at).toISOString().slice(0,16).replace('T',' ')+' UTC',h.display_name||'—'],
      actions:canUndo?[{label:'Отменить изменение', method:'POST',path:'/v1/admin/catalog/cards/'+h.game_id+'/undo',
        body:{changeId:String(h.id)},confirm:'Восстановить предыдущую версию карточки? Изменения: '+fields+'. Операция будет записана в журнал.'}]:[]};
  });
}

export async function recentCatalogEditors() {
  const r = await pool.query(`SELECT c.* FROM custom_games c
    WHERE NOT EXISTS (SELECT 1 FROM hidden_games h WHERE h.game_id = c.id)
    ORDER BY c.id DESC LIMIT 60`);
  return r.rows.map(row => {
    const game = mapCustom(row);
    return { cells: [game.name, game.platforms.join(', '), '#' + game.id], actions: [cardEditorAction(game)] };
  });
}

export async function searchCatalogEditors(query) {
  const page = await readCatalogSearchPage(pool, query);
  return { ...page, rows: page.rows.map(row => {
    const game = mapCustom(row);
    return { cells: [game.name, game.platforms.join(', '), '#' + game.id], actions: [cardEditorAction(game)] };
  }) };
}

/** For the Creator: how complete the cards of a platform are. */
export async function platformQuality(platformId) {
  const rows = (await pool.query(
    `SELECT cg.id, cg.name, cg.release_date, cg.cover_url, cg.summary, cg.developers, cg.genres, cg.platforms FROM custom_games cg
      WHERE cg.platforms @> $1::jsonb OR cg.id IN (SELECT game_id FROM game_extra_platforms WHERE platform_id = $2)
     UNION ALL
     SELECT gm.game_id, gm.name, make_date(gm.release_year, 1, 1), 'igdb', 'igdb', '{igdb}'::text[], '{igdb}'::text[], '[]'::jsonb
       FROM game_meta gm
      WHERE gm.game_id < $3 AND ($2 = ANY(gm.platform_ids) OR gm.game_id IN (SELECT game_id FROM game_extra_platforms WHERE platform_id = $2))`,
    [JSON.stringify([{ id: platformId }]), platformId, CUSTOM_ID_BASE])).rows;
  const miss = (f) => rows.filter(f);
  const noYear = miss((r) => !r.release_date);
  const noCover = miss((r) => !r.cover_url);
  const noText = miss((r) => !r.summary);
  const noDev = miss((r) => !(r.developers ?? []).length);
  const groups = new Map();
  for (const r of rows) {
    const k = norm(r.name);
    groups.set(k, [...(groups.get(k) ?? []), r]);
  }
  const dupes = [...groups.values()].filter((g) => g.length > 1);
  const pick = (list) => list.slice(0, 40).map((r) => ({ id: r.id, name: r.name, custom: r.id >= CUSTOM_ID_BASE, editor: r.id >= CUSTOM_ID_BASE ? cardEditorAction(mapCustom(r)) : null, year: r.release_date ? Number(String(r.release_date instanceof Date ? r.release_date.toISOString() : r.release_date).slice(0, 4)) : null }));
  return {
    total: rows.length, noYear: noYear.length, noCover: noCover.length, noText: noText.length, noDev: noDev.length, dupes: dupes.length,
    lists: { noYear: pick(noYear), noCover: pick(noCover), noText: pick(noText), noDev: pick(noDev), dupes: dupes.slice(0, 20).map((g) => pick(g)) },
  };
}

// ---------- the Creator's queue: games added by players, with likely duplicates ----------
/** A looser key than norm(): no articles, punctuation or roman/arabic numeral differences. */
const dupKey = (s) => norm(s).replace(/^(the|a|an) /, '').replace(/[^a-z0-9а-яё]+/g, '')
  .replace(/ii$/, '2').replace(/iii$/, '3').replace(/iv$/, '4');

function dupReasons(a, b) {
  const why = [];
  if (dupKey(a.name) === dupKey(b.name)) why.push('name');
  else return null;
  const pa = new Set((a.platforms ?? []).map((x) => norm(x)));
  if ((b.platforms ?? []).some((x) => pa.has(norm(x)))) why.push('platform');
  const ya = a.releaseDate ? Number(String(a.releaseDate).slice(0, 4)) : null;
  const yb = b.releaseDate ? Number(String(b.releaseDate).slice(0, 4)) : null;
  if (ya && yb && Math.abs(ya - yb) <= 1) why.push('year');
  return why;
}

app.get('/v1/admin/user-games', { preHandler: requireCreator }, async (req) => {
  const all = req.query?.all === '1';
  const r = await pool.query(
    `SELECT c.*, ${NAME_SQL} AS by_name,
            (SELECT count(*) FROM user_games ug WHERE ug.igdb_id = c.id)::int AS in_libraries
       FROM custom_games c LEFT JOIN users u ON u.id = c.created_by
      WHERE c.created_by IS NOT NULL AND (c.source IS NULL) ${all ? '' : 'AND c.reviewed_at IS NULL'}
      ORDER BY c.created_at DESC LIMIT 100`);
  const everyCustom = (await pool.query('SELECT * FROM custom_games')).rows.map(mapCustom);
  const items = [];
  for (const row of r.rows) {
    const g = mapCustom(row);
    const cands = [];
    for (const o of everyCustom) {
      if (o.id === g.id) continue;
      const why = dupReasons(g, o);
      if (why) cands.push({ id: o.id, name: o.name, year: o.releaseDate ? Number(String(o.releaseDate).slice(0, 4)) : null, platforms: o.platforms, source: 'custom', why });
    }
    if (catalogConfigured()) {
      const list = await igdbQuery('games', `fields ${GAME_FIELDS}; search "${cleanQuery(g.name)}"; limit 20;`, 3600).catch(() => []);
      for (const o of list.map(mapGame)) {
        const why = dupReasons(g, o);
        if (why) cands.push({ id: o.id, name: o.name, year: o.releaseDate ? Number(String(o.releaseDate).slice(0, 4)) : null, platforms: o.platforms, source: 'igdb', why });
      }
    }
    cands.sort((a, b) => b.why.length - a.why.length);
    items.push({
      game: publicGame(g), addedBy: row.by_name, addedById: row.created_by, createdAt: row.created_at, reviewed: !!row.reviewed_at,
      inLibraries: row.in_libraries, duplicates: cands.slice(0, 8), suspect: cands.length > 0,
    });
  }
  items.sort((a, b) => Number(b.suspect) - Number(a.suspect));
  return { items };
});

app.post('/v1/admin/user-games/:id/keep', { preHandler: requireCreator }, async (req) => {
  const id = gameIdOf(req);
  if (id < CUSTOM_ID_BASE) throw httpError(400, 'not_custom');
  await pool.query('UPDATE custom_games SET reviewed_at = now() WHERE id = $1', [id]);
  return { ok: true };
});

/** Merge a verified duplicate only when no user records or unsupported references would be lost. */
async function mergeUserGame(req, preview) {
  const id = gameIdOf(req);
  const into = Number(req.body?.intoId);
  if (id < CUSTOM_ID_BASE || id > 2147483647) throw httpError(400, 'not_custom');
  if (!Number.isInteger(into) || into <= 0 || into > 2147483647 || into === id) throw httpError(400, 'invalid_target');
  // Check IGDB before entering the transaction. Never accept an arbitrary target ID.
  const target = into < CUSTOM_ID_BASE ? (await gamesByIds([into]))[0] : null;
  if (into < CUSTOM_ID_BASE && !target) throw httpError(404, 'not_found');
  const client = await pool.connect();
  try {
    await client.query(preview ? 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY' : 'BEGIN');
    if (!preview) {
      await client.query("SET LOCAL lock_timeout = '3s'");
      // Prevent a concurrent write between the checks and the ID migration.
      await client.query('LOCK TABLE ' + LOCK_TABLES.join(', ') + ' IN SHARE ROW EXCLUSIVE MODE');
    }
    const sourceRow = (await client.query('SELECT * FROM custom_games WHERE id = $1', [id])).rows[0];
    if (!sourceRow) throw httpError(404, 'not_found');
    const targetRow = into >= CUSTOM_ID_BASE ? (await client.query('SELECT * FROM custom_games WHERE id = $1', [into])).rows[0] : null;
    const targetGame = targetRow ? mapCustom(targetRow) : target;
    if (!targetGame || (await client.query('SELECT 1 FROM hidden_games WHERE game_id=$1', [into])).rowCount) throw httpError(404, 'not_found');
    const block = mergeCardBlock(mapCustom(sourceRow), targetGame, !!(sourceRow.source || sourceRow.ext_id))
      || await mergeReferenceBlock(client, id, into);
    if (preview) {
      const result = await mergePreview(client,id,into,mapCustom(sourceRow),targetGame,block);
      await client.query('COMMIT');
      return result;
    }
    if (block) throw httpError(409, block);
    // No DELETE of player records: a uniqueness conflict rolls back every update.
    for (const [table, key] of MOVABLE) {
      await client.query(`UPDATE ${table} SET ${key}=$2 WHERE ${key}=$1`, [id, into]);
    }
    await client.query('DELETE FROM custom_games WHERE id = $1', [id]);
    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
  return { ok: true };
}
// A dedicated read-only route fails closed (404) on older servers. Keep legacy previews safe on this server.
app.post('/v1/admin/user-games/:id/merge-preview', { preHandler: requireCreator }, req => mergeUserGame(req, true));
app.post('/v1/admin/user-games/:id/merge', { preHandler: requireCreator }, req => mergeUserGame(req, req.body?.preview === true));

// ---------- user contributions: Russian translations of games (fan translations) ----------
app.get('/v1/games/:id/ru-translations', { preHandler: authOptional }, async (req) => {
  const gameId = gameIdOf(req);
  const r = await pool.query(
    `SELECT t.*, ${NAME_SQL} AS by_name FROM ru_translations t LEFT JOIN users u ON u.id = t.added_by
      WHERE t.game_id = $1 ORDER BY t.svaga DESC, t.created_at`, [gameId]);
  return {
    items: r.rows.map((t) => ({
      id: Number(t.id), studio: t.studio, platform: t.platform_name, version: t.version, url: t.url, svaga: t.svaga,
      addedBy: t.by_name, mine: t.added_by === req.userId, createdAt: t.created_at,
    })),
  };
});

app.post('/v1/games/:id/ru-translations', { preHandler: authenticate, ...contribLimit }, async (req, reply) => {
  const gameId = gameIdOf(req);
  const b = req.body ?? {};
  const studio = typeof b.studio === 'string' ? b.studio.trim() : '';
  if (studio.length < 2 || studio.length > 80) throw httpError(400, 'invalid_studio');
  const platform = typeof b.platform === 'string' ? b.platform.trim().slice(0, 40) || null : null;
  const version = typeof b.version === 'string' ? b.version.trim().slice(0, 30) || null : null;
  let url = typeof b.url === 'string' ? b.url.trim() : '';
  if (url && !/^https?:\/\/[^\s]{4,280}$/.test(url)) throw httpError(400, 'invalid_url');
  url = url || null;
  const isSvaga = /svaga/i.test(studio);
  if (isSvaga && req.role !== 'creator') throw httpError(400, 'reserved_name');
  const count = (await pool.query('SELECT count(*)::int AS n FROM ru_translations WHERE game_id = $1', [gameId])).rows[0].n;
  if (count >= 20) throw httpError(400, 'too_many');
  const r = await pool.query(
    `INSERT INTO ru_translations (game_id, studio, platform_name, version, url, svaga, added_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`, [gameId, studio, platform, version, url, isSvaga, req.userId]);
  touchActivity(req.userId, req.tz).catch(() => {});
  reply.status(201);
  return { id: Number(r.rows[0].id) };
});

app.delete('/v1/ru-translations/:id', { preHandler: authenticate }, async (req) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) throw httpError(400, 'invalid_id');
  const r = await pool.query('SELECT added_by FROM ru_translations WHERE id = $1', [id]);
  if (!r.rowCount) throw httpError(404, 'not_found');
  if (r.rows[0].added_by !== req.userId && req.role !== 'creator') throw httpError(403, 'forbidden');
  await pool.query('DELETE FROM ru_translations WHERE id = $1', [id]);
  return { ok: true };
});

export { UUID_RE, readFileSync, translateText };
