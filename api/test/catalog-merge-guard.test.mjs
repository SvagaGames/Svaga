import test from 'node:test';
import assert from 'node:assert/strict';
import { mergeCardBlock, mergeReferenceBlock, MOVABLE, LOCK_TABLES } from '../src/catalog-merge-guard.js';
test('blocks imported cards and missing platforms or metadata', () => {
  const game = { platformIds: [1], summary: 'Text' };
  assert.equal(mergeCardBlock(game, game, true), 'merge_imported_card');
  assert.equal(mergeCardBlock(game, { platformIds: [] }, false), 'merge_platform_missing');
  assert.equal(mergeCardBlock(game, { platformIds: [1] }, false), 'merge_metadata_missing');
  assert.equal(mergeCardBlock(game, game, false), null);
});
test('blocks conflicting library or playtime rows, not deleting anything', async () => {
  const client = { query: async sql => ({ rowCount: sql.includes('JOIN user_playtime') ? 1 : 0 }) };
  assert.equal(await mergeReferenceBlock(client, 900000001, 1), 'merge_user_data_conflict');
});
test('blocks linked chronology and allows clear reference set', async () => {
  assert.equal(await mergeReferenceBlock({ query: async sql => ({ rowCount: sql.includes('story_orders') ? 1 : 0 }) }, 900000001, 1), 'merge_linked_card');
  assert.equal(await mergeReferenceBlock({ query: async () => ({ rowCount: 0 }) }, 900000001, 1), null);
  assert.ok(MOVABLE.some(([table]) => table === 'playtime_log'));
  assert.ok(LOCK_TABLES.includes('story_orders'));
});
