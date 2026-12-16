// Activity calendar, friends' feed and creator news.
import { app, pool, httpError, authenticate, requireCreator, avatarVersion, intParam, NAME_SQL, UUID_RE, touchActivity, notify, displayNameOf, authOptional } from './core.js';

const dayExpr = (col) => `((${col} AT TIME ZONE 'UTC') + make_interval(mins => $2))::date`;

// Actions per day for the profile heatmap: library adds, completions, ratings, play sessions, visits, and also
// new friends, comments (games and news) and likes (comments, lists, news). Each day says how many of each kind.
const FRIEND_AT = 'COALESCE(f.accepted_at, f.created_at)';
async function activityOf(userId, tz, days) {
  const p = [userId, tz, days - 1];
  const since = `((now() AT TIME ZONE 'UTC') + make_interval(mins => $2))::date - $3::int`;
  const r = await pool.query(
    `SELECT d::text AS day, count(*)::int AS count,
            count(*) FILTER (WHERE k = 'g')::int AS library, count(*) FILTER (WHERE k = 'f')::int AS friends,
            count(*) FILTER (WHERE k = 'c')::int AS comments, count(*) FILTER (WHERE k = 'l')::int AS likes
       FROM (
       SELECT ${dayExpr('added_at')} AS d, 'g' AS k FROM user_games WHERE user_id = $1 AND added_at IS NOT NULL
       UNION ALL SELECT ${dayExpr('completed_at')}, 'g' FROM user_games WHERE user_id = $1 AND completed_at IS NOT NULL
       UNION ALL SELECT ${dayExpr('rated_at')}, 'g' FROM user_games WHERE user_id = $1 AND rated_at IS NOT NULL
       UNION ALL SELECT ${dayExpr('last_played')}, 'g' FROM user_playtime WHERE user_id = $1
       UNION ALL SELECT day, 'v' FROM activity_days WHERE user_id = $1
       UNION ALL SELECT ${dayExpr(FRIEND_AT)}, 'f' FROM friendships f WHERE f.status = 'accepted' AND (f.requester = $1 OR f.addressee = $1)
       UNION ALL SELECT ${dayExpr('created_at')}, 'c' FROM game_comments WHERE user_id = $1
       UNION ALL SELECT ${dayExpr('created_at')}, 'c' FROM news_comments WHERE user_id = $1
       UNION ALL SELECT ${dayExpr('created_at')}, 'l' FROM comment_likes WHERE user_id = $1
       UNION ALL SELECT ${dayExpr('created_at')}, 'l' FROM list_likes WHERE user_id = $1
       UNION ALL SELECT ${dayExpr('created_at')}, 'l' FROM news_likes WHERE user_id = $1
       UNION ALL SELECT ${dayExpr('created_at')}, 'l' FROM news_comment_likes WHERE user_id = $1
     ) x WHERE d >= ${since} GROUP BY d ORDER BY d`, p);
  // time played that day (manual entries, the timer, the emulator): playtime_log keeps every increase
  const t = await pool.query(
    `SELECT d::text AS day, sum(seconds)::bigint AS seconds FROM (
       SELECT ${dayExpr('at')} AS d, seconds FROM playtime_log WHERE user_id = $1
     ) x WHERE d >= ${since} GROUP BY d`, p);
  const byDay = new Map(r.rows.map((x) => [x.day, { ...x, seconds: 0 }]));
  for (const x of t.rows) {
    const sec = Number(x.seconds) || 0;
    if (sec <= 0) continue;
    const row = byDay.get(x.day);
    if (row) row.seconds = sec;
    else byDay.set(x.day, { day: x.day, count: 1, library: 1, friends: 0, comments: 0, likes: 0, seconds: sec });
  }
  return [...byDay.values()].sort((a, b) => a.day.localeCompare(b.day));
}

/** "My events" besides the library: friends added, comments left, likes given. Newest first. */
async function socialEventsOf(userId, limit) {
  const r = await pool.query(
    `SELECT * FROM (
       SELECT 'friend' AS kind, ${FRIEND_AT} AS at, u.id::text AS user_id, ${NAME_SQL} AS name, NULL::int AS game_id, NULL::bigint AS ref, NULL::text AS text
         FROM friendships f JOIN users u ON u.id = CASE WHEN f.requester = $1 THEN f.addressee ELSE f.requester END
        WHERE f.status = 'accepted' AND (f.requester = $1 OR f.addressee = $1) AND u.banned_at IS NULL
       UNION ALL SELECT 'comment', c.created_at, NULL, NULL, c.game_id, c.id, left(c.body, 120) FROM game_comments c WHERE c.user_id = $1
       UNION ALL SELECT 'news_comment', c.created_at, NULL, n.title, NULL, n.id, left(c.body, 120)
         FROM news_comments c JOIN news n ON n.id = c.news_id WHERE c.user_id = $1
       UNION ALL SELECT 'like_comment', l.created_at, u.id::text, ${NAME_SQL}, c.game_id, c.id, left(c.body, 120)
         FROM comment_likes l JOIN game_comments c ON c.id = l.comment_id JOIN users u ON u.id = c.user_id WHERE l.user_id = $1
       UNION ALL SELECT 'like_list', l.created_at, NULL, ul.title, NULL, ul.id, NULL
         FROM list_likes l JOIN user_lists ul ON ul.id = l.list_id WHERE l.user_id = $1
       UNION ALL SELECT 'like_news', l.created_at, NULL, n.title, NULL, n.id, NULL
         FROM news_likes l JOIN news n ON n.id = l.news_id WHERE l.user_id = $1
     ) e ORDER BY at DESC LIMIT $2`, [userId, limit]);
  return r.rows.map((x) => ({
    kind: x.kind, at: x.at, userId: x.user_id ?? null, name: x.name ?? null, gameId: x.game_id ?? null,
    ref: x.ref != null ? Number(x.ref) : null, text: x.text ?? null,
  }));
}

app.get('/v1/me/events', { preHandler: authenticate }, async (req) => {
  const limit = intParam(req.query?.limit, 30, 100) || 30;
  return { items: await socialEventsOf(req.userId, limit) };
});

app.get('/v1/me/activity', { preHandler: authenticate }, async (req) => {
  const days = intParam(req.query?.days, 182, 371) || 182;
  return { days: await activityOf(req.userId, req.tz ?? 0, days) };
});

app.get('/v1/users/:id/activity', { preHandler: authenticate }, async (req) => {
  if (!UUID_RE.test(req.params.id)) throw httpError(404, 'not_found');
  const u = (await pool.query('SELECT library_public FROM users WHERE id = $1 AND banned_at IS NULL', [req.params.id])).rows[0];
  if (!u) throw httpError(404, 'not_found');
  if (!u.library_public && req.params.id !== req.userId) return { days: [], hidden: true };
  const days = intParam(req.query?.days, 182, 371) || 182;
  return { days: await activityOf(req.params.id, req.tz ?? 0, days) };
});

// What friends did lately with their libraries (users with a closed library are skipped).
app.get('/v1/feed/friends', { preHandler: authenticate }, async (req) => {
  const offset = intParam(req.query?.offset, 0, 2000);
  const r = await pool.query(
    `SELECT u.id, ${NAME_SQL} AS name, u.avatar_at, u.badge, g.igdb_id, g.status, g.rating, g.favorite, g.updated_at
       FROM user_games g JOIN users u ON u.id = g.user_id
      WHERE u.banned_at IS NULL AND u.library_public
        AND (g.status IS NOT NULL OR g.favorite OR g.rating IS NOT NULL)
        AND EXISTS (SELECT 1 FROM friendships f WHERE f.status = 'accepted'
                    AND ((f.requester = $1 AND f.addressee = u.id) OR (f.requester = u.id AND f.addressee = $1)))
      ORDER BY g.updated_at DESC LIMIT 30 OFFSET $2`, [req.userId, offset]);
  return {
    items: r.rows.map((x) => ({
      userId: x.id, name: x.name, avatarVersion: avatarVersion(x.avatar_at), badge: x.badge ?? null,
      gameId: x.igdb_id, status: x.status, rating: x.rating, favorite: x.favorite, at: x.updated_at,
    })),
  };
});

const newsRow = (x) => ({
  id: Number(x.id), title: x.title, body: x.body, imageUrl: x.image_url, gameId: x.game_id,
  author: x.author_name, createdAt: x.created_at, updatedAt: x.updated_at ?? null,
  issue: x.issue_no ?? null, category: x.category ?? 'news', partsTitle: x.parts_title ?? null, part: x.part_no ?? null,
  likes: x.likes ?? 0, liked: x.liked ?? false, comments: x.comments ?? 0,
});
const NEWS_COUNTS = `(SELECT count(*) FROM news_likes l WHERE l.news_id = n.id)::int AS likes,
       EXISTS (SELECT 1 FROM news_likes l WHERE l.news_id = n.id AND l.user_id = $2) AS liked,
       (SELECT count(*) FROM news_comments c WHERE c.news_id = n.id)::int AS comments`;

// the Journal's categories (what a publication is about)
const NEWS_CATS = new Set(['news', 'history', 'review', 'research', 'analytics', 'series', 'platforms', 'studio']);

app.get('/v1/news', { preHandler: authOptional }, async (req) => {
  const offset = intParam(req.query?.offset, 0, 5000);
  const q = typeof req.query?.q === 'string' ? req.query.q.trim().slice(0, 80) : '';
  const cat = NEWS_CATS.has(req.query?.category) ? req.query.category : null;
  const parts = typeof req.query?.parts === 'string' ? req.query.parts.slice(0, 200) : null;
  const num = /^\d{1,5}$/.test(q.replace(/^№\s*/, '')) ? Number(q.replace(/^№\s*/, '')) : null;
  const r = await pool.query(
    `SELECT n.*, (SELECT ${NAME_SQL} FROM users u WHERE u.id = n.author) AS author_name, ${NEWS_COUNTS}
       FROM news n
      WHERE ($3 = '' OR n.issue_no = $6 OR n.title ILIKE '%' || $3 || '%' OR n.body ILIKE '%' || $3 || '%' OR n.parts_title ILIKE '%' || $3 || '%')
        AND ($4::text IS NULL OR coalesce(n.category, 'news') = $4)
        AND ($5::text IS NULL OR n.parts_title = $5)
      ORDER BY CASE WHEN $5::text IS NULL THEN 0 ELSE coalesce(n.part_no, 0) END, n.issue_no DESC NULLS LAST, n.created_at DESC
      LIMIT 20 OFFSET $1`, [offset, req.userId, q.replace(/[%_\\]/g, ''), cat, parts, num]);
  return { items: r.rows.map(newsRow) };
});

function newsFields(b, partial) {
  const out = {};
  if (!partial || b.title !== undefined) {
    const title = String(b.title ?? '').trim();
    if (title.length < 2 || title.length > 200) throw httpError(400, 'invalid_title');
    out.title = title;
  }
  if (!partial || b.body !== undefined) {
    const body = String(b.body ?? '').trim();
    if (body.length > 60000) throw httpError(400, 'invalid_body');
    out.body = body;
  }
  if (!partial || b.imageUrl !== undefined) {
    const imageUrl = b.imageUrl ? String(b.imageUrl).trim() : null;
    if (imageUrl && (!/^https:\/\//.test(imageUrl) || imageUrl.length > 500)) throw httpError(400, 'invalid_url');
    out.image_url = imageUrl;
  }
  if (!partial || b.gameId !== undefined) out.game_id = Number.isInteger(b.gameId) && b.gameId > 0 ? b.gameId : null;
  if (!partial || b.category !== undefined) out.category = NEWS_CATS.has(b.category) ? b.category : 'news';
  if (!partial || b.partsTitle !== undefined) out.parts_title = b.partsTitle ? String(b.partsTitle).trim().slice(0, 200) || null : null;
  if (!partial || b.part !== undefined) out.part_no = Number.isInteger(b.part) && b.part > 0 && b.part < 100 ? b.part : null;
  if (out.parts_title === null) out.part_no = null;
  return out;
}

app.patch('/v1/news/:id', { preHandler: requireCreator }, async (req) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) throw httpError(404, 'not_found');
  const f = newsFields(req.body ?? {}, true);
  const keys = Object.keys(f);
  if (!keys.length) throw httpError(400, 'nothing');
  const r = await pool.query(
    `UPDATE news SET ${keys.map((k, i) => `${k} = $${i + 2}`).join(', ')}, updated_at = now() WHERE id = $1
     RETURNING *, (SELECT ${NAME_SQL} FROM users u WHERE u.id = news.author) AS author_name`, [id, ...keys.map((k) => f[k])]);
  if (!r.rowCount) throw httpError(404, 'not_found');
  return newsRow(r.rows[0]);
});

app.post('/v1/news', { preHandler: requireCreator }, async (req) => {
  const f = newsFields(req.body ?? {}, false);
  const { title } = f;
  // the next number of the Journal, whatever the topic
  const r = await pool.query(
    `INSERT INTO news (author, title, body, image_url, game_id, category, parts_title, part_no, issue_no)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, (SELECT coalesce(max(issue_no), 0) + 1 FROM news))
     RETURNING *, (SELECT ${NAME_SQL} FROM users u WHERE u.id = $1) AS author_name`,
    [req.userId, f.title, f.body, f.image_url, f.game_id, f.category, f.parts_title, f.part_no]);
  // every player gets a notification (shown as a push by the app)
  pool.query(
    `INSERT INTO notifications (user_id, kind, payload)
     SELECT id, 'news', jsonb_build_object('newsId', $1::bigint, 'title', $2::text, 'issue', $4::int) FROM users WHERE banned_at IS NULL AND id <> $3`,
    [r.rows[0].id, title, req.userId, r.rows[0].issue_no]).catch(() => {});
  return newsRow(r.rows[0]);
});

app.delete('/v1/news/:id', { preHandler: requireCreator }, async (req) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) throw httpError(404, 'not_found');
  await pool.query('DELETE FROM news WHERE id = $1', [id]);
  return { ok: true };
});

// ---------- likes and comments on news (the same card as game comments) ----------
const newsIdOf = async (req) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) throw httpError(404, 'not_found');
  if (!(await pool.query('SELECT 1 FROM news WHERE id = $1', [id])).rowCount) throw httpError(404, 'not_found');
  return id;
};
const newsLikes = async (id) => (await pool.query('SELECT count(*)::int AS n FROM news_likes WHERE news_id = $1', [id])).rows[0].n;
const likeLimit = { config: { rateLimit: { max: 60, timeWindow: '1 minute' } } };

app.get('/v1/news/:id', { preHandler: authOptional }, async (req) => {
  const id = await newsIdOf(req);
  const r = await pool.query(
    `SELECT n.*, (SELECT ${NAME_SQL} FROM users u WHERE u.id = n.author) AS author_name, ${NEWS_COUNTS} FROM news n WHERE n.id = $1`,
    [id, req.userId]);
  return newsRow(r.rows[0]);
});

app.post('/v1/news/:id/like', { preHandler: authenticate, ...likeLimit }, async (req) => {
  const id = await newsIdOf(req);
  await pool.query('INSERT INTO news_likes (news_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [id, req.userId]);
  touchActivity(req.userId, req.tz).catch(() => {});
  return { liked: true, likes: await newsLikes(id) };
});

app.delete('/v1/news/:id/like', { preHandler: authenticate, ...likeLimit }, async (req) => {
  const id = await newsIdOf(req);
  await pool.query('DELETE FROM news_likes WHERE news_id = $1 AND user_id = $2', [id, req.userId]);
  return { liked: false, likes: await newsLikes(id) };
});

const newsCommentSelect = `
  SELECT c.id, c.news_id, c.user_id, c.body, c.created_at, u.avatar_at, u.badge, ${NAME_SQL} AS name,
         (SELECT count(*) FROM news_comment_likes l WHERE l.comment_id = c.id)::int AS likes,
         EXISTS (SELECT 1 FROM news_comment_likes l WHERE l.comment_id = c.id AND l.user_id = $1) AS liked
    FROM news_comments c JOIN users u ON u.id = c.user_id`;
const toNewsComment = (x) => ({
  id: Number(x.id), newsId: Number(x.news_id), userId: x.user_id, name: x.name, avatarVersion: avatarVersion(x.avatar_at),
  badge: x.badge ?? null, body: x.body, createdAt: x.created_at, likes: x.likes, liked: x.liked,
});

app.get('/v1/news/:id/comments', { preHandler: authOptional }, async (req) => {
  const id = await newsIdOf(req);
  const offset = intParam(req.query?.offset, 0, 5000);
  const r = await pool.query(`${newsCommentSelect} WHERE c.news_id = $2 AND u.banned_at IS NULL ORDER BY c.created_at LIMIT 50 OFFSET $3`,
    [req.userId, id, offset]);
  return { items: r.rows.map(toNewsComment) };
});

app.post('/v1/news/:id/comments', {
  preHandler: authenticate, config: { rateLimit: { max: 10, timeWindow: '1 minute' } },
}, async (req, reply) => {
  const id = await newsIdOf(req);
  const body = typeof req.body?.body === 'string' ? req.body.body.trim() : '';
  if (body.length < 1 || body.length > 1000) throw httpError(400, 'invalid_comment');
  const r = await pool.query('INSERT INTO news_comments (news_id, user_id, body) VALUES ($1, $2, $3) RETURNING id', [id, req.userId, body]);
  touchActivity(req.userId, req.tz).catch(() => {});
  const c = await pool.query(`${newsCommentSelect} WHERE c.id = $2`, [req.userId, r.rows[0].id]);
  reply.status(201);
  return toNewsComment(c.rows[0]);
});

app.delete('/v1/news-comments/:id', { preHandler: authenticate }, async (req) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) throw httpError(400, 'invalid_comment');
  if (req.role === 'creator') await pool.query('DELETE FROM news_comments WHERE id = $1', [id]);
  else await pool.query('DELETE FROM news_comments WHERE id = $1 AND user_id = $2', [id, req.userId]);
  return { ok: true };
});

const ncLikes = async (id) => (await pool.query('SELECT count(*)::int AS n FROM news_comment_likes WHERE comment_id = $1', [id])).rows[0].n;

app.post('/v1/news-comments/:id/like', { preHandler: authenticate, ...likeLimit }, async (req) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) throw httpError(400, 'invalid_comment');
  const c = await pool.query('SELECT user_id, news_id FROM news_comments WHERE id = $1', [id]);
  if (!c.rowCount) throw httpError(404, 'not_found');
  const ins = await pool.query('INSERT INTO news_comment_likes (comment_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [id, req.userId]);
  if (ins.rowCount && c.rows[0].user_id !== req.userId) {
    notify(c.rows[0].user_id, 'news_comment_like', { newsId: Number(c.rows[0].news_id), userId: req.userId, name: await displayNameOf(req.userId) })
      .catch(() => {});
  }
  return { liked: true, likes: await ncLikes(id) };
});

app.delete('/v1/news-comments/:id/like', { preHandler: authenticate, ...likeLimit }, async (req) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) throw httpError(400, 'invalid_comment');
  await pool.query('DELETE FROM news_comment_likes WHERE comment_id = $1 AND user_id = $2', [id, req.userId]);
  return { liked: false, likes: await ncLikes(id) };
});
