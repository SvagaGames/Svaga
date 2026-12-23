// Search the local catalog by literal title fragment or exact #ID. No IGDB calls.
export const CATALOG_PAGE_SIZE = 40;
export function catalogSearchParams(query = {}) {
  const q = typeof query.q === 'string' ? query.q.trim() : '';
  if (q.length > 120) throw new Error('invalid_catalog_query');
  const raw = String(query.offset ?? '0');
  if (!/^\d+$/.test(raw) || Number(raw) > 1000000 || Number(raw) % CATALOG_PAGE_SIZE !== 0) throw new Error('invalid_catalog_offset');
  const id = /^#?\d+$/.test(q) ? Number(q.replace(/^#/, '')) : null;
  if (q.startsWith('#') && (!Number.isInteger(id) || id < 900000000 || id > 2147483647)) throw new Error('invalid_game');
  return { q, offset: Number(raw), id: id !== null && id >= 900000000 && id <= 2147483647 ? id : null };
}

export async function readCatalogSearchPage(db, query) {
  const p = catalogSearchParams(query);
  const r = await db.query(`SELECT c.* FROM custom_games c
    WHERE NOT EXISTS (SELECT 1 FROM hidden_games h WHERE h.game_id = c.id)
      AND ($1 = '' OR ($2::integer IS NOT NULL AND c.id = $2) OR ($2::integer IS NULL AND strpos(lower(c.name), lower($1)) > 0))
    ORDER BY c.id DESC LIMIT $3 OFFSET $4`, [p.q, p.id, CATALOG_PAGE_SIZE + 1, p.offset]);
  return { rows: r.rows.slice(0, CATALOG_PAGE_SIZE), hasMore: r.rows.length > CATALOG_PAGE_SIZE, offset: p.offset };
}
