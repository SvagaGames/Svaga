// Svaga Archive in Telegram: the Mini App (the same web version, opened inside Telegram), sign-in with the Telegram
// account, notifications from the bot, and confirming a sign-in on another device right in the bot chat.
// Needs TELEGRAM_BOT_TOKEN (set-keys.sh). Without it everything here stays off and nothing else changes.
import crypto from 'node:crypto';
import { app, pool, httpError, authenticate, authLimit, issueTokens, userState, notifyHooks } from './core.js';

const TOKEN = (process.env.TELEGRAM_BOT_TOKEN ?? '').trim();
export const APP_URL = (process.env.TG_APP_URL ?? 'https://svagagames.github.io/svaga-archive/app/tg.html').trim();
export const telegramConfigured = () => Boolean(TOKEN);
let botName = (process.env.TELEGRAM_BOT_NAME ?? '').replace(/^@/, '').trim();

// ---------- Bot API ----------
async function tg(method, body, timeoutMs = 15000) {
  const r = await fetch(`https://api.telegram.org/bot${TOKEN}/${method}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body ?? {}),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const o = await r.json().catch(() => ({}));
  if (!o.ok) {
    const e = new Error(o.description || `telegram ${r.status}`);
    e.code = o.error_code ?? r.status;
    e.retryAfter = o.parameters?.retry_after;
    throw e;
  }
  return o.result;
}

/** A link that opens the Mini App on a given screen of the app ("/game/123"). */
const appLink = (route, extra = {}) => {
  const q = new URLSearchParams({ ...(route ? { r: route } : {}), ...extra }).toString();
  return q ? `${APP_URL}?${q}` : APP_URL;
};
const openButton = (text, route, extra) => ({ text, web_app: { url: appLink(route, extra) } });

// ---------- checking what the Mini App sends ----------
/** Checks Telegram.WebApp.initData. Returns { id, name, username, lang } or null. */
export function verifyInitData(initData, maxAgeSec = 86400) {
  if (!TOKEN || typeof initData !== 'string' || initData.length > 4096) return null;
  const p = new URLSearchParams(initData);
  const hash = p.get('hash');
  if (!hash || !/^[0-9a-f]{64}$/.test(hash)) return null;
  p.delete('hash');
  const check = [...p.entries()].map(([k, v]) => `${k}=${v}`).sort().join('\n');
  const secret = crypto.createHmac('sha256', 'WebAppData').update(TOKEN).digest();
  const mine = crypto.createHmac('sha256', secret).update(check).digest();
  if (!crypto.timingSafeEqual(mine, Buffer.from(hash, 'hex'))) return null;
  const at = Number(p.get('auth_date'));
  if (!at || Date.now() / 1000 - at > maxAgeSec) return null;
  let u;
  try { u = JSON.parse(p.get('user') ?? ''); } catch { return null; }
  if (!u?.id) return null;
  return userOf(u);
}

const userOf = (u) => ({
  id: String(u.id),
  name: [u.first_name, u.last_name].filter(Boolean).join(' ').trim().slice(0, 40) || (u.username ? `@${u.username}` : null),
  username: u.username ?? null,
  lang: String(u.language_code ?? '').startsWith('ru') ? 'ru' : (u.language_code ? 'en' : 'ru'),
});

async function linkedUser(tgId) {
  return (await pool.query("SELECT user_id FROM identities WHERE provider = 'telegram' AND subject = $1", [tgId])).rows[0]?.user_id ?? null;
}

async function saveLink(userId, t) {
  await pool.query(
    `INSERT INTO identities (provider, subject, user_id, name) VALUES ('telegram', $1, $2, $3)
     ON CONFLICT (provider, subject) DO UPDATE SET name = EXCLUDED.name`,
    [t.id, userId, t.username ? `@${t.username}` : t.name]);
  await pool.query(
    `INSERT INTO telegram_links (user_id, tg_id, lang) VALUES ($1, $2, $3)
     ON CONFLICT (user_id) DO UPDATE SET tg_id = EXCLUDED.tg_id, lang = EXCLUDED.lang`,
    [userId, t.id, t.lang]);
}

async function signedIn(userId) {
  const st = await userState(userId);
  if (!st) throw httpError(401, 'unauthorized');
  if (st.banned) throw httpError(403, 'banned');
  const u = (await pool.query('SELECT id, email, display_name, role FROM users WHERE id = $1', [userId])).rows[0];
  return { status: 'ok', user: { id: u.id, email: u.email, displayName: u.display_name, role: u.role }, ...(await issueTokens(u.id)) };
}

// ---------- endpoints ----------
app.get('/v1/telegram/info', async () => ({ enabled: telegramConfigured(), bot: botName || null, appUrl: APP_URL }));

/** Mini App start: a linked Telegram account signs in at once; create = true makes a new Svaga account for it. */
app.post('/v1/auth/telegram', authLimit, async (req) => {
  if (!TOKEN) throw httpError(503, 'telegram_off');
  const t = verifyInitData(req.body?.initData);
  if (!t) throw httpError(401, 'invalid_init_data');
  let userId = await linkedUser(t.id);
  if (!userId) {
    if (req.body?.create !== true) return { status: 'unlinked', name: t.name, username: t.username };
    const r = await pool.query(
      `INSERT INTO users (email, password_hash, display_name, role, ach_initialized)
       VALUES ($1, NULL, $2, 'user', true) RETURNING id`,
      [`telegram-${t.id}@id.svaga.invalid`, t.name]);
    userId = r.rows[0].id;
    await saveLink(userId, t);
  }
  return signedIn(userId);
});

/** Links the Telegram account the Mini App runs under to the signed-in Svaga account. */
app.post('/v1/telegram/link', { preHandler: authenticate, ...authLimit }, async (req) => {
  if (!TOKEN) throw httpError(503, 'telegram_off');
  const t = verifyInitData(req.body?.initData);
  if (!t) throw httpError(401, 'invalid_init_data');
  const owner = await linkedUser(t.id);
  if (owner && owner !== req.userId) throw httpError(409, 'taken');
  const other = (await pool.query("SELECT subject FROM identities WHERE provider = 'telegram' AND user_id = $1", [req.userId])).rows[0];
  if (other && other.subject !== t.id) {
    await pool.query("DELETE FROM identities WHERE provider = 'telegram' AND user_id = $1", [req.userId]);
  }
  await saveLink(req.userId, t);
  return { ok: true };
});

// linking from an app outside Telegram (Android, Windows, the web, Svaga Life): a one-time link opens the bot,
// the bot sees who pressed "Start" and links that Telegram account
const linkTokens = new Map();
app.post('/v1/telegram/link-start', { preHandler: authenticate, ...authLimit }, async (req) => {
  if (!TOKEN || !botName) throw httpError(503, 'telegram_off');
  const now = Date.now();
  for (const [k, v] of linkTokens) if (v.exp < now) linkTokens.delete(k);
  const token = crypto.randomBytes(12).toString('base64url').replace(/[-_]/g, 'x');
  linkTokens.set(token, { userId: req.userId, exp: now + 10 * 60 * 1000 });
  return { url: `https://t.me/${botName}?start=link_${token}`, expiresIn: 600 };
});

app.get('/v1/telegram/me', { preHandler: authenticate }, async (req) => {
  const r = (await pool.query(
    `SELECT i.name, tl.notify FROM identities i LEFT JOIN telegram_links tl ON tl.user_id = i.user_id
      WHERE i.provider = 'telegram' AND i.user_id = $1`, [req.userId])).rows[0];
  return { enabled: telegramConfigured(), bot: botName || null, linked: Boolean(r), name: r?.name ?? null, notify: Boolean(r?.notify) };
});

/** Turns bot notifications on or off. Turning on sends a test message: if the bot may not write, says so. */
app.put('/v1/telegram/notify', { preHandler: authenticate, ...authLimit }, async (req) => {
  const on = req.body?.on === true;
  const link = (await pool.query(
    `SELECT tl.tg_id, tl.lang FROM telegram_links tl JOIN identities i
        ON i.provider = 'telegram' AND i.subject = tl.tg_id::text AND i.user_id = tl.user_id
      WHERE tl.user_id = $1`, [req.userId])).rows[0];
  if (!link) throw httpError(409, 'not_linked');
  if (on) {
    try {
      await tg('sendMessage', {
        chat_id: link.tg_id,
        text: link.lang === 'ru' ? '🔔 Уведомления Svaga Archive включены. Выключить — в настройках приложения или командой /stop.'
          : '🔔 Svaga Archive notifications are on. Turn them off in the app settings or with /stop.',
      });
    } catch (e) {
      if (e.code === 403 || e.code === 400) throw httpError(409, 'write_denied');
      throw httpError(502, 'telegram_unreachable');
    }
  }
  await pool.query('UPDATE telegram_links SET notify = $2, blocked_at = NULL WHERE user_id = $1', [req.userId, on]);
  return { ok: true, notify: on };
});

// ---------- notifications from the bot ----------
const LVL = {
  ru: ['Новичок', 'Игрок', 'Любитель', 'Энтузиаст', 'Знаток', 'Коллекционер', 'Эксперт', 'Мастер', 'Ветеран', 'Легенда'],
  en: ['Newbie', 'Player', 'Amateur', 'Enthusiast', 'Connoisseur', 'Collector', 'Expert', 'Master', 'Veteran', 'Legend'],
};
const ROMAN = ['', 'I', 'II', 'III', 'IV', 'V', 'VI', 'VII', 'VIII', 'IX', 'X'];
const yearsRu = (n) => {
  const x = n % 10; const y = n % 100;
  return `${n} ${x === 1 && y !== 11 ? 'год' : x >= 2 && x <= 4 && (y < 12 || y > 14) ? 'года' : 'лет'}`;
};

/** The same lines the apps show (Android strings n_*). */
export function noticeText(kind, p, lang) {
  const ru = lang === 'ru';
  const name = p.name || '';
  const loc = (k) => (ru ? p[k] : p[`${k}En`] || p[k]) || '';
  switch (kind) {
    case 'achievement': {
      const title = p.title ? `${p.title} ${ROMAN[p.tier || 1] || ''}`.trim() : (ru ? 'новое достижение' : 'a new achievement');
      return ru ? `🏆 Достижение: ${title} (+${p.sp || 0} SP)` : `🏆 Achievement: ${title} (+${p.sp || 0} SP)`;
    }
    case 'level_up': {
      const l = LVL[ru ? 'ru' : 'en'];
      return `⬆️ ${ru ? 'Новый уровень' : 'New level'}: ${l[Math.min(Math.max((p.level || 1) - 1, 0), l.length - 1)]}`;
    }
    case 'friend_request': return ru ? `👥 ${name} хочет добавить вас в друзья` : `👥 ${name} wants to be your friend`;
    case 'friend_accepted': return ru ? `👥 ${name} принял(а) вашу заявку в друзья` : `👥 ${name} accepted your friend request`;
    case 'friend_declined': return ru ? `${name} отклонил(а) вашу заявку в друзья` : `${name} declined your friend request`;
    case 'comment_like': return ru ? `❤️ ${name} оценил(а) ваш комментарий` : `❤️ ${name} liked your comment`;
    case 'release': return ru ? `🎮 Сегодня выходит ${name}!` : `🎮 ${name} is out today!`;
    case 'release_soon': return ru ? `🎮 Завтра выходит ${name}!` : `🎮 ${name} comes out tomorrow!`;
    case 'news': return `📰 ${ru ? 'Журнал' : 'Journal'}${p.issue ? ` № ${String(p.issue).padStart(3, '0')}` : ''}: ${p.title || ''}`;
    case 'anniversary': return ru ? `🎂 ${name} сегодня исполняется ${yearsRu(p.years || 0)}!` : `🎂 ${name} turns ${p.years || 0} today!`;
    case 'list_like': return ru ? `❤️ Твоя подборка «${p.title || ''}» понравилась игроку ${name}` : `❤️ ${name} liked your list “${p.title || ''}”`;
    case 'comeback': return ru ? `${name} ждёт тебя уже ${p.days || 0} дн. Продолжишь?` : `${name} has been waiting for ${p.days || 0} days. Continue?`;
    case 'bingo_line': return ru ? `🎱 Ряд в бинго! Закрыто ${p.lines || 0} из ${p.total || 12}` : `🎱 Bingo line! ${p.lines || 0} of ${p.total || 12} closed`;
    case 'bingo_full': return ru ? '🎱 БИНГО! Вся карточка закрыта — рамка «Радуга» твоя' : '🎱 BINGO! The whole card is filled — the Rainbow frame is yours';
    case 'season_level': return ru ? `⭐ Сезонный пропуск: ${p.level || 0} уровень!` : `⭐ Season pass: level ${p.level || 0}!`;
    case 'season_start': return ru ? '⭐ Начался новый сезон: свежий пропуск, новые задания и новая карточка бинго!' : '⭐ A new season has begun: a fresh pass, new quests and a new bingo card!';
    case 'season_bonus': return ru ? `⭐ Сезонный пропуск: +${p.sp || 0} SP к уровню профиля!` : `⭐ Season pass: +${p.sp || 0} profile SP!`;
    case 'monthly_drop': return ru ? `🎁 Новый месяц — «${loc('name')}»: открыты уровни ${p.from}–${p.to}, новые рамка, фон и значок!`
      : `🎁 A new month — "${loc('name')}": levels ${p.from}–${p.to} are open, plus a new frame, background and badge!`;
    case 'message': return `✉️ ${name}: ${p.text || ''}`;
    case 'invite_joined': return ru ? `👥 ${name} пришёл(ла) по твоему приглашению — вы теперь друзья!` : `👥 ${name} joined with your invite — you are friends now!`;
    case 'event_achievement': return ru ? `${p.emoji || '🎉'} Награда события: «${loc('title')}»` : `${p.emoji || '🎉'} Event reward: “${loc('title')}”`;
    case 'quest_start': return ru ? `${p.emoji || '🎉'} Началось событие «${loc('title')}»` : `${p.emoji || '🎉'} Event started: “${loc('title')}”`;
    default: return p.title ? String(p.title) : null;
  }
}

/** Where the button under the message leads (the same screens as in the apps). */
export function noticeRoute(kind, p) {
  switch (kind) {
    case 'friend_request': case 'friend_accepted': case 'friend_declined': case 'invite_joined': return p.userId ? `/user/${p.userId}` : '/friends';
    case 'message': return p.userId ? `/messages/${p.userId}` : '/messages';
    case 'news': return '/news';
    case 'list_like': return p.listId ? `/list/${p.listId}` : '/lists';
    case 'comment_like': case 'release': case 'release_soon': case 'anniversary': case 'comeback': return p.gameId ? `/game/${p.gameId}` : '/notifications';
    case 'achievement': case 'level_up': case 'season_bonus': case 'monthly_drop': return '/achievements';
    case 'season_level': case 'season_start': return '/season';
    case 'bingo_line': case 'bingo_full': return '/bingo';
    case 'event_achievement': case 'quest_start':
      return p.event ? (/^(tga|sgf)/.test(p.event) ? `/predict/${p.event}` : `/quest/${p.event}`) : '/events';
    default: return '/notifications';
  }
}

// a small queue: Telegram allows about 30 messages a second, a season start notifies everyone at once
const queue = [];
let draining = false;
async function drain() {
  if (draining) return;
  draining = true;
  try {
    while (queue.length) {
      const m = queue.shift();
      try {
        await tg('sendMessage', m.body);
      } catch (e) {
        if (e.code === 429) { queue.unshift(m); await sleep((e.retryAfter || 3) * 1000); continue; }
        if (e.code === 403) {
          // the player blocked the bot: stop sending until they turn notifications on again
          await pool.query('UPDATE telegram_links SET notify = false, blocked_at = now() WHERE tg_id = $1', [m.body.chat_id]).catch(() => {});
        } else app.log.warn({ err: e.message }, 'telegram send failed');
      }
      await sleep(45);
    }
  } finally { draining = false; }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function onNotify(userId, kind, payload) {
  if (!TOKEN) return;
  const link = (await pool.query(
    `SELECT tl.tg_id, tl.lang FROM telegram_links tl JOIN identities i
        ON i.provider = 'telegram' AND i.subject = tl.tg_id::text AND i.user_id = tl.user_id
      WHERE tl.user_id = $1 AND tl.notify`, [userId])).rows[0];
  if (!link) return;
  const text = noticeText(kind, payload ?? {}, link.lang);
  if (!text) return;
  if (queue.length > 20000) return;
  queue.push({
    body: {
      chat_id: link.tg_id, text: text.slice(0, 1000), disable_web_page_preview: true,
      reply_markup: { inline_keyboard: [[openButton(link.lang === 'ru' ? 'Открыть' : 'Open', noticeRoute(kind, payload ?? {}))]] },
    },
  });
  drain();
}
notifyHooks.push(onNotify);

/** A short message to the creator(s) in Telegram (new feedback and the like). Nothing happens without a linked bot. */
export async function tellCreators(text, route) {
  if (!TOKEN) return;
  const rows = (await pool.query(
    `SELECT tl.tg_id, tl.lang FROM telegram_links tl JOIN users u ON u.id = tl.user_id
      WHERE u.role = 'creator' AND tl.notify`)).rows;
  for (const l of rows) {
    queue.push({ body: { chat_id: l.tg_id, text: text.slice(0, 1500), disable_web_page_preview: true,
      reply_markup: { inline_keyboard: [[openButton(l.lang === 'ru' ? 'Открыть' : 'Open', route)]] } } });
  }
  drain();
}

// ---------- the bot chat ----------
const CODE_RE = /^login_([A-Z0-9]{8})$/i;

async function handleMessage(m) {
  if (m.chat?.type !== 'private' || typeof m.text !== 'string') return;
  const t = userOf(m.from ?? {});
  const ru = t.lang === 'ru';
  const [cmd, arg = ''] = m.text.trim().split(/\s+/, 2);
  if (cmd === '/stop') {
    const userId = await linkedUser(t.id);
    if (userId) await pool.query('UPDATE telegram_links SET notify = false WHERE user_id = $1', [userId]);
    await tg('sendMessage', { chat_id: m.chat.id, text: ru ? 'Уведомления выключены. Включить снова — в настройках Svaga Archive.' : 'Notifications are off. Turn them on again in Svaga Archive settings.' });
    return;
  }
  const lk = /^link_([A-Za-z0-9]{16})$/.exec(arg);
  if (cmd === '/start' && lk) {
    const tok = linkTokens.get(lk[1]);
    if (!tok || tok.exp < Date.now()) {
      linkTokens.delete(lk[1]);
      await tg('sendMessage', { chat_id: m.chat.id, text: ru ? 'Ссылка устарела. Нажми «Привязать Telegram» в приложении ещё раз.' : 'The link has expired. Tap “Link Telegram” in the app again.' });
      return;
    }
    // ask first: a link someone else made must not tie this Telegram to their account
    const u = (await pool.query('SELECT display_name FROM users WHERE id = $1', [tok.userId])).rows[0];
    await tg('sendMessage', {
      chat_id: m.chat.id,
      text: ru ? `Привязать этот Telegram к аккаунту Svaga Archive «${u?.display_name ?? '—'}»?\nПодтверждай, только если привязку начал ты сам в своём приложении.`
        : `Link this Telegram to the Svaga Archive account “${u?.display_name ?? '—'}”?\nConfirm only if you started it yourself in your app.`,
      reply_markup: { inline_keyboard: [[
        { text: ru ? '✅ Привязать' : '✅ Link', callback_data: `lk:${lk[1]}` },
        { text: ru ? 'Отмена' : 'Cancel', callback_data: `lkno:${lk[1]}` },
      ]] },
    });
    return;
  }
  const login = CODE_RE.exec(arg);
  if (cmd === '/start' && login) {
    const code = login[1].toUpperCase();
    const row = (await pool.query('SELECT name FROM device_logins WHERE code = $1 AND user_id IS NULL AND expires_at > now()', [code])).rows[0];
    if (!row) {
      await tg('sendMessage', { chat_id: m.chat.id, text: ru ? 'Код входа устарел. Начни вход на устройстве заново.' : 'This sign-in code has expired. Start signing in on the device again.' });
      return;
    }
    const userId = await linkedUser(t.id);
    if (!userId) {
      await tg('sendMessage', {
        chat_id: m.chat.id,
        text: ru ? `Вход на устройстве «${row.name}».\nЭтот Telegram ещё не привязан к Svaga Archive. Открой приложение: войди в свой аккаунт или создай новый — и вход подтвердится.`
          : `Signing in on “${row.name}”.\nThis Telegram account is not linked to Svaga Archive yet. Open the app, sign in or create an account, and the sign-in will be confirmed.`,
        reply_markup: { inline_keyboard: [[openButton(ru ? 'Открыть Svaga Archive' : 'Open Svaga Archive', null, { login: code })]] },
      });
      return;
    }
    await tg('sendMessage', {
      chat_id: m.chat.id,
      text: ru ? `Войти в Svaga Archive на устройстве «${row.name}»?\nКод: ${code.slice(0, 4)}-${code.slice(4)}. Подтверждай, только если вход начал ты сам.`
        : `Sign in to Svaga Archive on “${row.name}”?\nCode: ${code.slice(0, 4)}-${code.slice(4)}. Confirm only if you started it yourself.`,
      reply_markup: { inline_keyboard: [[
        { text: ru ? '✅ Подтвердить' : '✅ Confirm', callback_data: `ok:${code}` },
        { text: ru ? 'Отмена' : 'Cancel', callback_data: `no:${code}` },
      ]] },
    });
    return;
  }
  if (cmd === '/start' || cmd === '/app' || cmd === '/help') {
    await tg('sendMessage', {
      chat_id: m.chat.id,
      text: ru ? 'Svaga Archive — твоя библиотека игр: статусы, оценки, достижения, сезон, события и друзья. Тот же аккаунт, что в приложении на Android, на ПК и в браузере.'
        : 'Svaga Archive is your game library: statuses, ratings, achievements, seasons, events and friends. The same account as on Android, Windows and the web.',
      reply_markup: { inline_keyboard: [[openButton(ru ? '🎮 Открыть Svaga Archive' : '🎮 Open Svaga Archive', null)]] },
    });
  }
}

async function handleCallback(q) {
  const t = userOf(q.from ?? {});
  const ru = t.lang === 'ru';
  const [act, code] = String(q.data ?? '').split(':');
  const done = (text) => Promise.all([
    tg('answerCallbackQuery', { callback_query_id: q.id }),
    q.message ? tg('editMessageText', { chat_id: q.message.chat.id, message_id: q.message.message_id, text }) : null,
  ]);
  if (act === 'no') return done(ru ? 'Вход отменён.' : 'Sign-in cancelled.');
  if (act === 'lkno') { linkTokens.delete(code); return done(ru ? 'Привязка отменена.' : 'Linking cancelled.'); }
  if (act === 'lk') {
    const tok = linkTokens.get(code);
    linkTokens.delete(code);
    if (!tok || tok.exp < Date.now()) return done(ru ? 'Ссылка устарела. Начни привязку в приложении заново.' : 'The link has expired. Start again in the app.');
    const owner = await linkedUser(t.id);
    if (owner && owner !== tok.userId) return done(ru ? 'Этот Telegram уже привязан к другому аккаунту Svaga Archive.' : 'This Telegram account is already linked to another Svaga Archive account.');
    await pool.query("DELETE FROM identities WHERE provider = 'telegram' AND user_id = $1 AND subject <> $2", [tok.userId, t.id]);
    await saveLink(tok.userId, t);
    return done(ru ? '✅ Telegram привязан к Svaga Archive. Теперь можно входить через Telegram; уведомления включаются в настройках.'
      : '✅ Telegram is linked to Svaga Archive. You can sign in with Telegram; turn notifications on in settings.');
  }
  if (act !== 'ok' || !/^[A-Z0-9]{8}$/.test(code ?? '')) return tg('answerCallbackQuery', { callback_query_id: q.id });
  const userId = await linkedUser(t.id);
  if (!userId) return done(ru ? 'Этот Telegram не привязан к Svaga Archive.' : 'This Telegram account is not linked to Svaga Archive.');
  const st = await userState(userId);
  if (!st || st.banned) return done(ru ? 'Аккаунт заблокирован.' : 'The account is banned.');
  const r = await pool.query(
    `UPDATE device_logins SET user_id = $2, approved_at = now()
      WHERE code = $1 AND user_id IS NULL AND expires_at > now() RETURNING name`, [code, userId]);
  return done(r.rowCount
    ? (ru ? `✅ Вход на устройстве «${r.rows[0].name}» подтверждён.` : `✅ Signed in on “${r.rows[0].name}”.`)
    : (ru ? 'Код входа устарел. Начни вход заново.' : 'This sign-in code has expired. Start again.'));
}

/** Long polling: no webhook and no extra domain needed. */
async function pollUpdates() {
  let offset = 0;
  for (;;) {
    try {
      const ups = await tg('getUpdates', { offset, timeout: 50, allowed_updates: ['message', 'callback_query'] }, 60000);
      for (const u of ups) {
        offset = u.update_id + 1;
        try {
          if (u.message) await handleMessage(u.message);
          else if (u.callback_query) await handleCallback(u.callback_query);
        } catch (e) { app.log.warn({ err: e.message }, 'telegram update failed'); }
      }
    } catch (e) {
      if (e.code === 409) await tg('deleteWebhook', {}).catch(() => {});
      else if (e.code === 401) { app.log.error('TELEGRAM_BOT_TOKEN is wrong: the bot is off'); return; }
      await sleep(5000);
    }
  }
}

export async function startTelegram() {
  if (!TOKEN) return;
  try {
    const me = await tg('getMe');
    botName = me.username || botName;
    // the button next to the message field opens the app; the commands show in the menu
    await tg('setChatMenuButton', { menu_button: { type: 'web_app', text: 'Svaga Archive', web_app: { url: APP_URL } } });
    await tg('setMyCommands', { commands: [{ command: 'start', description: 'Открыть Svaga Archive' }, { command: 'stop', description: 'Выключить уведомления' }], language_code: 'ru' });
    await tg('setMyCommands', { commands: [{ command: 'start', description: 'Open Svaga Archive' }, { command: 'stop', description: 'Turn notifications off' }] });
    app.log.info({ bot: botName }, 'telegram bot is on');
  } catch (e) {
    app.log.warn({ err: e.message }, 'telegram setup failed, will keep trying to poll');
  }
  pollUpdates();
}
