// Svaga Vault: a closed, invite-only library of game files for the Svaga ID community.
//  - Personal collection: a member's own files; only the owner sees and downloads them.
//  - Open library: only what may be shared (homebrew, public domain, open licence, rights holder's permission);
//    a member proposes a file with its basis, a moderator checks it, and only then everyone can download it.
//  - Community collections: lists, photos of cartridges and boxes, notes. They never share a file.
// Files live only on the Creator's Yandex Disk (app folder, token in YANDEX_DISK_TOKEN). The phone uploads and downloads
// straight from the Disk through short-lived links; the server checks SHA-256 and size and decides who may do what.
// Each file is kept once per SHA-256; uploads are checked against CRC32, MD5, SHA-256 and size; versions/regions stay apart.
import crypto from 'node:crypto';
import {
  app, pool, httpError, authenticate, intParam, avatarVersion, NAME_SQL, UUID_RE,
} from './core.js';

const MAX_FILE = (Number(process.env.VAULT_MAX_FILE_MB) || 1024) * 1024 * 1024;
const USER_QUOTA = (Number(process.env.VAULT_USER_QUOTA_MB) || 4096) * 1024 * 1024;
const DISK = 'https://cloud-api.yandex.net/v1/disk';
const diskToken = () => (process.env.YANDEX_DISK_TOKEN ?? '').trim();
export const diskConfigured = () => Boolean(diskToken());

// ---------------------------------------------------------------- Yandex Disk

async function disk(method, path, params = {}) {
  if (!diskConfigured()) throw httpError(503, 'storage_not_configured');
  const q = new URLSearchParams(params);
  const r = await fetch(`${DISK}${path}${[...q].length ? `?${q}` : ''}`, {
    method, headers: { authorization: `OAuth ${diskToken()}`, accept: 'application/json' }, signal: AbortSignal.timeout(20000),
  });
  const text = await r.text();
  const json = text ? (() => { try { return JSON.parse(text); } catch { return null; } })() : null;
  if (!r.ok && !(method === 'PUT' && r.status === 409)) {
    const e = httpError(r.status === 404 ? 404 : 502, r.status === 404 ? 'disk_not_found' : 'disk_error', { disk: json?.error ?? r.status });
    e.diskStatus = r.status;
    throw e;
  }
  return json ?? {};
}
const folders = new Set();
async function ensureFolder(path) {
  if (folders.has(path)) return;
  await disk('PUT', '/resources', { path });
  folders.add(path);
}
const filePath = (sha) => `app:/files/${sha.slice(0, 2)}/${sha}`;
const incomingPath = (id) => `app:/incoming/${id}`;
const photoPath = (id) => `app:/photos/${id}.jpg`;
async function diskMeta(path) {
  try { return await disk('GET', '/resources', { path, fields: 'size,md5,sha256,type' }); } catch (e) { if (e.diskStatus === 404) return null; throw e; }
}
async function diskRemove(path) {
  try { await disk('DELETE', '/resources', { path, permanently: 'true' }); } catch (e) { if (e.diskStatus !== 404) throw e; }
}
async function downloadHref(path) { return (await disk('GET', '/resources/download', { path })).href; }
const ROLES = ['creator', 'admin', 'moderator', 'member', 'newbie'];
const LICENSES = ['homebrew', 'public_domain', 'open_license', 'permission'];
const vaultLimit = { config: { rateLimit: { max: 120, timeWindow: '1 minute' } } };

// ---------------------------------------------------------------- platforms

const EXT = {
  nes: 'nes', fds: 'nes', unf: 'nes', unif: 'nes',
  sfc: 'snes', smc: 'snes',
  gb: 'gb', gbc: 'gbc', gba: 'gba', nds: 'nds',
  md: 'md', gen: 'md', smd: 'md', bin: 'md', '32x': '32x',
  sms: 'sms', gg: 'gg', sg: 'sg',
  n64: 'n64', z64: 'n64', v64: 'n64',
  pce: 'pce', a26: 'a2600', a78: 'a7800', lnx: 'lynx', ws: 'ws', wsc: 'wsc', ngp: 'ngp', ngc: 'ngp', vb: 'vb',
  col: 'coleco', int: 'intv', min: 'pokemini', jar: 'j2me', sis: 'symbian',
};
export const PLATFORM_NAMES = {
  nes: 'NES / Dendy', snes: 'SNES', gb: 'Game Boy', gbc: 'Game Boy Color', gba: 'Game Boy Advance', nds: 'Nintendo DS',
  md: 'Sega Mega Drive', '32x': 'Sega 32X', sms: 'Sega Master System', gg: 'Sega Game Gear', sg: 'SG-1000', n64: 'Nintendo 64',
  pce: 'PC Engine', a2600: 'Atari 2600', a7800: 'Atari 7800', lynx: 'Atari Lynx', ws: 'WonderSwan', wsc: 'WonderSwan Color',
  ngp: 'Neo Geo Pocket', vb: 'Virtual Boy', coleco: 'ColecoVision', intv: 'Intellivision', pokemini: 'Pokémon mini',
  j2me: 'Java (J2ME)', symbian: 'Symbian',
};

/** Platform from the file's header where it has one, otherwise from the extension. */
function detectPlatform(ext, head) {
  const b = head;
  const at = (o, bytes) => bytes.every((x, i) => b[o + i] === x);
  if (b.length >= 4 && at(0, [0x4e, 0x45, 0x53, 0x1a])) return 'nes';
  if (b.length >= 0x108 && at(0x104, [0xce, 0xed, 0x66, 0x66])) return b[0x143] === 0x80 || b[0x143] === 0xc0 ? 'gbc' : (ext === 'gbc' ? 'gbc' : 'gb');
  if (b.length >= 8 && at(4, [0x24, 0xff, 0xae, 0x51])) return 'gba';
  if (b.length >= 0x104 && String.fromCharCode(...b.subarray(0x100, 0x104)) === 'SEGA') return ext === '32x' ? '32x' : 'md';
  if (b.length >= 4 && (at(0, [0x80, 0x37, 0x12, 0x40]) || at(0, [0x37, 0x80, 0x40, 0x12]) || at(0, [0x40, 0x12, 0x37, 0x80]))) return 'n64';
  if (b.length >= 0xc0 && ext === 'nds') return 'nds';
  return EXT[ext] && ext !== 'bin' ? EXT[ext] : null;
}

const REGIONS = {
  usa: 'USA', 'u': 'USA', europe: 'Europe', e: 'Europe', eur: 'Europe', japan: 'Japan', j: 'Japan', jpn: 'Japan', world: 'World', w: 'World',
  russia: 'Russia', rus: 'Russia', r: 'Russia', germany: 'Germany', france: 'France', spain: 'Spain', italy: 'Italy', korea: 'Korea', brazil: 'Brazil',
  australia: 'Australia', asia: 'Asia', china: 'China',
};

/** No-Intro / GoodTools style name: "Title (USA, Europe) (Rev 1) [!].ext" -> title, region, version. */
export function parseName(filename) {
  const base = String(filename).replace(/\.[^.]+$/, '');
  const title = base.split(/[([]/)[0].replace(/_/g, ' ').replace(/\s+/g, ' ').trim() || base;
  const tags = [...base.matchAll(/[([]([^)\]]+)[)\]]/g)].map((m) => m[1].trim());
  const regions = [];
  const version = [];
  for (const t of tags) {
    const parts = t.split(/\s*,\s*/);
    const reg = parts.map((p) => REGIONS[p.toLowerCase()]).filter(Boolean);
    if (reg.length === parts.length && reg.length) { regions.push(...reg); continue; }
    if (/^(rev|v|ver|version)\s*[\w.]+$/i.test(t) || /^(beta|proto|prototype|demo|sample|hack|unl|aftermarket|pirate|translated|t[+-]?\w*|!)\b/i.test(t)) version.push(t);
  }
  return { title, region: [...new Set(regions)].join(', ') || null, version: version.join(', ') || null };
}

// ---------------------------------------------------------------- CRC32 (no dependency on the Node version)

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crcUpdate(crc, buf) {
  let c = crc ^ 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

// ---------------------------------------------------------------- membership

async function settings() {
  const r = await pool.query("SELECT key, value FROM vault_settings");
  const s = Object.fromEntries(r.rows.map((x) => [x.key, x.value]));
  return { requestsOpen: s.requests_open === true, memberInvites: Number.isInteger(s.member_invites) ? s.member_invites : 3 };
}

/** The member row, creating the Creator's on first use. null for non-members. */
async function memberOf(userId) {
  const r = await pool.query(
    `SELECT m.*, u.role AS user_role FROM users u LEFT JOIN vault_members m ON m.user_id = u.id WHERE u.id = $1 AND u.banned_at IS NULL`, [userId]);
  const x = r.rows[0];
  if (!x) return null;
  if (!x.user_id && x.user_role === 'creator') {
    await pool.query("INSERT INTO vault_members (user_id, role) VALUES ($1, 'creator') ON CONFLICT DO NOTHING", [userId]);
    return { user_id: userId, role: 'creator', invites_left: 0, banned: false };
  }
  if (!x.user_id || x.banned) return null;
  return x;
}

const can = (m, what) => {
  const r = m?.role;
  if (!r) return false;
  switch (what) {
    case 'moderate': return ['creator', 'admin', 'moderator'].includes(r);
    case 'manage': return ['creator', 'admin'].includes(r);
    case 'invite': return ['creator', 'admin'].includes(r) || (r !== 'newbie' && (m.invites_left ?? 0) > 0);
    default: return false;
  }
};

async function member(req, what) {
  const m = await memberOf(req.userId);
  if (!m) throw httpError(403, 'not_member');
  if (what && !can(m, what)) throw httpError(403, 'forbidden');
  return m;
}

// ---------------------------------------------------------------- rows

const ITEM_SELECT = `
  SELECT i.*, f.md5, f.crc32, f.size, f.ext, ${NAME_SQL} AS owner_name, u.avatar_at AS owner_avatar,
         (SELECT count(*) FROM vault_favorites v WHERE v.item_id = i.id)::int AS favs
    FROM vault_items i JOIN vault_files f ON f.sha256 = i.sha256 JOIN users u ON u.id = i.owner`;

const itemRow = (x, me) => ({
  id: x.id, title: x.title, platform: x.platform, platformName: PLATFORM_NAMES[x.platform] ?? x.platform,
  region: x.region, version: x.version, filename: x.filename, kind: x.kind, status: x.status,
  license: x.license, licenseNote: x.license_note, rejectReason: x.reject_reason,
  description: x.description, developer: x.developer, genre: x.genre, year: x.year, igdbId: x.igdb_id,
  size: Number(x.size), sha256: x.sha256, md5: x.md5, crc32: x.crc32, ext: x.ext,
  downloads: x.downloads, favorites: x.favs ?? 0,
  owner: { id: x.owner, name: x.owner_name, avatarVersion: avatarVersion(x.owner_avatar) },
  mine: x.owner === me, createdAt: x.created_at, reviewedAt: x.reviewed_at,
});

/** Downloading from the open library needs the Creator's or a moderator's permission; own files are always yours. */
const mayDownload = (m) => ['creator', 'admin', 'moderator'].includes(m?.role) || m?.can_download === true;

/** Every member sees every item's card: personal collections are part of the shared catalogue (without the file). */
async function visibleItem(id, me, m) {
  if (!UUID_RE.test(id)) throw httpError(404, 'not_found');
  const r = await pool.query(`${ITEM_SELECT} WHERE i.id = $1`, [id]);
  const x = r.rows[0];
  if (!x) throw httpError(404, 'not_found');
  return x;
}

async function usedBytes(userId) {
  const r = await pool.query(
    `SELECT coalesce(sum(f.size), 0)::bigint AS n FROM (SELECT DISTINCT sha256 FROM vault_items WHERE owner = $1) i JOIN vault_files f ON f.sha256 = i.sha256`, [userId]);
  return Number(r.rows[0].n);
}

async function dropFileIfUnused(sha) {
  const r = await pool.query('SELECT 1 FROM vault_items WHERE sha256 = $1 LIMIT 1', [sha]);
  if (r.rowCount) return;
  await pool.query('DELETE FROM vault_files WHERE sha256 = $1', [sha]);
  await diskRemove(filePath(sha));
}

// ---------------------------------------------------------------- uploads

/** Before uploading: is this exact file already here? */
app.get('/v1/vault/check', { preHandler: authenticate, ...vaultLimit }, async (req) => {
  await member(req);
  const sha = String(req.query?.sha256 ?? '').toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(sha)) throw httpError(400, 'invalid_hash');
  const open = await pool.query(`${ITEM_SELECT} WHERE i.sha256 = $1 AND i.kind = 'open' AND i.status = 'approved' LIMIT 1`, [sha]);
  const mine = await pool.query(`${ITEM_SELECT} WHERE i.sha256 = $1 AND i.owner = $2 LIMIT 1`, [sha, req.userId]);
  return { open: open.rows[0] ? itemRow(open.rows[0], req.userId) : null, mine: mine.rows[0] ? itemRow(mine.rows[0], req.userId) : null };
});

// Step 1: the phone sends the file's name, size, hashes and first 512 bytes; the server answers with a Disk upload link.
// Even a file that is already stored must be uploaded once: that proves the member really has it.
app.post('/v1/vault/upload/start', { preHandler: authenticate, config: { rateLimit: { max: 30, timeWindow: '1 minute' } } }, async (req) => {
  const m = await member(req);
  const b = req.body ?? {};
  const filename = String(b.name ?? '').replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').trim().slice(0, 200);
  const ext = (filename.match(/\.([A-Za-z0-9]{1,5})$/)?.[1] ?? '').toLowerCase();
  if (!filename || !ext) throw httpError(400, 'invalid_name');
  if (['zip', '7z', 'rar'].includes(ext)) throw httpError(400, 'archive_not_supported');
  if (!(ext in EXT)) throw httpError(400, 'unknown_format');
  const size = Number(b.size);
  if (!Number.isSafeInteger(size) || size < 16) throw httpError(400, 'file_too_small');
  if (size > MAX_FILE) throw httpError(413, 'file_too_large');
  const sha256 = String(b.sha256 ?? '').toLowerCase();
  const md5 = String(b.md5 ?? '').toLowerCase();
  const crc32 = String(b.crc32 ?? '').toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(sha256) || !/^[0-9a-f]{32}$/.test(md5) || !/^[0-9a-f]{8}$/.test(crc32)) throw httpError(400, 'invalid_hash');
  const head = Buffer.from(String(b.head ?? ''), 'base64');
  const platform = detectPlatform(ext, head);
  if (!platform) throw httpError(400, 'unknown_format');
  const mine = await pool.query(`${ITEM_SELECT} WHERE i.sha256 = $1 AND i.owner = $2 LIMIT 1`, [sha256, req.userId]);
  if (mine.rowCount) return { done: true, item: itemRow(mine.rows[0], req.userId), duplicate: 'mine' };
  if (!can(m, 'manage') && (await usedBytes(req.userId)) + size > USER_QUOTA) throw httpError(413, 'quota_exceeded');
  const id = crypto.randomUUID();
  await ensureFolder('app:/incoming');
  const up = await disk('GET', '/resources/upload', { path: incomingPath(id), overwrite: 'true' });
  await pool.query(
    `INSERT INTO vault_uploads (id, user_id, filename, ext, platform, size, sha256, md5, crc32) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
    [id, req.userId, filename, ext, platform, size, sha256, md5, crc32]);
  return { done: false, uploadId: id, href: up.href, method: up.method ?? 'PUT' };
});

// Step 2: after the phone has sent the bytes to the Disk, the server checks them and files the item.
app.post('/v1/vault/upload/:id/finish', { preHandler: authenticate, config: { rateLimit: { max: 30, timeWindow: '1 minute' } } }, async (req, reply) => {
  await member(req);
  if (!UUID_RE.test(req.params.id)) throw httpError(404, 'not_found');
  const u = (await pool.query('SELECT * FROM vault_uploads WHERE id = $1 AND user_id = $2', [req.params.id, req.userId])).rows[0];
  if (!u) throw httpError(404, 'not_found');
  const meta = await diskMeta(incomingPath(u.id));
  if (!meta) throw httpError(409, 'not_uploaded');
  if (Number(meta.size) !== Number(u.size) || String(meta.sha256).toLowerCase() !== u.sha256 || (meta.md5 && String(meta.md5).toLowerCase() !== u.md5)) {
    await diskRemove(incomingPath(u.id));
    await pool.query('DELETE FROM vault_uploads WHERE id = $1', [u.id]);
    throw httpError(422, 'hash_mismatch');
  }
  const existing = await pool.query('SELECT 1 FROM vault_files WHERE sha256 = $1', [u.sha256]);
  if (existing.rowCount) {
    await diskRemove(incomingPath(u.id)); // stored once: the same bytes are already on the Disk
  } else {
    await ensureFolder('app:/files');
    await ensureFolder(`app:/files/${u.sha256.slice(0, 2)}`);
    await disk('POST', '/resources/move', { from: incomingPath(u.id), path: filePath(u.sha256), overwrite: 'true' });
    await pool.query(
      `INSERT INTO vault_files (sha256, md5, crc32, size, ext, platform, uploaded_by) VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (sha256) DO NOTHING`,
      [u.sha256, u.md5, u.crc32, u.size, u.ext, u.platform, req.userId]);
  }
  await pool.query('DELETE FROM vault_uploads WHERE id = $1', [u.id]);
  const mine = await pool.query(`${ITEM_SELECT} WHERE i.sha256 = $1 AND i.owner = $2 LIMIT 1`, [u.sha256, req.userId]);
  if (mine.rowCount) return { item: itemRow(mine.rows[0], req.userId), duplicate: 'mine' };
  const n = parseName(u.filename);
  const r = await pool.query(
    `INSERT INTO vault_items (sha256, title, platform, region, version, filename, kind, status, owner)
     VALUES ($1, $2, $3, $4, $5, $6, 'personal', 'private', $7) RETURNING id`,
    [u.sha256, n.title.slice(0, 200), u.platform, n.region, n.version, u.filename, req.userId]);
  const item = (await pool.query(`${ITEM_SELECT} WHERE i.id = $1`, [r.rows[0].id])).rows[0];
  const open = await pool.query(`SELECT id FROM vault_items WHERE sha256 = $1 AND kind = 'open' AND status = 'approved' LIMIT 1`, [u.sha256]);
  const versions = await pool.query(
    `SELECT id, title, region, version FROM vault_items WHERE platform = $1 AND lower(title) = lower($2) AND sha256 <> $3 LIMIT 10`,
    [u.platform, n.title, u.sha256]);
  reply.status(201);
  return {
    item: itemRow(item, req.userId),
    duplicate: open.rowCount ? 'open' : (existing.rowCount ? 'stored' : null),
    openId: open.rows[0]?.id ?? null,
    otherVersions: versions.rows,
  };
});

// ---------------------------------------------------------------- items

app.get('/v1/vault/items/:id', { preHandler: authenticate, ...vaultLimit }, async (req) => {
  const m = await member(req);
  const x = await visibleItem(req.params.id, req.userId, m);
  const [fav, versions] = await Promise.all([
    pool.query('SELECT 1 FROM vault_favorites WHERE user_id = $1 AND item_id = $2', [req.userId, x.id]),
    pool.query(
      `SELECT id, title, region, version, platform, kind FROM vault_items
        WHERE platform = $1 AND lower(title) = lower($2) AND id <> $3 ORDER BY (kind = 'open') DESC, region NULLS LAST LIMIT 20`, [x.platform, x.title, x.id]),
  ]);
  const own = x.owner === req.userId;
  const open = x.kind === 'open' && x.status === 'approved';
  return {
    item: itemRow(x, req.userId), favorite: fav.rowCount > 0, versions: versions.rows, canModerate: can(m, 'moderate'),
    canDownload: own || (open && mayDownload(m)), downloadBlocked: !own && open && !mayDownload(m) ? 'permission' : (!own && !open ? 'personal' : null),
  };
});

// A short-lived Disk link to the file: always for the owner, for the open library with permission.
app.get('/v1/vault/items/:id/link', { preHandler: authenticate, config: { rateLimit: { max: 60, timeWindow: '1 minute' } } }, async (req) => {
  const m = await member(req);
  const x = await visibleItem(req.params.id, req.userId, m);
  const own = x.owner === req.userId;
  const open = x.kind === 'open' && x.status === 'approved';
  if (!own && !open) throw httpError(403, 'personal_file');
  if (!own && !mayDownload(m)) throw httpError(403, 'download_not_allowed');
  let href;
  try { href = await downloadHref(filePath(x.sha256)); } catch (e) { if (e.diskStatus === 404) throw httpError(410, 'file_missing'); throw e; }
  if (!own) await pool.query('UPDATE vault_items SET downloads = downloads + 1 WHERE id = $1', [x.id]);
  await pool.query('INSERT INTO vault_downloads (user_id, item_id) VALUES ($1, $2)', [req.userId, x.id]);
  return { url: href, size: Number(x.size), sha256: x.sha256, filename: x.filename || `${x.title}.${x.ext}` };
});

// Edit details (owner while personal/pending; moderators always).
app.put('/v1/vault/items/:id', { preHandler: authenticate, ...vaultLimit }, async (req) => {
  const m = await member(req);
  const x = await visibleItem(req.params.id, req.userId, m);
  if (x.owner !== req.userId && !can(m, 'moderate')) throw httpError(403, 'forbidden');
  if (x.kind === 'open' && !can(m, 'moderate')) throw httpError(403, 'forbidden');
  const b = req.body ?? {};
  const s = (v, n) => (v === undefined ? undefined : (v === null ? null : String(v).trim().slice(0, n) || null));
  const fields = {
    title: s(b.title, 200), region: s(b.region, 60), version: s(b.version, 60), description: s(b.description, 4000),
    developer: s(b.developer, 100), genre: s(b.genre, 60),
    year: b.year === undefined ? undefined : (Number.isInteger(b.year) && b.year > 1950 && b.year < 2100 ? b.year : null),
    igdb_id: b.igdbId === undefined ? undefined : (Number.isInteger(b.igdbId) && b.igdbId > 0 ? b.igdbId : null),
  };
  const set = Object.entries(fields).filter(([, v]) => v !== undefined);
  if (fields.title === null) throw httpError(400, 'invalid_title');
  if (set.length) {
    await pool.query(`UPDATE vault_items SET ${set.map(([k], i) => `${k} = $${i + 2}`).join(', ')} WHERE id = $1`, [x.id, ...set.map(([, v]) => v)]);
  }
  return { item: itemRow((await pool.query(`${ITEM_SELECT} WHERE i.id = $1`, [x.id])).rows[0], req.userId) };
});

// Propose a personal file for the open library, stating why it may be shared.
app.post('/v1/vault/items/:id/propose', { preHandler: authenticate, ...vaultLimit }, async (req) => {
  await member(req);
  if (!UUID_RE.test(req.params.id)) throw httpError(404, 'not_found');
  const x = (await pool.query('SELECT * FROM vault_items WHERE id = $1 AND owner = $2', [req.params.id, req.userId])).rows[0];
  if (!x) throw httpError(404, 'not_found');
  if (x.kind === 'open') throw httpError(409, 'already_open');
  const license = String(req.body?.license ?? '');
  if (!LICENSES.includes(license)) throw httpError(400, 'invalid_license');
  const note = String(req.body?.note ?? '').trim().slice(0, 1000);
  if ((license === 'permission' || license === 'open_license') && note.length < 5) throw httpError(400, 'note_required');
  if (req.body?.confirm !== true) throw httpError(400, 'confirm_required');
  const dup = await pool.query(`SELECT id FROM vault_items WHERE sha256 = $1 AND kind = 'open' AND status = 'approved'`, [x.sha256]);
  if (dup.rowCount) throw httpError(409, 'already_open', { openId: dup.rows[0].id });
  await pool.query(
    `UPDATE vault_items SET status = 'pending', license = $2, license_note = $3, reject_reason = NULL, proposed_at = now() WHERE id = $1`,
    [x.id, license, note || null]);
  return { ok: true };
});

app.post('/v1/vault/items/:id/withdraw', { preHandler: authenticate }, async (req) => {
  await member(req);
  if (!UUID_RE.test(req.params.id)) throw httpError(404, 'not_found');
  await pool.query(`UPDATE vault_items SET status = 'private' WHERE id = $1 AND owner = $2 AND status = 'pending'`, [req.params.id, req.userId]);
  return { ok: true };
});

app.delete('/v1/vault/items/:id', { preHandler: authenticate }, async (req) => {
  const m = await member(req);
  if (!UUID_RE.test(req.params.id)) throw httpError(404, 'not_found');
  const x = (await pool.query('SELECT * FROM vault_items WHERE id = $1', [req.params.id])).rows[0];
  if (!x) throw httpError(404, 'not_found');
  const own = x.owner === req.userId;
  if (!(own && x.kind === 'personal') && !can(m, 'moderate')) throw httpError(403, 'forbidden');
  await pool.query('DELETE FROM vault_items WHERE id = $1', [x.id]);
  await dropFileIfUnused(x.sha256);
  return { ok: true };
});

app.put('/v1/vault/items/:id/favorite', { preHandler: authenticate }, async (req) => {
  const m = await member(req);
  const x = await visibleItem(req.params.id, req.userId, m);
  await pool.query('INSERT INTO vault_favorites (user_id, item_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [req.userId, x.id]);
  return { ok: true };
});
app.delete('/v1/vault/items/:id/favorite', { preHandler: authenticate }, async (req) => {
  await member(req);
  if (!UUID_RE.test(req.params.id)) throw httpError(404, 'not_found');
  await pool.query('DELETE FROM vault_favorites WHERE user_id = $1 AND item_id = $2', [req.userId, req.params.id]);
  return { ok: true };
});

// ---------------------------------------------------------------- browsing

const SORTS = { new: 'i.reviewed_at DESC NULLS LAST, i.created_at DESC', popular: 'i.downloads DESC, i.reviewed_at DESC', title: 'lower(i.title), i.region' };

app.get('/v1/vault/library', { preHandler: authenticate, ...vaultLimit }, async (req) => {
  await member(req);
  const q = String(req.query?.q ?? '').trim().slice(0, 80);
  const platform = String(req.query?.platform ?? '');
  const region = String(req.query?.region ?? '').trim().slice(0, 40);
  const sort = (Object.hasOwn(SORTS, String(req.query?.sort)) ? SORTS[req.query.sort] : SORTS.title);
  const offset = intParam(req.query?.offset, 0, 100000);
  const like = q.replace(/[\\%_]/g, (c) => `\\${c}`);
  // scope: "open" = the open library, "all" = plus every member's personal collection (cards only)
  const scope = req.query?.scope === 'open' ? `i.kind = 'open' AND i.status = 'approved'` : `TRUE`;
  const r = await pool.query(
    `${ITEM_SELECT} WHERE ${scope}
        AND ($1 = '' OR i.title ILIKE '%' || $1 || '%' OR i.developer ILIKE '%' || $1 || '%' OR i.genre ILIKE '%' || $1 || '%')
        AND ($2 = '' OR i.platform = $2) AND ($3 = '' OR i.region ILIKE '%' || $3 || '%')
      ORDER BY ${sort} LIMIT 60 OFFSET $4`, [like, platform, region, offset]);
  return { items: r.rows.map((x) => itemRow(x, req.userId)) };
});

app.get('/v1/vault/home', { preHandler: authenticate, ...vaultLimit }, async (req) => {
  const m = await member(req);
  const [fresh, popular, platforms, stats, recent, pending] = await Promise.all([
    pool.query(`${ITEM_SELECT} WHERE i.kind = 'open' AND i.status = 'approved' ORDER BY i.reviewed_at DESC NULLS LAST LIMIT 20`),
    pool.query(`${ITEM_SELECT} WHERE i.kind = 'open' AND i.status = 'approved' AND i.downloads > 0 ORDER BY i.downloads DESC LIMIT 20`),
    pool.query(`SELECT platform, count(*)::int AS n FROM vault_items WHERE kind = 'open' AND status = 'approved' GROUP BY platform ORDER BY n DESC`),
    pool.query(`SELECT (SELECT count(*) FROM vault_items WHERE kind = 'open' AND status = 'approved')::int AS open,
                       (SELECT count(*) FROM vault_members WHERE NOT banned)::int AS members,
                       (SELECT count(*) FROM vault_items WHERE owner = $1)::int AS mine`, [req.userId]),
    // recommendations: platforms I download most, things I haven't downloaded yet
    pool.query(
      `${ITEM_SELECT} WHERE i.kind = 'open' AND i.status = 'approved'
          AND i.platform IN (SELECT it.platform FROM vault_downloads d JOIN vault_items it ON it.id = d.item_id WHERE d.user_id = $1
                             GROUP BY it.platform ORDER BY count(*) DESC LIMIT 3)
          AND NOT EXISTS (SELECT 1 FROM vault_downloads d WHERE d.user_id = $1 AND d.item_id = i.id)
        ORDER BY random() LIMIT 12`, [req.userId]),
    can(m, 'moderate') ? pool.query("SELECT count(*)::int AS n FROM vault_items WHERE status = 'pending'") : Promise.resolve({ rows: [{ n: 0 }] }),
  ]);
  return {
    fresh: fresh.rows.map((x) => itemRow(x, req.userId)),
    popular: popular.rows.map((x) => itemRow(x, req.userId)),
    recommended: recent.rows.map((x) => itemRow(x, req.userId)),
    platforms: platforms.rows.map((x) => ({ key: x.platform, name: PLATFORM_NAMES[x.platform] ?? x.platform, count: x.n })),
    stats: stats.rows[0],
    pending: pending.rows[0].n,
  };
});

app.get('/v1/vault/platforms', { preHandler: authenticate }, async (req) => {
  await member(req);
  const r = await pool.query(`SELECT platform, count(*)::int AS n FROM vault_items WHERE kind = 'open' AND status = 'approved' GROUP BY platform`);
  const counts = Object.fromEntries(r.rows.map((x) => [x.platform, x.n]));
  return { platforms: Object.entries(PLATFORM_NAMES).map(([key, name]) => ({ key, name, count: counts[key] ?? 0 })) };
});

// My uploads (personal and open), downloads, favourites and quota.
app.get('/v1/vault/mine', { preHandler: authenticate, ...vaultLimit }, async (req) => {
  const m = await member(req);
  const [own, dl, fav, used] = await Promise.all([
    pool.query(`${ITEM_SELECT} WHERE i.owner = $1 ORDER BY i.created_at DESC LIMIT 2000`, [req.userId]),
    pool.query(
      `${ITEM_SELECT} JOIN (SELECT item_id, max(at) AS last FROM vault_downloads WHERE user_id = $1 GROUP BY item_id) d ON d.item_id = i.id
        WHERE (i.kind = 'open' AND i.status = 'approved') OR i.owner = $1 ORDER BY d.last DESC LIMIT 200`, [req.userId]),
    pool.query(
      `${ITEM_SELECT} JOIN vault_favorites v ON v.item_id = i.id AND v.user_id = $1
        WHERE (i.kind = 'open' AND i.status = 'approved') OR i.owner = $1 ORDER BY lower(i.title)`, [req.userId]),
    usedBytes(req.userId),
  ]);
  return {
    uploads: own.rows.map((x) => itemRow(x, req.userId)),
    downloads: dl.rows.map((x) => itemRow(x, req.userId)),
    favorites: fav.rows.map((x) => itemRow(x, req.userId)),
    used, quota: can(m, 'manage') ? null : USER_QUOTA, maxFile: MAX_FILE,
  };
});

// "Find in Svaga Vault" from Svaga Archive: open files with this title, plus my own.
app.get('/v1/vault/find', { preHandler: authenticate, ...vaultLimit }, async (req) => {
  const m = await memberOf(req.userId);
  if (!m) return { member: false, items: [] };
  const q = String(req.query?.q ?? '').trim().slice(0, 120);
  if (q.length < 2) return { member: true, items: [] };
  const words = q.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, ' ').split(/\s+/).filter((w) => w.length > 1).slice(0, 6);
  if (!words.length) return { member: true, items: [] };
  const conds = words.map((_, i) => `lower(i.title) LIKE '%' || $${i + 2} || '%'`).join(' AND ');
  const r = await pool.query(
    `${ITEM_SELECT} WHERE ((i.kind = 'open' AND i.status = 'approved') OR i.owner = $1) AND ${conds}
      ORDER BY (i.owner = $1) DESC, i.downloads DESC LIMIT 20`, [req.userId, ...words]);
  return { member: true, items: r.rows.map((x) => itemRow(x, req.userId)) };
});

// ---------------------------------------------------------------- membership: invites and requests

app.get('/v1/vault/me', { preHandler: authenticate }, async (req) => {
  const m = await memberOf(req.userId);
  const s = await settings();
  const reqRow = (await pool.query('SELECT status, created_at FROM vault_requests WHERE user_id = $1', [req.userId])).rows[0];
  if (!m) return { member: false, requestsOpen: s.requestsOpen, request: reqRow ? { status: reqRow.status, createdAt: reqRow.created_at } : null };
  return {
    member: true, role: m.role, invitesLeft: ['creator', 'admin'].includes(m.role) ? null : m.invites_left ?? 0, canDownload: mayDownload(m),
    canModerate: can(m, 'moderate'), canManage: can(m, 'manage'), requestsOpen: s.requestsOpen,
  };
});

app.post('/v1/vault/join', { preHandler: authenticate, config: { rateLimit: { max: 10, timeWindow: '1 minute' } } }, async (req) => {
  if (await memberOf(req.userId)) return { ok: true, already: true };
  const code = String(req.body?.code ?? '').trim().toUpperCase();
  if (!/^[A-Z0-9-]{6,20}$/.test(code)) throw httpError(400, 'invalid_code');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const inv = (await client.query(
      `SELECT * FROM vault_invites WHERE code = $1 AND used_by IS NULL AND (expires_at IS NULL OR expires_at > now()) FOR UPDATE`, [code])).rows[0];
    if (!inv) { await client.query('ROLLBACK'); throw httpError(404, 'invite_not_found'); }
    const s = await settings();
    await client.query('UPDATE vault_invites SET used_by = $2, used_at = now() WHERE code = $1', [code, req.userId]);
    await client.query(
      `INSERT INTO vault_members (user_id, role, invited_by, invites_left) VALUES ($1, $2, $3, $4)
       ON CONFLICT (user_id) DO UPDATE SET role = EXCLUDED.role, banned = false, invited_by = EXCLUDED.invited_by`,
      [req.userId, inv.role, inv.created_by, inv.role === 'newbie' ? 0 : s.memberInvites]);
    await client.query("UPDATE vault_requests SET status = 'approved', decided_at = now() WHERE user_id = $1", [req.userId]);
    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally { client.release(); }
  return { ok: true };
});

app.post('/v1/vault/request', { preHandler: authenticate, config: { rateLimit: { max: 5, timeWindow: '1 minute' } } }, async (req) => {
  if (await memberOf(req.userId)) return { ok: true, already: true };
  const s = await settings();
  if (!s.requestsOpen) throw httpError(403, 'requests_closed');
  const message = String(req.body?.message ?? '').trim().slice(0, 1000);
  await pool.query(
    `INSERT INTO vault_requests (user_id, message) VALUES ($1, $2)
     ON CONFLICT (user_id) DO UPDATE SET message = EXCLUDED.message, status = 'pending', created_at = now()
     WHERE vault_requests.status <> 'rejected' OR vault_requests.decided_at < now() - interval '30 days'`, [req.userId, message || null]);
  return { ok: true };
});

const inviteCode = () => {
  const a = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const pick = () => Array.from(crypto.randomBytes(4), (b) => a[b % a.length]).join('');
  return `SV-${pick()}-${pick()}`;
};

app.get('/v1/vault/invites', { preHandler: authenticate }, async (req) => {
  const m = await member(req);
  const r = await pool.query(
    `SELECT i.*, ${NAME_SQL} AS used_name FROM vault_invites i LEFT JOIN users u ON u.id = i.used_by
      WHERE ${can(m, 'manage') ? 'TRUE' : 'i.created_by = $1'} ORDER BY i.created_at DESC LIMIT 100`, can(m, 'manage') ? [] : [req.userId]);
  return {
    invitesLeft: can(m, 'manage') ? null : m.invites_left ?? 0,
    items: r.rows.map((x) => ({ code: x.code, role: x.role, createdAt: x.created_at, expiresAt: x.expires_at, usedBy: x.used_by ? { id: x.used_by, name: x.used_name } : null, usedAt: x.used_at })),
  };
});

app.post('/v1/vault/invites', { preHandler: authenticate, config: { rateLimit: { max: 20, timeWindow: '1 minute' } } }, async (req) => {
  const m = await member(req, 'invite');
  const role = can(m, 'manage') && ['admin', 'moderator', 'member', 'newbie'].includes(req.body?.role) ? req.body.role : 'newbie';
  if (role === 'admin' && m.role !== 'creator') throw httpError(403, 'forbidden');
  const code = inviteCode();
  await pool.query(
    `INSERT INTO vault_invites (code, created_by, role, expires_at) VALUES ($1, $2, $3, now() + interval '30 days')`, [code, req.userId, role]);
  if (!can(m, 'manage')) await pool.query('UPDATE vault_members SET invites_left = invites_left - 1 WHERE user_id = $1 AND invites_left > 0', [req.userId]);
  return { code, role };
});

app.delete('/v1/vault/invites/:code', { preHandler: authenticate }, async (req) => {
  const m = await member(req);
  const r = await pool.query(
    `DELETE FROM vault_invites WHERE code = $1 AND used_by IS NULL AND (created_by = $2 OR $3) RETURNING created_by`,
    [String(req.params.code).toUpperCase(), req.userId, can(m, 'manage')]);
  if (r.rowCount && r.rows[0].created_by === req.userId && !can(m, 'manage')) {
    await pool.query('UPDATE vault_members SET invites_left = invites_left + 1 WHERE user_id = $1', [req.userId]);
  }
  return { ok: true };
});

// ---------------------------------------------------------------- community

app.get('/v1/vault/members', { preHandler: authenticate, ...vaultLimit }, async (req) => {
  await member(req);
  const r = await pool.query(
    `SELECT m.user_id, m.role, m.joined_at, ${NAME_SQL} AS name, u.avatar_at,
            (SELECT count(*) FROM vault_items i WHERE i.owner = m.user_id AND i.kind = 'open' AND i.status = 'approved')::int AS shared,
            (SELECT count(*) FROM vault_items i WHERE i.owner = m.user_id)::int AS uploads
       FROM vault_members m JOIN users u ON u.id = m.user_id
      WHERE NOT m.banned AND u.banned_at IS NULL
      ORDER BY array_position(ARRAY['creator','admin','moderator','member','newbie'], m.role), shared DESC, lower(${NAME_SQL})`);
  return {
    items: r.rows.map((x) => ({ id: x.user_id, name: x.name, avatarVersion: avatarVersion(x.avatar_at), role: x.role, joinedAt: x.joined_at, shared: x.shared, uploads: x.uploads })),
  };
});

app.get('/v1/vault/activity', { preHandler: authenticate, ...vaultLimit }, async (req) => {
  await member(req);
  const r = await pool.query(
    `(SELECT 'shared' AS kind, i.reviewed_at AS at, i.owner AS user_id, ${NAME_SQL} AS name, u.avatar_at, i.id AS item_id, i.title, i.platform, NULL::uuid AS collection_id
        FROM vault_items i JOIN users u ON u.id = i.owner WHERE i.kind = 'open' AND i.status = 'approved' AND i.reviewed_at IS NOT NULL)
     UNION ALL
     (SELECT 'joined', m.joined_at, m.user_id, ${NAME_SQL}, u.avatar_at, NULL, NULL, NULL, NULL FROM vault_members m JOIN users u ON u.id = m.user_id WHERE NOT m.banned)
     UNION ALL
     (SELECT 'collection', c.created_at, c.owner, ${NAME_SQL}, u.avatar_at, NULL, c.title, NULL, c.id FROM vault_collections c JOIN users u ON u.id = c.owner)
     ORDER BY at DESC LIMIT 60`);
  return {
    items: r.rows.map((x) => ({
      kind: x.kind, at: x.at, user: { id: x.user_id, name: x.name, avatarVersion: avatarVersion(x.avatar_at) },
      itemId: x.item_id, title: x.title, platform: x.platform, platformName: x.platform ? PLATFORM_NAMES[x.platform] ?? x.platform : null, collectionId: x.collection_id,
    })),
  };
});

// Collections: lists of games with notes and photos of cartridges, discs and boxes. Files are never shared through them.
const collectionRow = (x) => ({
  id: x.id, title: x.title, description: x.description, createdAt: x.created_at, count: x.n ?? 0, cover: x.cover ?? null,
  owner: { id: x.owner, name: x.owner_name, avatarVersion: avatarVersion(x.owner_avatar) },
});

app.get('/v1/vault/collections', { preHandler: authenticate, ...vaultLimit }, async (req) => {
  await member(req);
  const r = await pool.query(
    `SELECT c.*, ${NAME_SQL} AS owner_name, u.avatar_at AS owner_avatar,
            (SELECT count(*) FROM vault_collection_entries e WHERE e.collection_id = c.id)::int AS n,
            (SELECT e.photo FROM vault_collection_entries e WHERE e.collection_id = c.id AND e.photo IS NOT NULL ORDER BY e.created_at LIMIT 1) AS cover
       FROM vault_collections c JOIN users u ON u.id = c.owner ORDER BY c.created_at DESC LIMIT 200`);
  return { items: r.rows.map(collectionRow) };
});

app.post('/v1/vault/collections', { preHandler: authenticate, config: { rateLimit: { max: 20, timeWindow: '1 minute' } } }, async (req) => {
  await member(req);
  const title = String(req.body?.title ?? '').trim().slice(0, 100);
  if (!title) throw httpError(400, 'invalid_title');
  const description = String(req.body?.description ?? '').trim().slice(0, 2000) || null;
  const r = await pool.query('INSERT INTO vault_collections (owner, title, description) VALUES ($1, $2, $3) RETURNING id', [req.userId, title, description]);
  return { id: r.rows[0].id };
});

async function collectionOf(id) {
  if (!UUID_RE.test(id)) throw httpError(404, 'not_found');
  const c = (await pool.query(
    `SELECT c.*, ${NAME_SQL} AS owner_name, u.avatar_at AS owner_avatar FROM vault_collections c JOIN users u ON u.id = c.owner WHERE c.id = $1`, [id])).rows[0];
  if (!c) throw httpError(404, 'not_found');
  return c;
}

app.get('/v1/vault/collections/:id', { preHandler: authenticate, ...vaultLimit }, async (req) => {
  await member(req);
  const c = await collectionOf(req.params.id);
  const e = await pool.query(
    `SELECT e.*, i.title AS item_title, i.platform AS item_platform, i.kind AS item_kind, i.status AS item_status, i.owner AS item_owner
       FROM vault_collection_entries e LEFT JOIN vault_items i ON i.id = e.item_id WHERE e.collection_id = $1 ORDER BY e.created_at`, [c.id]);
  return {
    collection: { ...collectionRow(c), count: e.rowCount, cover: e.rows.find((x) => x.photo)?.photo ?? null },
    mine: c.owner === req.userId,
    entries: e.rows.map((x) => {
      // a link to a file shows only when that file is in the open library (or is the viewer's own)
      const linkOk = x.item_id && ((x.item_kind === 'open' && x.item_status === 'approved') || x.item_owner === req.userId);
      return {
        id: x.id, title: x.title || x.item_title || '', note: x.note, photo: x.photo,
        platform: x.platform || x.item_platform, platformName: PLATFORM_NAMES[x.platform || x.item_platform] ?? null,
        itemId: linkOk ? x.item_id : null, createdAt: x.created_at,
      };
    }),
  };
});

app.delete('/v1/vault/collections/:id', { preHandler: authenticate }, async (req) => {
  const m = await member(req);
  const c = await collectionOf(req.params.id);
  if (c.owner !== req.userId && !can(m, 'moderate')) throw httpError(403, 'forbidden');
  const photos = await pool.query('SELECT photo FROM vault_collection_entries WHERE collection_id = $1 AND photo IS NOT NULL', [c.id]);
  await pool.query('DELETE FROM vault_collections WHERE id = $1', [c.id]);
  for (const p of photos.rows) await diskRemove(photoPath(p.photo)).catch(() => {});
  return { ok: true };
});

app.post('/v1/vault/collections/:id/entries', { preHandler: authenticate, config: { rateLimit: { max: 60, timeWindow: '1 minute' } } }, async (req) => {
  await member(req);
  const c = await collectionOf(req.params.id);
  if (c.owner !== req.userId) throw httpError(403, 'forbidden');
  const b = req.body ?? {};
  const title = String(b.title ?? '').trim().slice(0, 200);
  const note = String(b.note ?? '').trim().slice(0, 2000) || null;
  const photo = typeof b.photo === 'string' && UUID_RE.test(b.photo) ? b.photo : null;
  const platform = typeof b.platform === 'string' && PLATFORM_NAMES[b.platform] ? b.platform : null;
  const itemId = typeof b.itemId === 'string' && UUID_RE.test(b.itemId) ? b.itemId : null;
  if (!title && !itemId) throw httpError(400, 'invalid_title');
  const n = await pool.query('SELECT count(*)::int AS n FROM vault_collection_entries WHERE collection_id = $1', [c.id]);
  if (n.rows[0].n >= 500) throw httpError(409, 'too_many');
  const r = await pool.query(
    `INSERT INTO vault_collection_entries (collection_id, item_id, title, note, photo, platform) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
    [c.id, itemId, title || null, note, photo, platform]);
  return { id: r.rows[0].id };
});

app.delete('/v1/vault/collections/:id/entries/:eid', { preHandler: authenticate }, async (req) => {
  await member(req);
  const c = await collectionOf(req.params.id);
  if (c.owner !== req.userId) throw httpError(403, 'forbidden');
  if (!UUID_RE.test(req.params.eid)) throw httpError(404, 'not_found');
  const r = await pool.query('DELETE FROM vault_collection_entries WHERE id = $1 AND collection_id = $2 RETURNING photo', [req.params.eid, c.id]);
  if (r.rows[0]?.photo) await diskRemove(photoPath(r.rows[0].photo)).catch(() => {});
  return { ok: true };
});

// Photos for collections (JPEG, up to 600 KB: the app shrinks them first). Kept on the Disk too.
app.post('/v1/vault/photos', { preHandler: authenticate, config: { rateLimit: { max: 30, timeWindow: '1 minute' } } }, async (req) => {
  await member(req);
  const buf = req.body;
  if (!Buffer.isBuffer(buf) || buf.length < 100 || buf[0] !== 0xff || buf[1] !== 0xd8) throw httpError(400, 'invalid_image');
  const id = crypto.randomUUID();
  await ensureFolder('app:/photos');
  const up = await disk('GET', '/resources/upload', { path: photoPath(id), overwrite: 'true' });
  const r = await fetch(up.href, { method: 'PUT', body: buf, signal: AbortSignal.timeout(30000) });
  if (!r.ok) throw httpError(502, 'disk_error');
  return { id };
});

const photoLinks = new Map(); // id -> { href, until }
app.get('/v1/vault/photos/:id', { preHandler: authenticate, config: { rateLimit: { max: 300, timeWindow: '1 minute' } } }, async (req, reply) => {
  await member(req);
  if (!UUID_RE.test(req.params.id)) throw httpError(404, 'not_found');
  let l = photoLinks.get(req.params.id);
  if (!l || l.until < Date.now()) {
    try { l = { href: await downloadHref(photoPath(req.params.id)), until: Date.now() + 20 * 60 * 1000 }; } catch (e) { if (e.diskStatus === 404) throw httpError(404, 'not_found'); throw e; }
    photoLinks.set(req.params.id, l);
  }
  return reply.redirect(l.href, 302);
});

// ---------------------------------------------------------------- admin panel

app.get('/v1/vault/admin/queue', { preHandler: authenticate }, async (req) => {
  await member(req, 'moderate');
  const r = await pool.query(`${ITEM_SELECT} WHERE i.status = 'pending' ORDER BY i.proposed_at NULLS LAST, i.created_at`);
  const items = [];
  for (const x of r.rows) {
    const same = await pool.query(
      `SELECT id, title, region, version FROM vault_items WHERE kind = 'open' AND status = 'approved' AND platform = $1 AND lower(title) = lower($2) LIMIT 5`,
      [x.platform, x.title]);
    items.push({ ...itemRow(x, req.userId), similar: same.rows });
  }
  return { items };
});

app.post('/v1/vault/admin/items/:id/approve', { preHandler: authenticate }, async (req) => {
  await member(req, 'moderate');
  if (!UUID_RE.test(req.params.id)) throw httpError(404, 'not_found');
  const x = (await pool.query("SELECT * FROM vault_items WHERE id = $1 AND status = 'pending'", [req.params.id])).rows[0];
  if (!x) throw httpError(404, 'not_found');
  const dup = await pool.query("SELECT id FROM vault_items WHERE sha256 = $1 AND kind = 'open' AND status = 'approved'", [x.sha256]);
  if (dup.rowCount) throw httpError(409, 'already_open', { openId: dup.rows[0].id });
  await pool.query(
    `UPDATE vault_items SET kind = 'open', status = 'approved', reviewed_by = $2, reviewed_at = now(), reject_reason = NULL WHERE id = $1`, [x.id, req.userId]);
  // a newcomer whose first file is accepted becomes a member and gets invites
  const s = await settings();
  await pool.query("UPDATE vault_members SET role = 'member', invites_left = $2 WHERE user_id = $1 AND role = 'newbie'", [x.owner, s.memberInvites]);
  return { ok: true };
});

app.post('/v1/vault/admin/items/:id/reject', { preHandler: authenticate }, async (req) => {
  await member(req, 'moderate');
  if (!UUID_RE.test(req.params.id)) throw httpError(404, 'not_found');
  const reason = String(req.body?.reason ?? '').trim().slice(0, 500) || null;
  // the file goes back to the owner's personal collection
  await pool.query(
    `UPDATE vault_items SET kind = 'personal', status = 'private', reject_reason = $2, reviewed_by = $3, reviewed_at = now() WHERE id = $1`,
    [req.params.id, reason, req.userId]);
  return { ok: true };
});

// Take a file out of the open library (it returns to its owner's personal collection).
app.post('/v1/vault/admin/items/:id/unpublish', { preHandler: authenticate }, async (req) => {
  await member(req, 'moderate');
  if (!UUID_RE.test(req.params.id)) throw httpError(404, 'not_found');
  const reason = String(req.body?.reason ?? '').trim().slice(0, 500) || null;
  await pool.query(
    `UPDATE vault_items SET kind = 'personal', status = 'private', reject_reason = $2, reviewed_by = $3, reviewed_at = now() WHERE id = $1 AND kind = 'open'`,
    [req.params.id, reason, req.userId]);
  return { ok: true };
});

app.get('/v1/vault/admin/members', { preHandler: authenticate }, async (req) => {
  await member(req, 'moderate');
  const r = await pool.query(
    `SELECT m.*, ${NAME_SQL} AS name, u.email, u.avatar_at,
            (SELECT count(*) FROM vault_items i WHERE i.owner = m.user_id)::int AS uploads,
            (SELECT coalesce(sum(f.size), 0) FROM (SELECT DISTINCT sha256 FROM vault_items i WHERE i.owner = m.user_id) d JOIN vault_files f ON f.sha256 = d.sha256)::bigint AS used
       FROM vault_members m JOIN users u ON u.id = m.user_id ORDER BY m.banned, array_position(ARRAY['creator','admin','moderator','member','newbie'], m.role), m.joined_at`);
  return {
    items: r.rows.map((x) => ({
      id: x.user_id, name: x.name, email: x.email, avatarVersion: avatarVersion(x.avatar_at), role: x.role, banned: x.banned,
      invitesLeft: x.invites_left, joinedAt: x.joined_at, uploads: x.uploads, used: Number(x.used), canDownload: mayDownload(x),
    })),
  };
});

app.put('/v1/vault/admin/members/:id', { preHandler: authenticate }, async (req) => {
  const m = await member(req, 'manage');
  if (!UUID_RE.test(req.params.id) || req.params.id === req.userId) throw httpError(400, 'invalid_user');
  const t = (await pool.query('SELECT role FROM vault_members WHERE user_id = $1', [req.params.id])).rows[0];
  if (!t) throw httpError(404, 'not_found');
  if (t.role === 'creator' || (t.role === 'admin' && m.role !== 'creator')) throw httpError(403, 'forbidden');
  const b = req.body ?? {};
  if (b.role !== undefined) {
    if (!ROLES.includes(b.role) || b.role === 'creator' || (b.role === 'admin' && m.role !== 'creator')) throw httpError(400, 'invalid_role');
    await pool.query('UPDATE vault_members SET role = $2 WHERE user_id = $1', [req.params.id, b.role]);
  }
  if (Number.isInteger(b.invitesLeft) && b.invitesLeft >= 0 && b.invitesLeft <= 100) {
    await pool.query('UPDATE vault_members SET invites_left = $2 WHERE user_id = $1', [req.params.id, b.invitesLeft]);
  }
  if (typeof b.banned === 'boolean') await pool.query('UPDATE vault_members SET banned = $2 WHERE user_id = $1', [req.params.id, b.banned]);
  return { ok: true };
});

// The Creator or a moderator allows (or stops) a member's downloads from the open library.
app.put('/v1/vault/admin/members/:id/download', { preHandler: authenticate }, async (req) => {
  await member(req, 'moderate');
  if (!UUID_RE.test(req.params.id)) throw httpError(400, 'invalid_user');
  await pool.query('UPDATE vault_members SET can_download = $2 WHERE user_id = $1', [req.params.id, req.body?.allowed === true]);
  return { ok: true };
});

app.get('/v1/vault/admin/requests', { preHandler: authenticate }, async (req) => {
  await member(req, 'manage');
  const r = await pool.query(
    `SELECT q.*, ${NAME_SQL} AS name, u.email, u.avatar_at, u.created_at AS since,
            (SELECT count(*) FROM user_games g WHERE g.user_id = q.user_id AND g.status IS NOT NULL)::int AS games
       FROM vault_requests q JOIN users u ON u.id = q.user_id WHERE q.status = 'pending' ORDER BY q.created_at`);
  return {
    items: r.rows.map((x) => ({ id: x.user_id, name: x.name, email: x.email, avatarVersion: avatarVersion(x.avatar_at), message: x.message, createdAt: x.created_at, since: x.since, games: x.games })),
  };
});

app.post('/v1/vault/admin/requests/:id/:decision', { preHandler: authenticate }, async (req) => {
  await member(req, 'manage');
  if (!UUID_RE.test(req.params.id)) throw httpError(404, 'not_found');
  const d = req.params.decision;
  if (d !== 'approve' && d !== 'reject') throw httpError(404, 'not_found');
  await pool.query(`UPDATE vault_requests SET status = $2, decided_by = $3, decided_at = now() WHERE user_id = $1`, [req.params.id, d === 'approve' ? 'approved' : 'rejected', req.userId]);
  if (d === 'approve') {
    await pool.query(
      `INSERT INTO vault_members (user_id, role, invited_by) VALUES ($1, 'newbie', $2)
       ON CONFLICT (user_id) DO UPDATE SET banned = false`, [req.params.id, req.userId]);
  }
  return { ok: true };
});

app.get('/v1/vault/admin/settings', { preHandler: authenticate }, async (req) => {
  await member(req, 'manage');
  const s = await settings();
  const files = await pool.query('SELECT count(*)::int AS n, coalesce(sum(size), 0)::bigint AS bytes FROM vault_files');
  let info = null;
  if (diskConfigured()) info = await disk('GET', '').catch(() => null);
  return {
    ...s,
    storage: {
      files: files.rows[0].n, bytes: Number(files.rows[0].bytes), configured: diskConfigured(),
      free: info ? Number(info.total_space) - Number(info.used_space) : null, total: info ? Number(info.total_space) : null,
      maxFile: MAX_FILE, userQuota: USER_QUOTA,
    },
  };
});

app.put('/v1/vault/admin/settings', { preHandler: authenticate }, async (req) => {
  await member(req, 'manage');
  const b = req.body ?? {};
  if (typeof b.requestsOpen === 'boolean') {
    await pool.query(`INSERT INTO vault_settings (key, value) VALUES ('requests_open', $1) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, [JSON.stringify(b.requestsOpen)]);
  }
  if (Number.isInteger(b.memberInvites) && b.memberInvites >= 0 && b.memberInvites <= 50) {
    await pool.query(`INSERT INTO vault_settings (key, value) VALUES ('member_invites', $1) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, [JSON.stringify(b.memberInvites)]);
  }
  return settings();
});

// uploads that were started but never finished
setInterval(async () => {
  try {
    const r = await pool.query("DELETE FROM vault_uploads WHERE created_at < now() - interval '6 hours' RETURNING id");
    for (const x of r.rows) await diskRemove(incomingPath(x.id)).catch(() => {});
  } catch { /* nothing to clean */ }
}, 3600 * 1000).unref();
