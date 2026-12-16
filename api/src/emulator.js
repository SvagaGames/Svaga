// Svaga Emulator per game: the Creator decides which games show "Play in Svaga Emulator" and may attach a file
// that the emulator can download (only files the project may distribute: homebrew, public domain, own games, own patches).
import { app, pool, httpError, authenticate, requireCreator } from './core.js';
import { gamesByIds } from './catalog.js';

const gameIdOf = (v) => {
  const id = Number(v);
  if (!Number.isInteger(id) || id <= 0) throw httpError(400, 'invalid_game');
  return id;
};
const row = (x) => (x ? {
  enabled: x.enabled,
  download: x.rom_url ? { url: x.rom_url, name: x.rom_name || null } : null,
  note: x.note || null,
} : { enabled: false, download: null, note: null });

app.get('/v1/games/:id/emulator', { preHandler: authenticate }, async (req) => {
  const r = await pool.query('SELECT * FROM game_emulator WHERE game_id = $1', [gameIdOf(req.params.id)]);
  return row(r.rows[0]);
});

app.put('/v1/admin/games/:id/emulator', { preHandler: requireCreator }, async (req) => {
  const id = gameIdOf(req.params.id);
  const b = req.body ?? {};
  const enabled = b.enabled !== false;
  let url = typeof b.romUrl === 'string' ? b.romUrl.trim() : '';
  if (url && !/^https:\/\/[^\s]{4,500}$/.test(url)) throw httpError(400, 'invalid_url');
  const name = typeof b.romName === 'string' ? b.romName.trim().replace(/[\/\\]/g, '_').slice(0, 120) : '';
  if (url && name && !/\.[A-Za-z0-9]{1,5}$/.test(name)) throw httpError(400, 'invalid_name');
  const note = typeof b.note === 'string' ? b.note.trim().slice(0, 300) : '';
  if (!enabled && !url) {
    await pool.query('DELETE FROM game_emulator WHERE game_id = $1', [id]);
    return row(null);
  }
  const r = await pool.query(
    `INSERT INTO game_emulator (game_id, enabled, rom_url, rom_name, note, updated_by, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, now())
     ON CONFLICT (game_id) DO UPDATE SET enabled = EXCLUDED.enabled, rom_url = EXCLUDED.rom_url, rom_name = EXCLUDED.rom_name,
       note = EXCLUDED.note, updated_by = EXCLUDED.updated_by, updated_at = now()
     RETURNING *`, [id, enabled, url || null, name || null, note || null, req.userId]);
  return row(r.rows[0]);
});

// games ready for Svaga Emulator (the emulator shows them as "Available in Svaga")
app.get('/v1/emulator/games', { preHandler: authenticate }, async () => {
  const r = await pool.query('SELECT * FROM game_emulator WHERE enabled ORDER BY updated_at DESC LIMIT 300');
  const games = new Map();
  const ids = r.rows.map((x) => x.game_id);
  for (let i = 0; i < ids.length; i += 50) {
    (await gamesByIds(ids.slice(i, i + 50)).catch(() => [])).forEach((g) => games.set(g.id, g));
  }
  return {
    items: r.rows.map((x) => {
      const g = games.get(x.game_id);
      return {
        gameId: x.game_id, name: g?.name ?? `#${x.game_id}`, cover: g?.cover ?? null, year: g?.releaseDate?.slice(0, 4) ?? null,
        platforms: g?.platforms ?? [], ...row(x),
      };
    }),
  };
});
