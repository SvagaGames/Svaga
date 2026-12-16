// "Invite a friend": every player has a personal code and link. A newcomer who joins with it (or types the
// code within 14 days of signing up) becomes friends with the inviter at once; both unlock the 🤝 badge,
// five friends brought in unlock 🎉. The link opens a small page with the code and the download button.
import crypto from 'node:crypto';
import { app, pool, authenticate, httpError, notify, NAME_SQL } from './core.js';
import { evaluateLater } from './achievements.js';

const DOWNLOAD = 'https://svagagames.github.io/svaga-archive/';
const CODE_RE = /^[A-Z0-9]{6}$/;
const REDEEM_DAYS = 14;
const newCode = () => {
  const abc = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  return Array.from(crypto.randomBytes(6), (b) => abc[b % abc.length]).join('');
};
const base = (req) => process.env.PUBLIC_URL || `https://${String(req.headers.host ?? '').split(':')[0]}:8443`;

async function codeOf(userId) {
  const cur = (await pool.query('SELECT invite_code FROM users WHERE id = $1', [userId])).rows[0]?.invite_code;
  if (cur) return cur;
  for (let i = 0; i < 8; i++) {
    const c = newCode();
    const r = await pool.query(
      'UPDATE users SET invite_code = $2 WHERE id = $1 AND invite_code IS NULL AND NOT EXISTS (SELECT 1 FROM users WHERE invite_code = $2) RETURNING invite_code',
      [userId, c]);
    if (r.rowCount) return c;
  }
  throw httpError(500, 'no_code');
}

app.get('/v1/me/invite', { preHandler: authenticate }, async (req) => {
  const code = await codeOf(req.userId);
  const me = (await pool.query(
    `SELECT u.invited_by, u.created_at, ${NAME_SQL.replaceAll('u.', 'i.')} AS by_name
       FROM users u LEFT JOIN users i ON i.id = u.invited_by WHERE u.id = $1`, [req.userId])).rows[0];
  const invited = (await pool.query('SELECT count(*)::int AS n FROM users WHERE invited_by = $1 AND banned_at IS NULL', [req.userId])).rows[0].n;
  const canRedeem = !me.invited_by && Date.now() - new Date(me.created_at).getTime() < REDEEM_DAYS * 86400000;
  return { code, link: `${base(req)}/i/${code}`, invited, invitedBy: me.invited_by ? me.by_name : null, canRedeem };
});

export async function redeemInvite(userId, raw) {
  const code = String(raw ?? '').trim().toUpperCase();
  if (!CODE_RE.test(code)) throw httpError(400, 'invalid_invite');
  const me = (await pool.query('SELECT invited_by, created_at FROM users WHERE id = $1', [userId])).rows[0];
  if (me.invited_by) throw httpError(409, 'already_invited');
  if (Date.now() - new Date(me.created_at).getTime() > REDEEM_DAYS * 86400000) throw httpError(403, 'invite_too_late');
  const host = (await pool.query('SELECT id FROM users WHERE invite_code = $1 AND banned_at IS NULL', [code])).rows[0];
  if (!host) throw httpError(404, 'invalid_invite');
  if (host.id === userId) throw httpError(400, 'own_invite');
  await pool.query('UPDATE users SET invited_by = $2 WHERE id = $1 AND invited_by IS NULL', [userId, host.id]);
  // friends at once, whoever asked first
  await pool.query(
    `INSERT INTO friendships (requester, addressee, status, accepted_at) VALUES ($1, $2, 'accepted', now())
     ON CONFLICT (requester, addressee) DO UPDATE SET status = 'accepted', accepted_at = now()`, [host.id, userId]);
  await pool.query(`DELETE FROM friendships WHERE requester = $1 AND addressee = $2`, [userId, host.id]);
  const name = (await pool.query(`SELECT ${NAME_SQL} AS name FROM users u WHERE u.id = $1`, [userId])).rows[0]?.name;
  await notify(host.id, 'invite_joined', { userId, name }).catch(() => {});
  evaluateLater(userId);
  evaluateLater(host.id);
  const hostName = (await pool.query(`SELECT ${NAME_SQL} AS name FROM users u WHERE u.id = $1`, [host.id])).rows[0]?.name;
  return { ok: true, friend: { id: host.id, name: hostName } };
}

app.post('/v1/me/invite/redeem', { preHandler: authenticate, config: { rateLimit: { max: 10, timeWindow: '1 minute' } } }, async (req) =>
  redeemInvite(req.userId, req.body?.code));

// the page behind the link: who invites, the code, the download button
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
app.get('/i/:code', { config: { rateLimit: { max: 60, timeWindow: '1 minute' } } }, async (req, reply) => {
  const code = String(req.params.code).toUpperCase();
  const ru = /^(ru|uk|be|kk)/i.test(String(req.headers['accept-language'] ?? 'ru'));
  const host = CODE_RE.test(code)
    ? (await pool.query(`SELECT ${NAME_SQL} AS name FROM users u WHERE u.invite_code = $1 AND u.banned_at IS NULL`, [code])).rows[0]
    : null;
  reply.type('text/html; charset=utf-8')
    .header('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; img-src https: data:; base-uri 'none'; form-action 'none'")
    .header('Referrer-Policy', 'no-referrer');
  if (!host) reply.code(404);
  const t = ru
    ? { title: host ? `${host.name} зовёт тебя в Svaga Archive` : 'Svaga Archive', lead: 'Веди библиотеку игр, получай достижения, проходи сезоны и сравнивай прохождения с друзьями.',
      step: 'Установи приложение, создай аккаунт и введи код в «Профиль → Пригласить друга» — вы сразу станете друзьями и оба получите значок 🤝.',
      code: 'Код приглашения', btn: 'Скачать Svaga Archive', open: 'Уже установлено? Открыть', bad: 'Это приглашение не найдено, но приложение можно скачать и так.' }
    : { title: host ? `${host.name} invites you to Svaga Archive` : 'Svaga Archive', lead: 'Keep your game library, earn achievements, play seasons and compare with friends.',
      step: 'Install the app, create an account and enter the code in Profile → Invite a friend — you become friends at once and both get the 🤝 badge.',
      code: 'Invite code', btn: 'Get Svaga Archive', open: 'Already installed? Open', bad: 'This invite was not found, but you can still get the app.' };
  return `<!DOCTYPE html><html lang="${ru ? 'ru' : 'en'}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(t.title)}</title><meta property="og:title" content="${esc(t.title)}"><meta property="og:description" content="${esc(t.lead)}">
<meta name="theme-color" content="#0E1016"><style>
body{margin:0;background:#0E1016;color:#F3F5F9;font:16px/1.5 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
.w{max-width:520px;margin:0 auto;padding:40px 20px;text-align:center}.f{font-size:64px}h1{font-size:26px;line-height:1.2;margin:12px 0}
p{color:#9AA3B5}.c{margin:24px 0;padding:18px;border-radius:20px;background:#14171F;border:1px solid rgba(62,224,255,.4)}
.c b{display:block;font-size:34px;letter-spacing:6px;color:#3EE0FF;margin-top:6px}.btn{display:inline-block;margin-top:8px;padding:14px 26px;border-radius:14px;background:#3EE0FF;color:#0E1016;font-weight:800;text-decoration:none}
a.s{display:block;margin-top:16px;color:#3EE0FF;text-decoration:none}</style></head><body><div class="w"><div class="f">🦊🎮</div>
<h1>${esc(t.title)}</h1><p>${esc(t.lead)}</p>
${host ? `<div class="c">${esc(t.code)}<b>${esc(code)}</b></div><p>${esc(t.step)}</p>` : `<p>${esc(t.bad)}</p>`}
<a class="btn" href="${DOWNLOAD}">${esc(t.btn)}</a>
${host ? `<a class="s" href="svagaarchive://invite?code=${esc(code)}">${esc(t.open)}</a>` : ''}</div></body></html>`;
});
