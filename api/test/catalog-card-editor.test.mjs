import test from 'node:test';
import assert from 'node:assert/strict';
import { cardEditorAction, parseCardEdit } from '../src/catalog-card-editor.js';

const game = { id: 900000001, name: 'Game', releaseDate: '2004-02-29', cover: 'http://old.example/cover', summary: 'Original', genres: ['Action'], developers: ['Studio'], platformIds: [6] };
const body = () => { const action = cardEditorAction(game); return { ...action.body, ...Object.fromEntries(action.fields.map(f => [f.name, f.value])) }; };
test('editor prefills fields, keeps legacy unchanged data and allows explicit clearing', () => {
  const edit = parseCardEdit({ ...body(), name: 'New title', summary: '', developers: 'A\nB\nA' }, game);
  assert.deepEqual(edit, { name: 'New title', releaseDate: '2004-02-29', coverUrl: game.cover, summary: null, genres: ['Action'], developers: ['A','B'], platformIds: [6] });
});
test('rejects stale and incomplete submissions', () => {
  assert.throws(() => parseCardEdit(body(), { ...game, summary: 'Other edit' }), /catalog_card_changed/);
  const incomplete = body(); delete incomplete.name;
  assert.throws(() => parseCardEdit(incomplete, game), /invalid_catalog_field/);
});
test('rejects invalid dates, names and URL changes', () => {
  for (const releaseDate of ['2023-02-29', '2000-02-30', '2000-13-01', '2005']) assert.throws(() => parseCardEdit({ ...body(), releaseDate }, game), /invalid_year/);
  assert.throws(() => parseCardEdit({ ...body(), coverUrl: 'http://example.org/x' }, game), /invalid_cover/);
  assert.throws(() => parseCardEdit({ ...body(), name: '' }, game), /invalid_name/);
  assert.equal(parseCardEdit({ ...body(), releaseDate: '2000-02-29' }, game).releaseDate, '2000-02-29');
});

test('platform changes are validated independently of player states',()=>{
  assert.deepEqual(parseCardEdit({...body(),platformIds:'6\n9\n9'},game).platformIds,[6,9]);
  for(const platformIds of ['', '55','6 abc','-1','2147483648']) assert.throws(()=>parseCardEdit({...body(),platformIds},game),/invalid_platform/);
  assert.throws(()=>parseCardEdit(body(),{...game,platformIds:[9]}),/catalog_card_changed/);
});
