// Themed achievements ("complete Marvel games") and seasonal challenges ("November of platformers").
// A challenge counts the player's games that match it: by IGDB franchise / collection name (pattern) or by a game list
// the Creator picked. Themes have 10 tiers (5 set goals, then 5 more on the same curve), seasons have one goal and a date window. Codes: ch_<id>.
import { app, pool, httpError, requireCreator, authenticate } from './core.js';

const THEMES = [
  ['marvel', 'Вселенная Marvel', '🦸', '#E23636', '#F78F3F', 'marvel|spider-man|spiderman|x-men|avengers|wolverine|iron man|captain america|hulk|fantastic four|venom|deadpool'],
  ['dc', 'Вселенная DC', '🦇', '#1F3A93', '#6E45C8', 'batman|superman|justice league|wonder woman|green lantern|\\mdc comics|aquaman|the flash'],
  ['mario', 'Грибное королевство', '🍄', '#FF3B30', '#FFB547', 'mario'],
  ['zelda', 'Легенда Хайрула', '🗡️', '#22C3A6', '#C9A227', 'zelda'],
  ['sonic', 'Синий ёж', '💨', '#1E6BFF', '#3EE0FF', 'sonic'],
  ['megaman', 'Синий бомбардир', '🤖', '#2F6BFF', '#3EE0FF', 'mega ?man|rockman'],
  ['castlevania', 'Охотник на вампиров', '🧛', '#7A1F2B', '#B98BFF', 'castlevania|akumaj'],
  ['metroid', 'Охотница за головами', '🪐', '#FF6B3D', '#3DDC84', 'metroid'],
  ['kirby', 'Розовый шарик', '🌸', '#FF6EA9', '#FFB0D0', 'kirby'],
  ['pokemon', 'Поймай их всех', '⚡', '#FFD84D', '#FF5A6A', 'pok[eé]mon'],
  ['finalfantasy', 'Последняя фантазия', '🔮', '#4F7CFF', '#B98BFF', 'final fantasy'],
  ['dragonquest', 'Путь героя', '🐉', '#3DDC84', '#4F7CFF', 'dragon quest|dragon warrior'],
  ['streetfighter', 'Уличный боец', '👊', '#FF9F43', '#FF4D4D', 'street fighter'],
  ['mortalkombat', 'Смертельная битва', '🐲', '#FFB547', '#8B0000', 'mortal kombat'],
  ['tmnt', 'Черепашья мощь', '🐢', '#3DDC84', '#16A35A', 'teenage mutant|ninja turtles|\\mtmnt'],
  ['starwars', 'Далёкая галактика', '🌌', '#FFD84D', '#1C2029', 'star wars'],
  ['disney', 'Мир Disney', '🏰', '#4F7CFF', '#FF6EA9', 'disney|mickey|donald duck|aladdin|lion king|ducktales|chip .?n.? dale|darkwing|little mermaid|jungle book'],
  ['donkeykong', 'Король джунглей', '🦍', '#B8860B', '#FFB547', 'donkey kong'],
  ['contra', 'Контра', '🎯', '#FF5A6A', '#4F7CFF', '\\mcontra\\M|probotector'],
  ['residentevil', 'Обитель зла', '🧟', '#5B6375', '#3DDC84', 'resident evil|biohazard'],
  ['metalgear', 'Тактический шпионаж', '📦', '#5B6375', '#22C3A6', 'metal gear'],
  ['digimon', 'Цифровые монстры', '🥚', '#FF9F43', '#3EE0FF', 'digimon'],
  ['bomberman', 'Подрывник', '💣', '#FF5A6A', '#1C2029', 'bomberman'],
  ['pacman', 'Пожиратель', '🟡', '#FFD84D', '#4F7CFF', 'pac-?man'],
];

export async function seedChallenges() {
  for (const [slug, title, emoji, a, b, pattern] of THEMES) {
    await pool.query(
      `INSERT INTO challenges (slug, kind, title, description, emoji, color_a, color_b, metric, pattern, goals, sp)
       VALUES ($1, 'theme', $2, $3, $4, $5, $6, 'completed', $7, '{1,3,5,10,20}', 100)
       ON CONFLICT (slug) DO NOTHING`,
      [slug, title, `Пройти игры серии: %d`, emoji, a, b, pattern]);
  }
}

const TIER_SP = [10, 25, 50, 100, 250, 400, 600, 800, 1000, 1500];

// themes have 10 tiers like the other achievements: the five set goals and five more on the same curve
const NICE = [1, 1.2, 1.5, 2, 2.5, 3, 4, 5, 6, 7, 8, 9];
function nice(x) {
  const p = 10 ** Math.floor(Math.log10(x));
  const m = NICE.find((n) => n * p >= x - 1e-9) ?? 10;
  return Math.round(m * p);
}
function extendGoals(goals) {
  const g = goals.filter((x) => Number.isInteger(x) && x > 0).slice(0, 10);
  if (g.length < 2) return g;
  const out = [...g];
  // a gentler curve than the general achievements: a series has only so many games
  const ratio = Math.min(1.5, Math.max(1.25, g[g.length - 1] / Math.max(1, g[g.length - 2])));
  while (out.length < 10) {
    const last = out[out.length - 1];
    out.push(Math.max(last + 1, nice(last * ratio)));
  }
  return out;
}

const metricSql = {
  completed: { cond: "ug.status = 'completed'", at: 'ug.completed_at' },
  library: { cond: '(ug.status IS NOT NULL OR ug.favorite)', at: 'ug.added_at' },
  rated: { cond: 'ug.rating IS NOT NULL', at: 'ug.rated_at' },
};

export async function activeChallenges() {
  return (await pool.query(
    `SELECT * FROM challenges WHERE active AND (kind = 'theme' OR (starts_at IS NULL OR starts_at <= now()))
      ORDER BY kind DESC, id`)).rows;
}

async function progressOf(userId, c) {
  const m = metricSql[c.metric] ?? metricSql.completed;
  const pattern = c.pattern ? `(?:${c.pattern})` : null;
  const seasonal = c.kind === 'season';
  const r = await pool.query(
    `SELECT count(*)::int AS n FROM user_games ug
       LEFT JOIN game_meta gm ON gm.game_id = ug.igdb_id
       LEFT JOIN custom_games cg ON cg.id = ug.igdb_id
      WHERE ug.user_id = $1 AND ${m.cond}
        AND (ug.igdb_id = ANY($2::int[]) OR ($3::text IS NOT NULL AND (
              coalesce(gm.name, cg.name, '') ~* $3 OR EXISTS (SELECT 1 FROM unnest(coalesce(gm.tags, '{}')) t WHERE t ~* $3))))
        AND ($4::timestamptz IS NULL OR ${m.at} >= $4) AND ($5::timestamptz IS NULL OR ${m.at} < $5)`,
    [userId, c.game_ids ?? [], pattern, seasonal ? c.starts_at : null, seasonal ? c.ends_at : null]).catch(() => ({ rows: [{ n: 0 }] }));
  return r.rows[0].n;
}

const code = (c) => `ch_${c.id}`;
const tiersOf = (c) => (c.kind === 'season'
  ? [{ goal: c.goals?.[0] ?? 1, sp: c.sp }]
  : extendGoals(c.goals ?? []).map((g, i) => ({ goal: g, sp: TIER_SP[i] ?? 250 })));

/** New tiers reached: [{code, tier, sp, title}] — the caller stores them. */
export async function challengeFresh(userId, have) {
  const out = [];
  for (const c of await activeChallenges()) {
    if (c.kind === 'season' && c.ends_at && new Date(c.ends_at) < new Date()) continue;
    const n = await progressOf(userId, c);
    tiersOf(c).forEach((t, i) => {
      if (n >= t.goal && !have.has(`${code(c)}:${i + 1}`)) out.push({ code: code(c), tier: i + 1, sp: t.sp, title: c.title, emoji: c.emoji });
    });
  }
  return out;
}

/** Items for the achievements screen. */
export async function challengeItems(userId, byCode, rarity, featured) {
  const items = [];
  for (const c of await activeChallenges()) {
    const got = byCode.get(code(c)) ?? new Map();
    const ended = c.kind === 'season' && c.ends_at && new Date(c.ends_at) < new Date();
    if (ended && !got.size) continue;
    const n = await progressOf(userId, c);
    const tiers = tiersOf(c).map((t, i) => ({ tier: i + 1, goal: t.goal, sp: t.sp, unlockedAt: got.get(i + 1)?.created_at ?? null }));
    const unlocked = [...got.keys()];
    const current = unlocked.length ? Math.max(...unlocked) : 0;
    const nextIdx = tiers.findIndex((t) => !got.has(t.tier));
    const next = nextIdx === -1 ? tiers[tiers.length - 1] : tiers[nextIdx];
    items.push({
      code: code(c), category: c.kind, secret: false, hidden: false, tier: current, tiers,
      progress: Math.min(n, next?.goal ?? 1), goal: next?.goal ?? 1, maxed: nextIdx === -1,
      earnedSp: [...got.values()].reduce((a, e) => a + e.sp, 0),
      unlockedAt: current ? got.get(current).created_at : null,
      rarity: rarity.get(code(c)) ?? 0, featured: featured.includes(code(c)),
      season: c.kind === 'season' ? { startsAt: c.starts_at, endsAt: c.ends_at } : null,
      title: c.title, description: c.description, emoji: c.emoji, colors: [c.color_a, c.color_b],
    });
  }
  return items;
}

// ---------- Creator: challenges editor ----------
const pub = (c) => ({
  id: c.id, kind: c.kind, title: c.title, description: c.description, emoji: c.emoji, colors: [c.color_a, c.color_b],
  metric: c.metric, pattern: c.pattern, gameIds: c.game_ids, goals: c.goals, sp: c.sp,
  startsAt: c.starts_at, endsAt: c.ends_at, active: c.active, builtin: Boolean(c.slug),
});

function validate(b) {
  const kind = b.kind === 'season' ? 'season' : 'theme';
  const title = String(b.title ?? '').trim().slice(0, 60);
  if (title.length < 2) throw httpError(400, 'invalid_name');
  const description = String(b.description ?? '').trim().slice(0, 200) || null;
  const emoji = String(b.emoji ?? '🎮').trim().slice(0, 8) || '🎮';
  const color = (v, d) => (/^#[0-9A-Fa-f]{6}$/.test(String(v ?? '')) ? String(v) : d);
  const colors = Array.isArray(b.colors) ? b.colors : [];
  const metric = ['completed', 'library', 'rated'].includes(b.metric) ? b.metric : 'completed';
  let pattern = typeof b.pattern === 'string' ? b.pattern.trim().slice(0, 300) : '';
  if (pattern) { try { new RegExp(pattern, 'i'); } catch { throw httpError(400, 'invalid_pattern'); } }
  const gameIds = [...new Set((Array.isArray(b.gameIds) ? b.gameIds : []).map(Number).filter((x) => Number.isInteger(x) && x > 0))].slice(0, 500);
  if (!pattern && !gameIds.length) throw httpError(400, 'games_required');
  let goals = (Array.isArray(b.goals) ? b.goals : []).map(Number).filter((x) => Number.isInteger(x) && x > 0 && x <= 1000);
  goals = kind === 'season' ? [goals[0] ?? 3] : [...new Set(goals)].sort((x, y) => x - y).slice(0, 10);
  if (!goals.length) goals = [1, 3, 5, 10, 20];
  const sp = Math.min(Math.max(Number.parseInt(b.sp ?? 100, 10) || 100, 10), 1000);
  const date = (v) => (v && !Number.isNaN(Date.parse(v)) ? new Date(v) : null);
  const startsAt = kind === 'season' ? date(b.startsAt) ?? new Date() : null;
  const endsAt = kind === 'season' ? date(b.endsAt) : null;
  if (kind === 'season' && (!endsAt || endsAt <= startsAt)) throw httpError(400, 'invalid_dates');
  return { kind, title, description, emoji, a: color(colors[0], '#3EE0FF'), b: color(colors[1], '#4F7CFF'), metric, pattern: pattern || null, gameIds, goals, sp, startsAt, endsAt, active: b.active !== false };
}

app.get('/v1/admin/challenges', { preHandler: requireCreator }, async () => ({
  items: (await pool.query('SELECT * FROM challenges ORDER BY kind DESC, id')).rows.map(pub),
}));

app.post('/v1/admin/challenges', { preHandler: requireCreator }, async (req, reply) => {
  const v = validate(req.body ?? {});
  const r = await pool.query(
    `INSERT INTO challenges (kind, title, description, emoji, color_a, color_b, metric, pattern, game_ids, goals, sp, starts_at, ends_at, active)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) RETURNING *`,
    [v.kind, v.title, v.description, v.emoji, v.a, v.b, v.metric, v.pattern, v.gameIds, v.goals, v.sp, v.startsAt, v.endsAt, v.active]);
  reply.status(201);
  return pub(r.rows[0]);
});

app.put('/v1/admin/challenges/:id', { preHandler: requireCreator }, async (req) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) throw httpError(400, 'invalid_id');
  const v = validate(req.body ?? {});
  const r = await pool.query(
    `UPDATE challenges SET kind=$2, title=$3, description=$4, emoji=$5, color_a=$6, color_b=$7, metric=$8, pattern=$9,
            game_ids=$10, goals=$11, sp=$12, starts_at=$13, ends_at=$14, active=$15 WHERE id=$1 RETURNING *`,
    [id, v.kind, v.title, v.description, v.emoji, v.a, v.b, v.metric, v.pattern, v.gameIds, v.goals, v.sp, v.startsAt, v.endsAt, v.active]);
  if (!r.rowCount) throw httpError(404, 'not_found');
  return pub(r.rows[0]);
});

app.delete('/v1/admin/challenges/:id', { preHandler: requireCreator }, async (req) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) throw httpError(400, 'invalid_id');
  await pool.query('UPDATE challenges SET active = false WHERE id = $1', [id]);
  return { ok: true };
});

// current seasonal challenges for the home screen
app.get('/v1/challenges/season', { preHandler: authenticate }, async (req) => {
  const rows = (await pool.query(
    `SELECT * FROM challenges WHERE active AND kind = 'season' AND starts_at <= now() AND ends_at > now() ORDER BY ends_at`)).rows;
  const out = [];
  for (const c of rows) {
    const n = await progressOf(req.userId, c);
    out.push({ ...pub(c), code: code(c), progress: Math.min(n, c.goals[0] ?? 1), goal: c.goals[0] ?? 1 });
  }
  return { items: out };
});
