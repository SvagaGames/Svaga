import { isDeepStrictEqual } from 'node:util';

export function snapshotCard(row) {
  // Use SQL date text when available; PostgreSQL DATE values are local calendar days.
  const date = row.release_date;
  const day = date instanceof Date ? [date.getFullYear(), String(date.getMonth()+1).padStart(2,'0'), String(date.getDate()).padStart(2,'0')].join('-') : date == null ? null : String(date).slice(0,10);
  return { name: row.name, name_norm: row.name_norm, summary: row.summary ?? null, release_date: day, cover_url: row.cover_url ?? null,
    genres: row.genres ?? [], developers: row.developers ?? [], platforms: row.platforms ?? [] };
}

export const sameCard = (a,b) => isDeepStrictEqual(a,b);
const LABELS = { name: 'название', release_date: 'дата', cover_url: 'обложка', summary: 'описание', genres: 'жанры', developers: 'разработчики', platforms: 'платформы' };
export function changedCardFields(before, after) {
  return Object.keys(LABELS).filter(k => !sameCard(before[k],after[k])).map(k=>LABELS[k]);
}

export async function recordCardChange(db, {id, actor, kind, before, after, restores = null}) {
  if (sameCard(before,after)) return false;
  await db.query(`INSERT INTO catalog_card_changes (game_id, actor, kind, before_card, after_card, restores_id)
    VALUES ($1,$2,$3,$4::jsonb,$5::jsonb,$6)`, [id,actor,kind,JSON.stringify(before),JSON.stringify(after),restores]);
  return true;
}

export function validateUndo(current, last, requestedId) {
  if (!last || String(last.id) !== String(requestedId) || !sameCard(current,last.after_card)) throw new Error('catalog_card_changed');
  return last.before_card;
}

export function resolveEditedPlatforms(ids, current, known) {
  const old = new Map(current.map(p=>[p.id,p]));
  const allowed = new Map(known.map(p=>[p.id,p]));
  return ids.map(id=>{
    const p=old.get(id) ?? allowed.get(id);
    if (!p || typeof p.name !== 'string' || !p.name) throw new Error('invalid_platform');
    return { id, name:p.name };
  });
}
