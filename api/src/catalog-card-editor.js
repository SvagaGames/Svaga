import { createHash } from 'node:crypto';

const KEYS = ['name', 'releaseDate', 'coverUrl', 'summary', 'genres', 'developers', 'platformIds'];
const LABELS = ['Название', 'Дата выхода (ГГГГ-ММ-ДД или пусто)', 'URL обложки (HTTPS)', 'Описание', 'Жанры (по одному в строке)', 'Разработчики (по одному в строке)', 'Платформы выхода (ID по одному в строке)'];

function fieldsOf(game) {
  return {
    name: game.name ?? '',
    releaseDate: game.releaseDate ?? '',
    coverUrl: game.cover ?? '',
    summary: game.summary ?? '',
    genres: (game.genres ?? []).join('\n'),
    developers: (game.developers ?? []).join('\n'),
    platformIds: (game.platformIds ?? []).join('\n'),
  };
}

export function cardRevision(game) {
  return createHash('sha256').update(JSON.stringify([game.id, fieldsOf(game)])).digest('hex');
}

export function cardEditorAction(game) {
  const values = fieldsOf(game);
  return {
    label: 'Редактировать карточку', method: 'PUT', path: '/v1/admin/catalog/cards/' + game.id + '/edit',
    body: { revision: cardRevision(game) },
    confirm: 'Пустая дата, обложка, описание или список удалит соответствующее значение. Платформы редактируются отдельно от личных прохождений; дополнительные платформы сообщества не удаляются. ID и данные игроков не меняются.',
    fields: KEYS.map((name, i) => ({ name, label: LABELS[i], value: values[name], multiline: i >= 3 })),
  };
}

export function parseCardEdit(body, current) {
  const fail = (code) => { throw new Error(code); };
  if (body?.revision !== cardRevision(current)) fail('catalog_card_changed');
  const old = fieldsOf(current);
  const values = { name: current.name, releaseDate: current.releaseDate, coverUrl: current.cover, summary: current.summary, genres: current.genres ?? [], developers: current.developers ?? [], platformIds: current.platformIds ?? [] };
  for (const key of KEYS) {
    if (typeof body[key] !== 'string') fail('invalid_catalog_field');
    // Keep unchanged values exactly, including older non-HTTPS URLs or longer imported lists.
    if (body[key] === old[key]) continue;
    const value = body[key].trim();
    switch (key) {
      case 'name':
        if (value.length < 2 || value.length > 120) fail('invalid_name');
        values.name = value; break;
      case 'releaseDate': {
        if (!value) { values.releaseDate = null; break; }
        if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || Number(value.slice(0, 4)) < 1950 || Number(value.slice(0, 4)) > 2100) fail('invalid_year');
        const d = new Date(value + 'T00:00:00Z');
        if (!Number.isFinite(d.getTime()) || d.toISOString().slice(0, 10) !== value) fail('invalid_year');
        values.releaseDate = value; break;
      }
      case 'coverUrl': {
        if (!value) { values.coverUrl = null; break; }
        let url;
        try { url = new URL(value); } catch { fail('invalid_cover'); }
        if (!value.startsWith('https://') || value.length > 280 || /\s/.test(value) || !url.hostname || url.username || url.password) fail('invalid_cover');
        values.coverUrl = value; break;
      }
      case 'summary':
        if (value.length > 4000) fail('invalid_catalog_field');
        values.summary = value || null; break;
      case 'platformIds': {
        const parts = value.split(/[\s,;]+/).filter(Boolean);
        if (!parts.length || parts.length > 12 || parts.some(x => !/^[1-9]\d*$/.test(x) || Number(x) > 2147483647 || Number(x) === 55)) fail('invalid_platform');
        values.platformIds = [...new Set(parts.map(Number))];
        break;
      }
      case 'genres':
      case 'developers': {
        const items = [...new Set(value.split(/\r?\n/).map(s => s.trim()).filter(Boolean))];
        if (items.length > 6 || items.some(s => s.length > (key === 'genres' ? 40 : 80))) fail('invalid_catalog_field');
        values[key] = items; break;
      }
    }
  }
  return values;
}
