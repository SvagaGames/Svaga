// Public web profile: https://<server>/u/<link> opens in any browser, no app needed.
// Off by default: the player turns it on in the app and gets a random link (it can be replaced, which
// kills the old one). The page never shows the account id or e-mail; the library part follows
// "library_public". The HTML is built here, without scripts, and kept for 10 minutes.
import crypto from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { app, pool, env, authenticate, httpError, NAME_SQL } from './core.js';
import { gamesByIds } from './catalog.js';
import { pointsOf } from './achievements.js';
import { yearOf } from './year.js';

const DOWNLOAD = 'https://svagagames.github.io/svaga-archive/';
const SLUG_RE = /^[A-Za-z0-9]{10}$/;
const newSlug = () => {
  const abc = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
  return Array.from(crypto.randomBytes(10), (b) => abc[b % abc.length]).join('');
};

const pageCache = new Map();
const forget = (slug) => { if (slug) for (const l of ['ru', 'en']) pageCache.delete(`${slug}:${l}`); };

// ---------- settings in the app ----------
async function webState(userId) {
  const r = (await pool.query('SELECT web_public, web_slug FROM users WHERE id = $1', [userId])).rows[0];
  return { enabled: Boolean(r?.web_public && r?.web_slug), slug: r?.web_slug ?? null };
}

app.get('/v1/me/web', { preHandler: authenticate }, async (req) => webState(req.userId));

app.put('/v1/me/web', { preHandler: authenticate }, async (req) => {
  const on = req.body?.enabled === true;
  const cur = await webState(req.userId);
  let slug = cur.slug;
  if (on && !slug) {
    for (let i = 0; i < 5 && !slug; i++) {
      const s = newSlug();
      const r = await pool.query('UPDATE users SET web_slug = $2 WHERE id = $1 AND NOT EXISTS (SELECT 1 FROM users WHERE web_slug = $2)', [req.userId, s]);
      if (r.rowCount) slug = s;
    }
    if (!slug) throw httpError(500, 'no_slug');
  }
  await pool.query('UPDATE users SET web_public = $2 WHERE id = $1', [req.userId, on]);
  forget(slug);
  return webState(req.userId);
});

// a new link: the old one stops working at once
app.post('/v1/me/web/new-link', { preHandler: authenticate }, async (req) => {
  const cur = await webState(req.userId);
  for (let i = 0; i < 5; i++) {
    const s = newSlug();
    const r = await pool.query('UPDATE users SET web_slug = $2 WHERE id = $1 AND NOT EXISTS (SELECT 1 FROM users WHERE web_slug = $2)', [req.userId, s]);
    if (r.rowCount) { forget(cur.slug); return webState(req.userId); }
  }
  throw httpError(500, 'no_slug');
});

// ---------- the page ----------
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmt = (n) => Number(n ?? 0).toLocaleString('ru-RU').replace(/ /g, ' ');

const T = {
  ru: {
    level: 'Уровень', sp: 'SP', ach: 'достижений', since: 'В Svaga Archive с', library: 'игр в библиотеке', completed: 'пройдено',
    playing: 'играет сейчас', hours: 'часов в играх', avg: 'средняя оценка', nowPlaying: 'Сейчас играет', favorites: 'Любимые игры',
    best: 'Лучшие оценки', recent: 'Недавно пройдены', platforms: 'Платформы', year: 'Итоги года', yearCompleted: 'пройдено в этом году',
    yearHours: 'часов за год', lists: 'Списки игр', listGames: 'игр', closed: 'Библиотека этого игрока скрыта.',
    cta: 'Веди свою библиотеку игр, получай достижения и сравнивай прохождения с друзьями.', ctaBtn: 'Скачать Svaga Archive',
    hidden: 'Профиль скрыт или ссылка больше не работает.', made: 'Страница игрока Svaga Archive', title: (n) => `${n} — Svaga Archive`,
    desc: (n, c, h) => `${n}: пройдено игр — ${c}${h ? `, ${h} ч в играх` : ''}. Профиль в Svaga Archive.`,
  },
  en: {
    level: 'Level', sp: 'SP', ach: 'achievements', since: 'In Svaga Archive since', library: 'games in library', completed: 'completed',
    playing: 'playing now', hours: 'hours played', avg: 'average rating', nowPlaying: 'Playing now', favorites: 'Favourite games',
    best: 'Top rated', recent: 'Recently completed', platforms: 'Platforms', year: 'This year', yearCompleted: 'completed this year',
    yearHours: 'hours this year', lists: 'Game lists', listGames: 'games', closed: 'This player keeps the library private.',
    cta: 'Keep your game library, earn achievements and compare with friends.', ctaBtn: 'Get Svaga Archive',
    hidden: 'This profile is hidden or the link no longer works.', made: 'A Svaga Archive player page', title: (n) => `${n} — Svaga Archive`,
    desc: (n, c, h) => `${n}: ${c} games completed${h ? `, ${h} h played` : ''}. Svaga Archive profile.`,
  },
};

const CSS = `
*{box-sizing:border-box}body{margin:0;background:#0E1016;color:#F3F5F9;font:16px/1.45 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
a{color:#3EE0FF;text-decoration:none}.wrap{max-width:920px;margin:0 auto;padding:20px 16px 48px}
.hero{display:flex;gap:18px;align-items:center;padding:22px;border-radius:24px;background:linear-gradient(135deg,rgba(62,224,255,.22),rgba(185,139,255,.16) 55%,#14171F);border:1px solid rgba(62,224,255,.35)}
.av{width:96px;height:96px;border-radius:50%;object-fit:cover;flex:none;border:3px solid #3EE0FF;background:#1C2029;display:flex;align-items:center;justify-content:center;font-size:40px;font-weight:800;color:#3EE0FF}
h1{margin:0;font-size:28px;line-height:1.15;word-break:break-word}.sub{color:#9AA3B5;font-size:14px;margin-top:6px}
.pill{display:inline-block;margin:8px 8px 0 0;padding:4px 12px;border-radius:999px;background:#1C2029;font-size:14px;font-weight:700}
.pill b{color:#FFC24A}.tiles{display:grid;grid-template-columns:repeat(auto-fit,minmax(130px,1fr));gap:10px;margin-top:14px}
.tile{background:#14171F;border:1px solid #232836;border-radius:18px;padding:14px}.tile .v{font-size:26px;font-weight:800}.tile .l{color:#9AA3B5;font-size:13px}
h2{font-size:19px;margin:28px 0 12px}.row{display:grid;grid-template-columns:repeat(auto-fill,minmax(108px,1fr));gap:12px}
.g{display:block;color:#F3F5F9}.g .c{aspect-ratio:3/4;border-radius:12px;background:#1C2029 center/cover no-repeat;position:relative;overflow:hidden}
.g .n{font-size:13px;margin-top:6px;line-height:1.25;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
.g .r{position:absolute;right:6px;top:6px;background:rgba(14,16,22,.85);color:#FFC24A;font-size:12px;font-weight:800;padding:2px 7px;border-radius:8px}
.bars{display:flex;flex-direction:column;gap:8px}.bar .t{display:flex;justify-content:space-between;font-size:14px}.bar .t span{color:#9AA3B5}
.bar .b{height:8px;border-radius:4px;background:#1C2029;margin-top:4px;overflow:hidden}.bar .b i{display:block;height:100%;background:#3EE0FF;border-radius:4px}
.list{background:#14171F;border:1px solid #232836;border-radius:16px;padding:14px;margin-bottom:10px}.list .d{color:#9AA3B5;font-size:14px}
.note{color:#9AA3B5;padding:16px;background:#14171F;border-radius:16px}
.cta{margin-top:36px;padding:22px;border-radius:22px;background:#14171F;border:1px solid #232836;text-align:center}
.btn{display:inline-block;margin-top:12px;padding:12px 22px;border-radius:14px;background:#3EE0FF;color:#0E1016;font-weight:800}
.foot{text-align:center;color:#5C6476;font-size:12px;margin-top:20px}
@media(max-width:520px){.hero{flex-direction:column;text-align:center}h1{font-size:24px}}`;

function page(lang, { title, desc, image, url, body }) {
  return `<!DOCTYPE html><html lang="${lang}"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title>
<meta name="description" content="${esc(desc)}"><meta property="og:type" content="profile">
<meta property="og:title" content="${esc(title)}"><meta property="og:description" content="${esc(desc)}">
${image ? `<meta property="og:image" content="${esc(image)}">` : ''}${url ? `<meta property="og:url" content="${esc(url)}">` : ''}
<meta property="og:site_name" content="Svaga Archive"><meta name="twitter:card" content="summary">
<meta name="theme-color" content="#0E1016"><style>${CSS}</style></head><body><div class="wrap">${body}</div></body></html>`;
}

// a fixed address: the Host header comes from the visitor and must not end up in cached pages
const publicBase = () => process.env.PUBLIC_URL || 'https://103-114-43-66.sslip.io:8443';

function gameCard(g, rating) {
  const cover = g.cover ? ` style="background-image:url('${esc(g.cover)}')"` : '';
  const r = rating != null ? `<span class="r">★ ${rating}</span>` : '';
  return `<div class="g"><div class="c"${cover}>${r}</div><div class="n">${esc(g.name)}</div></div>`;
}

async function build(req, slug, lang) {
  const t = T[lang];
  const u = (await pool.query(
    `SELECT u.id, ${NAME_SQL} AS name, u.avatar_at, u.created_at, u.library_public
       FROM users u WHERE u.web_slug = $1 AND u.web_public AND u.banned_at IS NULL`, [slug])).rows[0];
  if (!u) return null;
  const base = publicBase(req);
  const url = `${base}/u/${slug}`;
  const pts = await pointsOf(u.id);
  const ach = (await pool.query('SELECT count(DISTINCT code)::int AS n FROM achievement_events WHERE user_id = $1', [u.id])).rows[0].n;
  const c = (await pool.query(`SELECT
      count(*) FILTER (WHERE status IS NOT NULL AND status <> 'wont_play')::int AS lib,
      count(*) FILTER (WHERE status = 'completed')::int AS done,
      count(*) FILTER (WHERE status = 'playing')::int AS playing,
      round(avg(rating) FILTER (WHERE rating IS NOT NULL), 1)::float AS avg
    FROM user_games WHERE user_id = $1`, [u.id])).rows[0];
  const secs = Number((await pool.query('SELECT coalesce(sum(seconds), 0)::bigint AS s FROM user_playtime WHERE user_id = $1', [u.id])).rows[0].s);
  const hours = Math.floor(secs / 3600);
  const cd = new Date(u.created_at);
  const RU_MONTHS = ['января', 'февраля', 'марта', 'апреля', 'мая', 'июня', 'июля', 'августа', 'сентября', 'октября', 'ноября', 'декабря'];
  const since = lang === 'ru' ? `${RU_MONTHS[cd.getMonth()]} ${cd.getFullYear()}` : cd.toLocaleDateString('en-GB', { month: 'long', year: 'numeric' });
  const avatar = u.avatar_at ? `${base}/u/${slug}/avatar?v=${Math.floor(new Date(u.avatar_at).getTime() / 1000)}` : null;
  const initial = esc(String(u.name).trim().charAt(0).toUpperCase() || 'S');

  let body = `<div class="hero">${avatar ? `<img class="av" src="${esc(avatar)}" alt="">` : `<div class="av">${initial}</div>`}
  <div><h1>${esc(u.name)}</h1><div class="sub">${t.since} ${esc(since)}</div>
  <span class="pill">${t.level} <b>${pts.level}</b></span><span class="pill"><b>${fmt(pts.sp)}</b> ${t.sp}</span><span class="pill"><b>${fmt(ach)}</b> ${t.ach}</span></div></div>
  <div class="tiles"><div class="tile"><div class="v">${fmt(c.lib)}</div><div class="l">${t.library}</div></div>
  <div class="tile"><div class="v">${fmt(c.done)}</div><div class="l">${t.completed}</div></div>
  <div class="tile"><div class="v">${fmt(c.playing)}</div><div class="l">${t.playing}</div></div>
  ${hours ? `<div class="tile"><div class="v">${fmt(hours)}</div><div class="l">${t.hours}</div></div>` : ''}
  ${c.avg ? `<div class="tile"><div class="v">★ ${String(c.avg).replace('.', lang === 'ru' ? ',' : '.')}</div><div class="l">${t.avg}</div></div>` : ''}</div>`;

  if (!u.library_public) {
    body += `<h2>&nbsp;</h2><div class="note">${t.closed}</div>`;
  } else {
    const q = (where, order, limit) => pool.query(
      `SELECT igdb_id AS id, rating FROM user_games WHERE user_id = $1 AND ${where} ORDER BY ${order} LIMIT ${limit}`, [u.id]).then((r) => r.rows);
    const [playing, favs, best, recent] = await Promise.all([
      q(`status = 'playing'`, 'updated_at DESC', 12),
      q('favorite', 'updated_at DESC', 12),
      q('rating IS NOT NULL', 'rating DESC, updated_at DESC', 12),
      q(`status = 'completed'`, 'completed_at DESC NULLS LAST', 12),
    ]);
    const ids = [...new Set([...playing, ...favs, ...best, ...recent].map((x) => x.id))];
    const games = new Map();
    for (let i = 0; i < ids.length; i += 50) {
      try { (await gamesByIds(ids.slice(i, i + 50))).forEach((g) => games.set(g.id, g)); } catch { /* names from game_meta below */ }
    }
    const missing = ids.filter((i) => !games.has(i));
    if (missing.length) {
      (await pool.query(`SELECT game_id AS id, name FROM game_meta WHERE game_id = ANY($1)
                         UNION ALL SELECT id, name FROM custom_games WHERE id = ANY($1)`, [missing])).rows
        .forEach((r) => games.set(r.id, { id: r.id, name: r.name, cover: null }));
    }
    const shelf = (title, rows, withRating) => {
      const cards = rows.map((x) => games.get(x.id) && gameCard(games.get(x.id), withRating ? x.rating : null)).filter(Boolean);
      return cards.length ? `<h2>${title}</h2><div class="row">${cards.join('')}</div>` : '';
    };
    body += shelf(t.nowPlaying, playing, false) + shelf(t.favorites, favs, false) + shelf(t.best, best, true) + shelf(t.recent, recent, true);

    // platforms the player completed games on
    const plat = new Map();
    for (const r of (await pool.query(`SELECT completed_on FROM user_games WHERE user_id = $1 AND status = 'completed' AND completed_on IS NOT NULL`, [u.id])).rows) {
      for (const p of String(r.completed_on).split('\n').map((x) => x.trim()).filter(Boolean)) plat.set(p, (plat.get(p) ?? 0) + 1);
    }
    const top = [...plat.entries()].sort((a, b) => b[1] - a[1]).slice(0, 6);
    if (top.length) {
      const max = top[0][1];
      body += `<h2>${t.platforms}</h2><div class="bars">${top.map(([n, k]) =>
        `<div class="bar"><div class="t">${esc(n)}<span>${k}</span></div><div class="b"><i style="width:${Math.max(4, Math.round((k / max) * 100))}%"></i></div></div>`).join('')}</div>`;
    }

    // this year
    try {
      const y = await yearOf(u.id, new Date().getFullYear());
      if (y.completed || y.seconds) {
        body += `<h2>${t.year} ${y.year}</h2><div class="tiles">
          <div class="tile"><div class="v">${fmt(y.completed)}</div><div class="l">${t.yearCompleted}</div></div>
          ${y.seconds >= 3600 ? `<div class="tile"><div class="v">${fmt(Math.floor(y.seconds / 3600))}</div><div class="l">${t.yearHours}</div></div>` : ''}</div>`;
      }
    } catch { /* the page works without it */ }

    // public lists
    const lists = (await pool.query(
      `SELECT l.id, l.title, l.description, (SELECT count(*) FROM user_list_items i WHERE i.list_id = l.id)::int AS n
         FROM user_lists l WHERE l.user_id = $1 AND l.public ORDER BY l.updated_at DESC LIMIT 6`, [u.id])).rows;
    if (lists.length) {
      body += `<h2>${t.lists}</h2>${lists.map((l) => `<div class="list"><a href="/l/${Number(l.id)}"><b>${esc(l.title)}</b></a> <span class="d">· ${l.n} ${t.listGames}</span>${l.description ? `<div class="d">${esc(l.description)}</div>` : ''}</div>`).join('')}`;
    }
  }
  body += `<div class="cta">${t.cta}<br><a class="btn" href="${DOWNLOAD}">${t.ctaBtn}</a></div><div class="foot">${t.made}</div>`;
  return page(lang, { title: t.title(u.name), desc: t.desc(u.name, c.done, hours), image: avatar, url, body });
}

const langOf = (req) => (/^(ru|uk|be|kk)/i.test(String(req.headers['accept-language'] ?? 'ru')) ? 'ru' : 'en');

app.get('/u/:slug', { config: { rateLimit: { max: 60, timeWindow: '1 minute' } } }, async (req, reply) => {
  const slug = String(req.params.slug);
  const lang = langOf(req);
  reply.type('text/html; charset=utf-8')
    .header('Content-Security-Policy', "default-src 'none'; img-src https: data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'")
    .header('X-Content-Type-Options', 'nosniff').header('Referrer-Policy', 'no-referrer');
  const key = `${slug}:${lang}`;
  const hit = pageCache.get(key);
  if (hit && Date.now() - hit.at < 10 * 60 * 1000) return hit.html;
  const html = SLUG_RE.test(slug) ? await build(req, slug, lang) : null;
  if (!html) {
    reply.code(404);
    return page(lang, { title: 'Svaga Archive', desc: T[lang].hidden, body: `<div class="note">${T[lang].hidden}</div><div class="cta">${T[lang].cta}<br><a class="btn" href="${DOWNLOAD}">${T[lang].ctaBtn}</a></div>` });
  }
  pageCache.set(key, { html, at: Date.now() });
  if (pageCache.size > 2000) pageCache.delete(pageCache.keys().next().value);
  return html;
});

app.get('/u/:slug/avatar', { config: { rateLimit: { max: 120, timeWindow: '1 minute' } } }, async (req, reply) => {
  const slug = String(req.params.slug);
  if (!SLUG_RE.test(slug)) throw httpError(404, 'not_found');
  const u = (await pool.query('SELECT id FROM users WHERE web_slug = $1 AND web_public AND banned_at IS NULL', [slug])).rows[0];
  if (!u) throw httpError(404, 'not_found');
  let buf;
  try { buf = await readFile(join(env.AVATAR_DIR, `${u.id}.jpg`)); } catch { throw httpError(404, 'not_found'); }
  reply.header('Cache-Control', 'public, max-age=86400').type('image/jpeg');
  return buf;
});


// ---------- a public game list as a page: https://<server>/l/<id> ----------
const APP_WEB = 'https://svagagames.github.io/svaga-archive/app/';
const LT = {
  ru: { by: 'Подборка игрока', games: 'игр', likes: 'нравится', open: 'Открыть в Svaga Archive', none: 'Подборка скрыта или удалена.', empty: 'В подборке пока нет игр.', made: 'Подборка игр Svaga Archive' },
  en: { by: 'A list by', games: 'games', likes: 'likes', open: 'Open in Svaga Archive', none: 'This list is private or removed.', empty: 'No games in this list yet.', made: 'A Svaga Archive game list' },
};

async function buildList(id, lang) {
  const t = T[lang]; const l = LT[lang];
  const x = (await pool.query(
    `SELECT l.id, l.title, l.description, ${NAME_SQL} AS owner,
            (SELECT count(*) FROM list_likes k WHERE k.list_id = l.id)::int AS likes
       FROM user_lists l JOIN users u ON u.id = l.user_id AND u.banned_at IS NULL WHERE l.id = $1 AND l.public`, [id])).rows[0];
  if (!x) return null;
  const items = (await pool.query(
    'SELECT game_id AS id, note FROM user_list_items WHERE list_id = $1 ORDER BY position, added_at LIMIT 200', [id])).rows;
  const ids = items.map((i) => i.id);
  const games = new Map();
  for (let i = 0; i < ids.length; i += 50) {
    try { (await gamesByIds(ids.slice(i, i + 50))).forEach((g) => games.set(g.id, g)); } catch { /* names below */ }
  }
  const missing = ids.filter((i) => !games.has(i));
  if (missing.length) {
    (await pool.query(`SELECT game_id AS id, name FROM game_meta WHERE game_id = ANY($1)
                       UNION ALL SELECT id, name FROM custom_games WHERE id = ANY($1)`, [missing])).rows
      .forEach((r) => games.set(r.id, { id: r.id, name: r.name, cover: null }));
  }
  const cards = items.map((i) => games.get(i.id) && gameCard(games.get(i.id), null)).filter(Boolean);
  const first = items.map((i) => games.get(i.id)?.cover).find(Boolean);
  const body = `<div class="hero" style="display:block"><div class="sub">${l.by} ${esc(x.owner)}</div><h1>${esc(x.title)}</h1>
    ${x.description ? `<div class="sub" style="font-size:16px;color:#C9D0DC">${esc(x.description)}</div>` : ''}
    <span class="pill"><b>${fmt(items.length)}</b> ${l.games}</span><span class="pill"><b>${fmt(x.likes)}</b> ${l.likes}</span>
    <div><a class="btn" href="${APP_WEB}#/list/${x.id}">${l.open}</a></div></div>
    ${cards.length ? `<h2>&nbsp;</h2><div class="row">${cards.join('')}</div>` : `<h2>&nbsp;</h2><div class="note">${l.empty}</div>`}
    <div class="cta">${t.cta}<br><a class="btn" href="${DOWNLOAD}">${t.ctaBtn}</a></div><div class="foot">${l.made}</div>`;
  const names = items.slice(0, 5).map((i) => games.get(i.id)?.name).filter(Boolean).join(', ');
  return page(lang, { title: `${x.title} — Svaga Archive`, desc: `${l.by} ${x.owner}: ${names}${items.length > 5 ? '…' : ''}`, image: first, url: `${publicBase()}/l/${x.id}`, body });
}

app.get('/l/:id', { config: { rateLimit: { max: 60, timeWindow: '1 minute' } } }, async (req, reply) => {
  const id = Number(req.params.id);
  const lang = langOf(req);
  reply.type('text/html; charset=utf-8')
    .header('Content-Security-Policy', "default-src 'none'; img-src https: data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'")
    .header('Referrer-Policy', 'no-referrer');
  const key = `list:${id}:${lang}`;
  const hit = pageCache.get(key);
  if (hit && Date.now() - hit.at < 5 * 60 * 1000) return hit.html;
  const html = Number.isSafeInteger(id) && id > 0 ? await buildList(id, lang) : null;
  if (!html) {
    reply.code(404);
    return page(lang, { title: 'Svaga Archive', desc: LT[lang].none, body: `<div class="note">${LT[lang].none}</div><div class="cta">${T[lang].cta}<br><a class="btn" href="${DOWNLOAD}">${T[lang].ctaBtn}</a></div>` });
  }
  pageCache.set(key, { html, at: Date.now() });
  if (pageCache.size > 2000) pageCache.delete(pageCache.keys().next().value);
  return html;
});

/** The share link of a list: only for public lists. */
app.get('/v1/lists/:id/share', async (req) => {
  const id = Number(req.params.id);
  if (!Number.isSafeInteger(id) || id <= 0) throw httpError(404, 'not_found');
  const r = await pool.query('SELECT public FROM user_lists WHERE id = $1', [id]);
  if (!r.rowCount) throw httpError(404, 'not_found');
  return { public: r.rows[0].public, url: `${publicBase()}/l/${id}` };
});

// ---------- a Journal publication as a page: https://<server>/j/<id> (to share outside the apps) ----------
const JT = {
  ru: { issue: '№', cats: { news: 'Новости', history: 'История', review: 'Обзоры', research: 'Исследования', analytics: 'Аналитика', series: 'Серии', platforms: 'Платформы', studio: 'Svaga Games' },
    part: 'Часть', open: 'Открыть в Svaga Archive', none: 'Публикация удалена.', made: 'Журнал Svaga Archive' },
  en: { issue: 'No.', cats: { news: 'News', history: 'History', review: 'Reviews', research: 'Research', analytics: 'Analytics', series: 'Series', platforms: 'Platforms', studio: 'Svaga Games' },
    part: 'Part', open: 'Open in Svaga Archive', none: 'This publication was removed.', made: 'The Svaga Archive Journal' },
};

async function buildJournal(id, lang) {
  const t = T[lang]; const j = JT[lang];
  const x = (await pool.query(
    `SELECT n.*, (SELECT ${NAME_SQL} FROM users u WHERE u.id = n.author) AS author_name FROM news n WHERE n.id = $1`, [id])).rows[0];
  if (!x) return null;
  const no = x.issue_no != null ? `${j.issue} ${String(x.issue_no).padStart(3, '0')}` : '';
  const line = [no, j.cats[x.category || 'news'] || '', x.parts_title ? `${x.parts_title}${x.part_no ? ` · ${j.part} ${x.part_no}` : ''}` : ''].filter(Boolean).join(' · ');
  const date = new Date(x.created_at).toLocaleDateString(lang === 'ru' ? 'ru-RU' : 'en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Europe/Moscow' });
  const img = x.image_url && /^https:\/\//.test(x.image_url) ? x.image_url : null;
  const paras = String(x.body).split(/\n{2,}/).map((p) => `<p style="font-size:17px;line-height:1.6;color:#DDE3EC">${esc(p).replace(/\n/g, '<br>')}</p>`).join('');
  const body = `<div class="sub">${esc(line)}</div><h1 style="margin-top:6px">${esc(x.title)}</h1>
    <div class="sub">${esc([x.author_name, date].filter(Boolean).join(' · '))}</div>
    ${img ? `<a href="${esc(img)}"><img src="${esc(img)}" alt="" style="width:100%;border-radius:16px;margin:16px 0;display:block"></a>` : ''}
    ${paras}
    <div><a class="btn" href="${APP_WEB}#/news">${j.open}</a></div>
    <div class="cta">${t.cta}<br><a class="btn" href="${DOWNLOAD}">${t.ctaBtn}</a></div><div class="foot">${j.made}</div>`;
  const desc = String(x.body).replace(/\s+/g, ' ').slice(0, 180);
  return page(lang, { title: `${no ? `${no} — ` : ''}${x.title}`, desc, image: img, url: `${publicBase()}/j/${x.id}`, body });
}

app.get('/j/:id', { config: { rateLimit: { max: 60, timeWindow: '1 minute' } } }, async (req, reply) => {
  const id = Number(req.params.id);
  const lang = langOf(req);
  reply.type('text/html; charset=utf-8')
    .header('Content-Security-Policy', "default-src 'none'; img-src https: data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'")
    .header('Referrer-Policy', 'no-referrer');
  const key = `journal:${id}:${lang}`;
  const hit = pageCache.get(key);
  if (hit && Date.now() - hit.at < 2 * 60 * 1000) return hit.html;
  const html = Number.isSafeInteger(id) && id > 0 ? await buildJournal(id, lang) : null;
  if (!html) {
    reply.code(404);
    return page(lang, { title: 'Svaga Archive', desc: JT[lang].none, body: `<div class="note">${JT[lang].none}</div>` });
  }
  pageCache.set(key, { html, at: Date.now() });
  if (pageCache.size > 2000) pageCache.delete(pageCache.keys().next().value);
  return html;
});
