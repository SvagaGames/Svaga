// Deliberately fail closed on references that have not yet been migrated safely.
export const MOVABLE = [
  ['user_games', 'igdb_id'], ['user_playtime', 'igdb_id'], ['playtime_log', 'igdb_id'],
  ['user_list_items', 'game_id'], ['user_collection', 'game_id'], ['game_comments', 'game_id'],
  ['ru_translations', 'game_id'], ['release_follows', 'game_id'],
];
export const BLOCKING = [
  ['translations', 'game_id'], ['game_meta', 'game_id'], ['game_extra_platforms', 'game_id'],
  ['game_emulator', 'game_id'], ['quiz_days', 'game_id'], ['game_ttb', 'game_id'],
  ['event_nominee_games', 'game_id'], ['speedrun_cache', 'game_id'], ['hidden_games', 'game_id'],
  ['vault_items', 'igdb_id'], ['news', 'game_id'], ['messages', 'game_id'],
];
export const LOCK_TABLES = [...new Set(['custom_games', 'challenges', 'story_orders', ...MOVABLE.map(([t]) => t), ...BLOCKING.map(([t]) => t)])].sort();

export function mergeCardBlock(source, target, imported) {
  if (imported) return 'merge_imported_card';
  if ((source.platformIds ?? []).some(id => !(target.platformIds ?? []).includes(id))) return 'merge_platform_missing';
  if (source.releaseDate && !target.releaseDate || source.cover && !target.cover ||
      source.summary && !target.summary || source.developers?.length && !target.developers?.length ||
      source.genres?.length && !target.genres?.length) return 'merge_metadata_missing';
  return null;
}

export async function mergeReferenceBlock(client, id, into) {
  const checks = [
    ['user_games', 'igdb_id', 'user_id'], ['user_playtime', 'igdb_id', 'user_id'],
    ['user_list_items', 'game_id', 'list_id'], ['release_follows', 'game_id', 'user_id'],
  ];
  for (const [table, key, owner] of checks) {
    const r = await client.query(`SELECT 1 FROM ${table} a JOIN ${table} b ON a.${owner}=b.${owner}
      WHERE a.${key}=$1 AND b.${key}=$2 LIMIT 1`, [id, into]);
    if (r.rowCount) return 'merge_user_data_conflict';
  }
  for (const [table, key] of BLOCKING) {
    const r = await client.query(`SELECT 1 FROM ${table} WHERE ${key}=$1 LIMIT 1`, [id]);
    if (r.rowCount) return 'merge_linked_card';
  }
  const r = await client.query(`SELECT 1 FROM challenges WHERE $1=ANY(game_ids)
    UNION ALL SELECT 1 FROM story_orders WHERE ('#' || $1::text)=ANY(games) LIMIT 1`, [id]);
  return r.rowCount ? 'merge_linked_card' : null;
}
