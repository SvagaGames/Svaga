import test from 'node:test';
import assert from 'node:assert/strict';
import { qualityRows, parseQualityFields } from '../src/catalog-quality.js';

test('groups deficiencies for local cards and gives no external-card edit', () => {
  const local = { id: 900000001, name: 'Java game', custom: true };
  const external = { id: 12, name: 'IGDB game', custom: false };
  const rows = qualityRows({ noYear: [local, external], noCover: [local], noText: [local], noDev: [local] });
  assert.equal(rows.length, 2);
  assert.equal(rows[0].actions[0].path, '/v1/admin/catalog/cards/900000001');
  assert.deepEqual(rows[0].actions[0].fields.map(f => f.name), ['year', 'coverUrl', 'summary', 'developers']);
  assert.deepEqual(rows[1].actions, []);
});
test('accepts partial updates; no values means no mutation', () => {
  assert.deepEqual(parseQualityFields({ year: ' 2005 ', developers: 'Studio A\nStudio A\nStudio B', summary: '' }),
    { year: '2005-01-01', coverUrl: null, summary: null, developers: ['Studio A', 'Studio B'] });
  assert.equal(parseQualityFields({ coverUrl: 'https://example.com/cover.png' }).coverUrl, 'https://example.com/cover.png');
  assert.throws(() => parseQualityFields({ year: ' ', summary: '' }), /empty_catalog_edit/);
});
test('rejects invalid input instead of truncating or coercing', () => {
  for (const year of ['1949', '2101', '2005.5', '2e3', 2005]) assert.throws(() => parseQualityFields({ year }));
  for (const coverUrl of ['http://example.com', 'https:example.com', 'https://user:pass@example.com/x', 'https://exa mple.com']) assert.throws(() => parseQualityFields({ coverUrl }), /invalid_cover/);
  assert.throws(() => parseQualityFields({ summary: 'a'.repeat(4001) }), /invalid_catalog_field/);
  assert.throws(() => parseQualityFields({ developers: 'a'.repeat(81) }), /invalid_catalog_field/);
});
