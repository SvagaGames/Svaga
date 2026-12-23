// Pure validation and action definitions shared by the Creator's catalog-quality report.
const FIELDS = [
  ['noYear', 'year', 'Год выхода', 'нет года', false],
  ['noCover', 'coverUrl', 'URL обложки (HTTPS)', 'нет обложки', false],
  ['noText', 'summary', 'Описание', 'нет описания', true],
  ['noDev', 'developers', 'Разработчики (по одному в строке)', 'нет разработчика', true],
];

export function qualityRows(lists, limit = 15) {
  const groups = new Map();
  for (const [key, name, label, problem, multiline] of FIELDS) {
    for (const game of (lists[key] ?? []).slice(0, limit)) {
      if (!groups.has(game.id)) groups.set(game.id, { game, problems: [], fields: [] });
      const row = groups.get(game.id);
      row.problems.push(problem);
      row.fields.push({ name, label, multiline, value: '' });
    }
  }
  return [...groups.values()].map(({ game, problems, fields }) => ({
    cells: [game.name, problems.join(', '), '#' + game.id],
    actions: game.custom ? [{
      label: 'Дополнить', method: 'PUT', path: '/v1/admin/catalog/cards/' + game.id, fields,
    }, ...(game.editor ? [game.editor] : [])] : [],
  }));
}

export function parseQualityFields(body) {
  const fail = (code) => { throw new Error(code); };
  const values = { year: null, coverUrl: null, summary: null, developers: null };
  for (const key of Object.keys(values)) {
    if (body?.[key] == null || body[key] === '') continue;
    if (typeof body[key] !== 'string') fail('invalid_catalog_field');
    const value = body[key].trim();
    if (!value) continue;
    switch (key) {
      case 'year':
        if (!/^\d{4}$/.test(value) || Number(value) < 1950 || Number(value) > 2100) fail('invalid_year');
        values.year = value + '-01-01';
        break;
      case 'coverUrl': {
        if (!value.startsWith('https://') || value.length > 280 || /\s/.test(value)) fail('invalid_cover');
        let url;
        try { url = new URL(value); } catch { fail('invalid_cover'); }
        if (url.protocol !== 'https:' || !url.hostname || url.username || url.password) fail('invalid_cover');
        values.coverUrl = value;
        break;
      }
      case 'summary':
        if (value.length > 4000) fail('invalid_catalog_field');
        values.summary = value;
        break;
      case 'developers': {
        const names = [...new Set(value.split(/\r?\n/).map(s => s.trim()).filter(Boolean))];
        if (names.length > 6 || names.some(s => s.length > 80)) fail('invalid_catalog_field');
        values.developers = names.length ? names : null;
        break;
      }
    }
  }
  if (Object.values(values).every(v => v === null)) fail('empty_catalog_edit');
  return values;
}
