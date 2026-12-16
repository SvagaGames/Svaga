// Svaga ID: sign-in with Google, Yandex ID and VK ID, and linking of those accounts to an existing user.
// The app opens /v1/auth/oauth/:provider/start in the system browser. The provider sends the user back to the
// callback below, which answers with a small page that opens svagaarchive://auth?code=... in the app.
// The app then swaps the one-time code for normal Svaga tokens (POST /v1/auth/oauth/exchange).
import crypto from 'node:crypto';
import { app, pool, env, httpError, sha256, authenticate, authLimit, issueTokens, userState } from './core.js';

const PUBLIC_URL = (process.env.PUBLIC_URL ?? 'https://103-114-43-66.sslip.io:8443').replace(/\/+$/, '');
const APP_SCHEME = 'svagaarchive://auth';
// Svaga Movies and Svaga Books sign in on their own: the browser returns to the app that started the sign-in
const APP_SCHEMES = { movies: 'svagamovies://auth', books: 'svagabooks://auth' };
const schemeOf = (app) => APP_SCHEMES[app] ?? APP_SCHEME;
const b64url = (buf) => buf.toString('base64url');

const PROVIDERS = {
  google: {
    id: process.env.GOOGLE_CLIENT_ID ?? '', secret: process.env.GOOGLE_CLIENT_SECRET ?? '',
    authorize: 'https://accounts.google.com/o/oauth2/v2/auth',
    scope: 'openid email profile',
    async profile(code, redirectUri) {
      const t = await postForm('https://oauth2.googleapis.com/token', {
        code, client_id: this.id, client_secret: this.secret, redirect_uri: redirectUri, grant_type: 'authorization_code',
      });
      const u = await getJson('https://openidconnect.googleapis.com/v1/userinfo', { Authorization: `Bearer ${t.access_token}` });
      return { subject: String(u.sub), email: u.email_verified ? u.email : null, emailVerified: Boolean(u.email_verified), name: u.name || u.given_name || null };
    },
  },
  yandex: {
    id: process.env.YANDEX_CLIENT_ID ?? '', secret: process.env.YANDEX_CLIENT_SECRET ?? '',
    authorize: 'https://oauth.yandex.ru/authorize',
    scope: 'login:email login:info',
    async profile(code, redirectUri) {
      const t = await postForm('https://oauth.yandex.ru/token', {
        grant_type: 'authorization_code', code, client_id: this.id, client_secret: this.secret,
      });
      const u = await getJson('https://login.yandex.ru/info?format=json', { Authorization: `OAuth ${t.access_token}` });
      return {
        subject: String(u.id), email: u.default_email || null, emailVerified: Boolean(u.default_email),
        name: u.display_name || u.real_name || u.login || null,
      };
    },
  },
  vk: {
    id: process.env.VK_CLIENT_ID ?? '', secret: '',
    authorize: 'https://id.vk.com/authorize',
    scope: 'email',
    pkce: true,
    async profile(code, redirectUri, extra) {
      const t = await postForm('https://id.vk.com/oauth2/auth', {
        grant_type: 'authorization_code', code, code_verifier: extra.verifier, client_id: this.id,
        device_id: extra.deviceId ?? '', redirect_uri: redirectUri, state: extra.state,
      });
      const r = await postForm('https://id.vk.com/oauth2/user_info', { client_id: this.id, access_token: t.access_token });
      const u = r.user ?? {};
      const name = [u.first_name, u.last_name].filter(Boolean).join(' ') || null;
      // VK does not promise the address is confirmed: it is kept, but never used to find an existing account
      return { subject: String(u.user_id ?? t.user_id), email: u.email || t.email || null, emailVerified: false, name };
    },
  },
};

// This server cannot reach Yandex (the hoster drops the traffic). Then the phone talks to Yandex instead:
// Yandex gives the app a token, the app asks Yandex for the profile as a JWT signed with our client secret,
// and the server only checks that signature - no connection to Yandex needed. YANDEX_VIA_APP=0 turns it off.
const YANDEX_VIA_APP = (process.env.YANDEX_VIA_APP ?? '1') !== '0';

// Yandex sign-in is off until it is checked end to end; YANDEX_ENABLED=1 in .env turns it on.
const YANDEX_ON = process.env.YANDEX_ENABLED === '1';
const enabled = (p) => Boolean(PROVIDERS[p]?.id && (PROVIDERS[p].secret || PROVIDERS[p].pkce)) && (p !== 'yandex' || YANDEX_ON);
export const providersEnabled = () => Object.keys(PROVIDERS).filter(enabled);
/** Providers the app shows with an "not enabled on the server yet" note. */
export const providersPaused = () => ['yandex'].filter((p) => !enabled(p));

// plain HTTP helpers (kept tiny so tests can stub global fetch)
async function readJson(res, what) {
  const text = await res.text();
  let body = null;
  try { body = text ? JSON.parse(text) : null; } catch { /* not json */ }
  if (!res.ok || !body) {
    app.log.warn({ what, status: res.status, body: text.slice(0, 300) }, 'oauth provider error');
    const e = httpError(502, 'provider_error');
    // short reason from the provider (e.g. invalid_client, bad_verification_code) — shown on the result page, no secrets
    e.reason = String(body?.error ?? body?.error_description ?? `http_${res.status}`).replace(/[^\w .:-]/g, '').slice(0, 60);
    throw e;
  }
  return body;
}
async function postForm(url, data) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
    body: new URLSearchParams(data).toString(),
    signal: AbortSignal.timeout(12000),
  });
  return readJson(res, url);
}
async function getJson(url, headers) {
  const res = await fetch(url, { headers: { accept: 'application/json', ...headers }, signal: AbortSignal.timeout(12000) });
  return readJson(res, url);
}

// A provider can have its own public address (VK ID does not accept ports, so it goes through port 443).
const baseOf = (provider) => (process.env[`${provider.toUpperCase()}_PUBLIC_URL`] ?? PUBLIC_URL).replace(/\/+$/, '');
// ..._REDIRECT_URI sets the whole address, e.g. a relay page on GitHub Pages that forwards the answer here.
const redirectUriOf = (provider) =>
  process.env[`${provider.toUpperCase()}_REDIRECT_URI`] ?? `${baseOf(provider)}/v1/auth/oauth/${provider}/callback`;

/**
 * extra.deviceCode: the sign-in started on a PC, the web or Svaga Life (they show a code and wait); the browser
 * finishes it and the waiting app gets its session. extra.ret = 'page': no return to Svaga Archive, just a page.
 */
async function startFlow(provider, mode, userId, extra = {}) {
  const p = PROVIDERS[provider];
  if (!p || !enabled(provider)) throw httpError(404, 'provider_disabled');
  const state = b64url(crypto.randomBytes(24));
  const verifier = p.pkce ? b64url(crypto.randomBytes(48)) : null;
  await pool.query(
    `INSERT INTO oauth_states (state, provider, mode, user_id, verifier, expires_at, device_code, ret, app_challenge, app)
     VALUES ($1, $2, $3, $4, $5, now() + interval '10 minutes', $6, $7, $8, $9)`,
    [state, provider, mode, userId ?? null, verifier, extra.deviceCode ?? null, extra.ret ?? null, extra.appChallenge ?? null, extra.app ?? null]);
  const viaApp = provider === 'yandex' && YANDEX_VIA_APP;
  const q = new URLSearchParams({
    client_id: p.id, response_type: viaApp ? 'token' : 'code', redirect_uri: redirectUriOf(provider), scope: p.scope, state,
  });
  if (provider === 'google') q.set('prompt', 'select_account');
  if (provider === 'yandex') q.set('force_confirm', 'yes');
  if (p.pkce) {
    q.set('code_challenge', b64url(crypto.createHash('sha256').update(verifier).digest()));
    q.set('code_challenge_method', 'S256');
  }
  return `${p.authorize}?${q}`;
}

app.get('/v1/auth/providers', async () => ({ providers: providersEnabled(), paused: providersPaused() }));

app.get('/v1/auth/oauth/:provider/start', authLimit, async (req, reply) => {
  let deviceCode = null;
  if (req.query?.device) {
    deviceCode = cleanCode(req.query.device);
    const ok = deviceCode.length === 8 && (await pool.query(
      'SELECT 1 FROM device_logins WHERE code = $1 AND user_id IS NULL AND expires_at > now()', [deviceCode])).rowCount;
    if (!ok) return reply.type('text/html; charset=utf-8').send(page('Код входа устарел', 'Начни вход в приложении заново.'));
  }
  const cc = typeof req.query?.cc === 'string' && /^[A-Za-z0-9_-]{43}$/.test(req.query.cc) ? req.query.cc : null;
  const url = await startFlow(req.params.provider, 'login', null, { deviceCode, appChallenge: cc, app: APP_SCHEMES[req.query?.app] ? req.query.app : null });
  return reply.redirect(url, 302);
});

// linking needs a signed-in user, so the app asks for the URL first; ret = 'page' for apps other than Archive on a phone
app.post('/v1/me/identities/:provider/start', { preHandler: authenticate, ...authLimit }, async (req) => ({
  url: await startFlow(req.params.provider, 'link', req.userId, { ret: req.body?.ret === 'page' ? 'page' : null }),
}));

const page = (title, body, link) => `<!doctype html><html lang="ru"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>Svaga Archive</title>
<style>body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#0c1424;color:#e9eff8;font-family:system-ui,sans-serif;text-align:center}
div{padding:24px;max-width:420px}a{display:inline-block;margin-top:18px;padding:12px 18px;border:2px solid #3ee0ff;color:#3ee0ff;text-decoration:none;font-weight:700}</style></head>
<body><div><h2>${title}</h2><p>${body}</p>${link ? `<a href="${link}">Открыть приложение</a><script>setTimeout(function(){location.href=${JSON.stringify(link)}},300)</script>` : ''}</div></body></html>`;

// ---------- confirming in the browser ----------
// A sign-in for another device (PC, web, Svaga Life) and linking a service from outside the phone app finish with
// an explicit "yes" on a page that names the device or the account: a link someone else started and sent you
// cannot quietly log them into your account or tie your Google to theirs.
const pendingConfirms = new Map();
const CONFIRM_TTL = 5 * 60 * 1000;
const escHtml = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function newConfirm(data) {
  const now = Date.now();
  for (const [k, v] of pendingConfirms) if (v.exp < now) pendingConfirms.delete(k);
  if (pendingConfirms.size > 5000) pendingConfirms.clear();
  const token = b64url(crypto.randomBytes(24));
  pendingConfirms.set(token, { ...data, exp: now + CONFIRM_TTL });
  return token;
}

const confirmPage = (token, title, lines, okText) => `<!doctype html><html lang="ru"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>Svaga Archive</title>
<style>body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#0c1424;color:#e9eff8;font-family:system-ui,sans-serif;text-align:center}
div{padding:24px;max-width:440px}p{color:#b9c3d6}.code{font:700 28px ui-monospace,monospace;letter-spacing:4px;color:#3ee0ff;margin:10px 0}
.warn{color:#ffb547;font-size:14px}button{margin:8px;padding:12px 20px;border-radius:10px;font-weight:700;font-size:16px;cursor:pointer}
.ok{background:#3ee0ff;color:#0c1424;border:0}.no{background:none;color:#e9eff8;border:2px solid #5a6680}</style></head>
<body><div><h2>${escHtml(title)}</h2>${lines.map((l) => (l.code ? `<div class="code">${escHtml(l.code)}</div>` : `<p class="${l.warn ? 'warn' : ''}">${escHtml(l.text)}</p>`)).join('')}
<form method="post" action="/v1/auth/confirm"><input type="hidden" name="token" value="${escHtml(token)}">
<button class="ok" name="act" value="ok">${escHtml(okText)}</button><button class="no" name="act" value="no">Отмена</button></form></div></body></html>`;

const sendHtml = (reply, html) => reply.type('text/html; charset=utf-8')
  .header('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'")
  .header('Referrer-Policy', 'no-referrer').header('Cache-Control', 'no-store').send(html);

app.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'string', bodyLimit: 4096 },
  (req, body, done) => done(null, Object.fromEntries(new URLSearchParams(body))));

app.post('/v1/auth/confirm', { config: { rateLimit: { max: 20, timeWindow: '1 minute' } } }, async (req, reply) => {
  const token = typeof req.body?.token === 'string' ? req.body.token : '';
  const c = pendingConfirms.get(token);
  pendingConfirms.delete(token);
  if (!c || c.exp < Date.now()) return sendHtml(reply, page('Ссылка устарела', 'Начни заново в приложении.'));
  if (req.body?.act !== 'ok') return sendHtml(reply, page('Отменено', 'Ничего не изменилось. Эту вкладку можно закрыть.'));
  if (c.kind === 'device') {
    const r = await pool.query(
      `UPDATE device_logins SET user_id = $2, approved_at = now()
        WHERE code = $1 AND user_id IS NULL AND expires_at > now() RETURNING name`, [c.code, c.userId]);
    return sendHtml(reply, r.rowCount
      ? page('Вход выполнен', 'Вернись в приложение — вход завершится сам. Эту вкладку можно закрыть.')
      : page('Код входа устарел', 'Начни вход в приложении заново.'));
  }
  if (c.kind === 'link') {
    const owner = (await pool.query('SELECT user_id FROM identities WHERE provider = $1 AND subject = $2', [c.provider, c.subject])).rows[0];
    if (owner && owner.user_id !== c.userId) return sendHtml(reply, page('Не привязано', 'Этот аккаунт уже привязан к другому профилю.'));
    if (!owner) {
      await pool.query('INSERT INTO identities (provider, subject, user_id, email, name) VALUES ($1, $2, $3, $4, $5)',
        [c.provider, c.subject, c.userId, c.email, c.name]);
    }
    return sendHtml(reply, page('Аккаунт привязан', 'Вернись в приложение — всё обновится само. Эту вкладку можно закрыть.'));
  }
  return sendHtml(reply, page('Ссылка устарела', 'Начни заново в приложении.'));
});

const accountLabel = async (userId) => {
  const u = (await pool.query('SELECT display_name, email FROM users WHERE id = $1', [userId])).rows[0];
  if (!u) return '';
  const mail = u.email && !u.email.endsWith('@id.svaga.invalid') ? u.email.replace(/^(.).*(@.*)$/, '$1•••$2') : null;
  return [u.display_name, mail].filter(Boolean).join(' · ');
};
const PROVIDER_TITLE = { google: 'Google', vk: 'VK ID', yandex: 'Яндекс ID' };

const back = (reply, params, text, app) => {
  const link = `${schemeOf(app)}?${new URLSearchParams(params)}`;
  return reply.type('text/html; charset=utf-8').send(page(text, 'Возвращаемся в приложение…', link));
};

async function createUserFromProfile(provider, prof) {
  const mail = prof.email && prof.emailVerified ? prof.email.trim().toLowerCase() : null;
  const placeholder = `${provider}-${prof.subject}@id.svaga.invalid`;
  const name = prof.name ? String(prof.name).trim().slice(0, 40) || null : null;
  const insert = (email) => pool.query(
    `INSERT INTO users (email, password_hash, display_name, role, ach_initialized, email_verified_at)
     VALUES ($1, NULL, $2, CASE WHEN $1 = $3 THEN 'creator' ELSE 'user' END, true, now())
     RETURNING id`,
    [email, name, env.CREATOR_EMAIL || null]);
  try {
    return (await insert(mail && mail.length <= 254 ? mail : placeholder)).rows[0].id;
  } catch (e) {
    if (e.code !== '23505' || !mail) throw e;
    return (await insert(placeholder)).rows[0].id; // the address belongs to another account
  }
}

app.get('/v1/auth/oauth/:provider/callback', { config: { rateLimit: { max: 30, timeWindow: '1 minute' } } }, async (req, reply) => {
  const provider = req.params.provider;
  const { code, state, error, device_id: deviceId } = req.query ?? {};
  if (provider === 'yandex' && YANDEX_VIA_APP && !code && !error) return reply.type('text/html; charset=utf-8').send(tokenPage());
  const st = typeof state === 'string'
    ? (await pool.query('DELETE FROM oauth_states WHERE state = $1 AND provider = $2 AND expires_at > now() RETURNING *', [state, provider])).rows[0]
    : null;
  if (!st || !enabled(provider)) return back(reply, { error: 'expired' }, 'Ссылка устарела');
  if (error || typeof code !== 'string') return back(reply, { error: 'denied' }, 'Вход отменён', st.app);
  let prof;
  try {
    prof = await PROVIDERS[provider].profile(code, redirectUriOf(provider), { verifier: st.verifier, deviceId, state });
    if (!prof.subject || prof.subject === 'undefined') throw new Error('no subject');
  } catch (e) {
    req.log.warn({ err: e?.message, cause: e?.cause?.code ?? e?.cause?.message, reason: e?.reason, provider }, 'oauth profile failed');
    // "fetch failed" hides the real network error in e.cause (ENOTFOUND, ECONNREFUSED, ETIMEDOUT, certificate...)
    const cause = e?.cause?.code ?? e?.cause?.message;
    const why = e?.reason ?? (e?.name === 'TimeoutError' ? 'timeout' : (String(e?.message ?? 'error') + (cause ? ` ${cause}` : '')).replace(/[^\w .:-]/g, '').slice(0, 80));
    return back(reply, { error: 'provider', reason: why }, `Не удалось войти через сервис (${provider}: ${why.replace(/[<>&"]/g, '')})`, st.app);
  }

  const out = await finishSignIn(st, provider, prof);
  if (out.confirm) return sendHtml(reply, out.confirm);
  if (st.device_code || st.ret === 'page') {
    const ok = !out.params.error;
    return reply.type('text/html; charset=utf-8').send(page(out.text,
      ok ? 'Вернись в приложение Svaga — всё завершится само. Эту вкладку можно закрыть.' : 'Вернись в приложение и попробуй ещё раз.'));
  }
  return back(reply, out.params, out.text, st.app);
});

/** Links the account or signs in. Returns the answer for the app: deep-link params and a line of text. */
async function finishSignIn(st, provider, prof) {
  const found = (await pool.query('SELECT user_id FROM identities WHERE provider = $1 AND subject = $2', [provider, prof.subject])).rows[0];

  if (st.mode === 'link') {
    if (found && found.user_id !== st.user_id) return { params: { error: 'taken', mode: 'link' }, text: 'Этот аккаунт уже привязан к другому профилю' };
    if (!found && st.ret === 'page') {
      const token = newConfirm({ kind: 'link', userId: st.user_id, provider, subject: prof.subject, email: prof.email, name: prof.name });
      const who = [prof.name, prof.email].filter(Boolean).join(' · ');
      return {
        params: { confirm: 1 }, text: '', confirm: confirmPage(token, `Привязать ${PROVIDER_TITLE[provider] ?? provider}?`, [
          { text: `${PROVIDER_TITLE[provider] ?? provider}${who ? `: ${who}` : ''}` },
          { text: `к аккаунту Svaga: ${await accountLabel(st.user_id)}` },
          { text: 'Подтверждай, только если привязку начал ты сам в своём приложении.', warn: true },
        ], 'Привязать'),
      };
    }
    if (!found) {
      await pool.query(
        'INSERT INTO identities (provider, subject, user_id, email, name) VALUES ($1, $2, $3, $4, $5)',
        [provider, prof.subject, st.user_id, prof.email, prof.name]);
    }
    return { params: { linked: provider, mode: 'link' }, text: 'Аккаунт привязан' };
  }

  let userId = found?.user_id;
  let attached = false;
  if (!userId && prof.email && prof.emailVerified) {
    // the provider vouches for this e-mail: attach to the existing Svaga account with the same address
    const byMail = (await pool.query('SELECT id, email_verified_at FROM users WHERE email = $1', [prof.email.trim().toLowerCase()])).rows[0];
    if (byMail?.email_verified_at) { userId = byMail.id; attached = true; }
    else if (byMail) {
      // someone registered this address without confirming it: the real owner of the mailbox gets the address,
      // the unconfirmed account keeps working under a placeholder and loses its sessions
      await pool.query("UPDATE users SET email = 'unconfirmed-' || id || '@id.svaga.invalid' WHERE id = $1", [byMail.id]);
      await pool.query('DELETE FROM refresh_tokens WHERE user_id = $1', [byMail.id]);
      await pool.query('DELETE FROM email_confirms WHERE user_id = $1', [byMail.id]);
    }
  }
  if (!userId) userId = await createUserFromProfile(provider, prof);
  if (!found) {
    await pool.query(
      'INSERT INTO identities (provider, subject, user_id, email, name) VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING',
      [provider, prof.subject, userId, prof.email, prof.name]);
  }
  if (attached) {
    // the owner of the mailbox just proved it: whoever else was signed in to this account is signed out
    await pool.query('DELETE FROM refresh_tokens WHERE user_id = $1', [userId]);
  }
  const st2 = await userState(userId);
  if (st2?.banned) return { params: { error: 'banned' }, text: 'Аккаунт заблокирован' };
  if (st.device_code) {
    const d = (await pool.query('SELECT name FROM device_logins WHERE code = $1 AND user_id IS NULL AND expires_at > now()', [st.device_code])).rows[0];
    if (!d) return { params: { error: 'expired' }, text: 'Код входа устарел' };
    const token = newConfirm({ kind: 'device', code: st.device_code, userId });
    const code = `${st.device_code.slice(0, 4)}-${st.device_code.slice(4)}`;
    return {
      params: { confirm: 1 }, text: '', confirm: confirmPage(token, 'Войти на другом устройстве?', [
        { text: `Аккаунт: ${await accountLabel(userId)}` },
        { text: `Устройство: ${d.name}. Код на его экране:` },
        { code },
        { text: 'Подтверждай, только если этот код сейчас показан на твоём экране. Если ссылку прислал кто-то другой — нажми «Отмена».', warn: true },
      ], 'Войти'),
    };
  }
  const one = b64url(crypto.randomBytes(24));
  await pool.query(
    "INSERT INTO oauth_codes (code_hash, user_id, expires_at, app_challenge) VALUES ($1, $2, now() + interval '2 minutes', $3)",
    [sha256(one), userId, st.app_challenge ?? null]);
  return { params: { code: one }, text: 'Вход выполнен' };
}

// ---------- Yandex through the phone ----------
// Yandex sends the token in the address after "#", which never reaches the server: this page hands it to the app.
const tokenPage = () => `<!doctype html><html lang="ru"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>Svaga Archive</title>
<style>body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#0c1424;color:#e9eff8;font-family:system-ui,sans-serif;text-align:center}
div{padding:24px;max-width:420px}a{display:inline-block;margin-top:18px;padding:12px 18px;border:2px solid #3ee0ff;color:#3ee0ff;text-decoration:none;font-weight:700}</style></head>
<body><div><h2 id="t">Возвращаемся в приложение…</h2><a id="a" href="${APP_SCHEME}">Открыть Svaga Archive</a></div><script>
var h=new URLSearchParams(location.hash.slice(1)),q=new URLSearchParams();
if(h.get('access_token')){q.set('provider','yandex');q.set('ytoken',h.get('access_token'));q.set('state',h.get('state')||'');}
else{q.set('error',h.get('error')==='access_denied'?'denied':'provider');q.set('reason','yandex: '+(h.get('error')||'no token'));document.getElementById('t').textContent='Вход отменён';}
var l='${APP_SCHEME}?'+q.toString();document.getElementById('a').href=l;history.replaceState(null,'',location.pathname);setTimeout(function(){location.href=l},200);
</script></body></html>`;

function verifyHs256(jwt, secret) {
  const parts = String(jwt).trim().split('.');
  if (parts.length !== 3) return null;
  const head = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
  if (head.alg !== 'HS256') return null;
  const sig = crypto.createHmac('sha256', secret).update(`${parts[0]}.${parts[1]}`).digest();
  const got = Buffer.from(parts[2], 'base64url');
  if (got.length !== sig.length || !crypto.timingSafeEqual(got, sig)) return null;
  return JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
}

// The app sends the JWT it got from login.yandex.ru/info?format=jwt; it is signed with our client secret.
app.post('/v1/auth/oauth/yandex/jwt', authLimit, async (req) => {
  const { state, jwt } = req.body ?? {};
  if (typeof state !== 'string' || typeof jwt !== 'string' || jwt.length > 8000) throw httpError(400, 'bad_request');
  const st = (await pool.query("DELETE FROM oauth_states WHERE state = $1 AND provider = 'yandex' AND expires_at > now() RETURNING *", [state])).rows[0];
  if (!st || !enabled('yandex')) return { error: 'expired' };
  let c = null;
  try { c = verifyHs256(jwt, PROVIDERS.yandex.secret); } catch { c = null; }
  if (!c || !c.uid) return { error: 'provider', reason: 'yandex: bad signature' };
  const now = Math.floor(Date.now() / 1000);
  if ((c.exp && c.exp < now - 60) || (c.iat && c.iat < now - 600)) return { error: 'provider', reason: 'yandex: expired' };
  const prof = {
    subject: String(c.uid),
    email: c.email || c.default_email || null,
    emailVerified: Boolean(c.email || c.default_email),
    name: c.display_name || c.name || c.login || null,
  };
  const out = await finishSignIn(st, 'yandex', prof);
  return out.params;
});

app.post('/v1/auth/oauth/exchange', authLimit, async (req) => {
  const code = req.body?.code;
  if (typeof code !== 'string' || code.length > 100) throw httpError(400, 'invalid_code');
  const r = await pool.query('DELETE FROM oauth_codes WHERE code_hash = $1 AND expires_at > now() RETURNING user_id, app_challenge', [sha256(code)]);
  if (!r.rowCount) throw httpError(400, 'invalid_code');
  if (r.rows[0].app_challenge) {
    // the app that started the sign-in proves it is the same app that gets the code back
    const v = typeof req.body?.verifier === 'string' ? req.body.verifier : '';
    const got = crypto.createHash('sha256').update(v).digest('base64url');
    const want = r.rows[0].app_challenge;
    if (!v || got.length !== want.length || !crypto.timingSafeEqual(Buffer.from(got), Buffer.from(want))) throw httpError(400, 'invalid_code');
  }
  const userId = r.rows[0].user_id;
  const st = await userState(userId);
  if (!st) throw httpError(400, 'invalid_code');
  if (st.banned) throw httpError(403, 'banned');
  const u = (await pool.query('SELECT id, email, display_name, role FROM users WHERE id = $1', [userId])).rows[0];
  return { user: { id: u.id, email: u.email, displayName: u.display_name, role: u.role }, ...(await issueTokens(userId)) };
});

// Svaga Emulator signs in through Svaga Archive: Archive (already signed in) asks for a separate session for it.
app.post('/v1/auth/handoff', { preHandler: authenticate, ...authLimit }, async (req) => {
  const u = (await pool.query('SELECT id, email, display_name, role FROM users WHERE id = $1', [req.userId])).rows[0];
  if (!u) throw httpError(401, 'unauthorized');
  return { user: { id: u.id, email: u.email, displayName: u.display_name, role: u.role }, ...(await issueTokens(u.id)) };
});

// ---------- linked accounts ----------
app.get('/v1/me/identities', { preHandler: authenticate }, async (req) => {
  const [ids, u] = await Promise.all([
    pool.query('SELECT provider, name, email, created_at FROM identities WHERE user_id = $1 ORDER BY created_at', [req.userId]),
    pool.query('SELECT password_hash IS NOT NULL AS has_password FROM users WHERE id = $1', [req.userId]),
  ]);
  return {
    hasPassword: Boolean(u.rows[0]?.has_password),
    available: providersEnabled(),
    paused: providersPaused(),
    items: ids.rows.map((r) => ({ provider: r.provider, name: r.name, email: r.email, createdAt: r.created_at })),
  };
});

app.delete('/v1/me/identities/:provider', { preHandler: authenticate }, async (req) => {
  const [ids, u] = await Promise.all([
    pool.query('SELECT provider FROM identities WHERE user_id = $1', [req.userId]),
    pool.query('SELECT password_hash IS NOT NULL AS has_password FROM users WHERE id = $1', [req.userId]),
  ]);
  const methods = ids.rowCount + (u.rows[0]?.has_password ? 1 : 0);
  if (methods <= 1) throw httpError(409, 'last_method');
  await pool.query('DELETE FROM identities WHERE user_id = $1 AND provider = $2', [req.userId, req.params.provider]);
  return { ok: true };
});

setInterval(() => {
  pool.query('DELETE FROM oauth_states WHERE expires_at < now()').catch(() => {});
  pool.query('DELETE FROM oauth_codes WHERE expires_at < now()').catch(() => {});
}, 600 * 1000).unref();

// ---------- signing in on a computer with a code from the phone ----------
// The PC app asks for a short code and shows it; the player types it in Svaga Archive on the phone (already signed in);
// the PC app polls and gets its own session. Works for any account, including Google / VK / Yandex ones without a password.
const CODE_ABC = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const newCode = () => Array.from(crypto.randomBytes(8), (b) => CODE_ABC[b % CODE_ABC.length]).join('');
const fmtCode = (c) => `${c.slice(0, 4)}-${c.slice(4)}`;
const cleanCode = (c) => String(c ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8);

app.post('/v1/auth/device/start', authLimit, async (req) => {
  const name = String(req.body?.name ?? 'ПК').trim().slice(0, 60) || 'ПК';
  const poll = b64url(crypto.randomBytes(32));
  await pool.query("DELETE FROM device_logins WHERE expires_at < now() - interval '1 hour'");
  for (let i = 0; i < 5; i++) {
    const code = newCode();
    const r = await pool.query(
      `INSERT INTO device_logins (code, poll_hash, name, expires_at) VALUES ($1, $2, $3, now() + interval '10 minutes')
       ON CONFLICT (code) DO NOTHING`, [code, sha256(poll), name]);
    if (r.rowCount) return { code: fmtCode(code), pollToken: poll, expiresIn: 600, interval: 3 };
  }
  throw httpError(503, 'try_again');
});

app.post('/v1/auth/device/poll', { config: { rateLimit: { max: 40, timeWindow: '1 minute' } } }, async (req) => {
  const poll = req.body?.pollToken;
  if (typeof poll !== 'string' || poll.length > 100) throw httpError(400, 'bad_request');
  const row = (await pool.query('SELECT code, user_id, expires_at FROM device_logins WHERE poll_hash = $1', [sha256(poll)])).rows[0];
  if (!row || row.expires_at < new Date()) return { status: 'expired' };
  if (!row.user_id) return { status: 'pending' };
  // single use: the session is handed out once
  const del = await pool.query('DELETE FROM device_logins WHERE code = $1 AND user_id IS NOT NULL RETURNING user_id', [row.code]);
  if (!del.rowCount) return { status: 'expired' };
  const st = await userState(row.user_id);
  if (!st) return { status: 'expired' };
  if (st.banned) throw httpError(403, 'banned');
  const u = (await pool.query('SELECT id, email, display_name, role FROM users WHERE id = $1', [row.user_id])).rows[0];
  return { status: 'ok', user: { id: u.id, email: u.email, displayName: u.display_name, role: u.role }, ...(await issueTokens(u.id)) };
});

app.post('/v1/auth/device/approve', { preHandler: authenticate, ...authLimit }, async (req) => {
  const code = cleanCode(req.body?.code);
  if (code.length !== 8) throw httpError(400, 'invalid_code');
  const r = await pool.query(
    `UPDATE device_logins SET user_id = $2, approved_at = now()
      WHERE code = $1 AND user_id IS NULL AND expires_at > now() RETURNING name`, [code, req.userId]);
  if (!r.rowCount) throw httpError(404, 'invalid_code');
  return { ok: true, name: r.rows[0].name };
});
