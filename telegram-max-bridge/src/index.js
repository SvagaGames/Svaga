import fs from "node:fs";
import path from "node:path";

const required = ["TELEGRAM_BOT_TOKEN", "MAX_BOT_TOKEN"];
for (const key of required) {
  if (!process.env[key]) {
    console.error(`Missing required environment variable: ${key}`);
    process.exit(1);
  }
}

const TG = (process.env.TELEGRAM_API_BASE || "https://api.telegram.org").replace(/\/$/, "");
const TG_FILE = (process.env.TELEGRAM_FILE_BASE || "https://api.telegram.org/file/bot").replace(/\/$/, "");
const MAX = (process.env.MAX_API_BASE || "https://platform-api2.max.ru").replace(/\/$/, "");
const TG_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const MAX_TOKEN = process.env.MAX_BOT_TOKEN;
const ADMINS = new Set((process.env.ADMIN_TELEGRAM_IDS || "").split(",").map(x => x.trim()).filter(Boolean));
const DATA_DIR = path.resolve(process.env.DATA_DIR || "./data");
const ROUTES_FILE = path.join(DATA_DIR, "routes.json");
const TEXT_LIMIT = Math.max(1000, Math.min(3900, Number(process.env.MAX_TEXT_LIMIT || 3900)));
const MEDIA_LIMIT = Math.max(1, Number(process.env.MAX_MEDIA_MB || 45)) * 1024 * 1024;
const POLL_TIMEOUT = Math.max(5, Math.min(50, Number(process.env.TELEGRAM_POLL_TIMEOUT || 50)));

fs.mkdirSync(DATA_DIR, { recursive: true });
if (!fs.existsSync(ROUTES_FILE)) fs.writeFileSync(ROUTES_FILE, "[]\n");

function loadRoutes() {
  try {
    const value = JSON.parse(fs.readFileSync(ROUTES_FILE, "utf8"));
    return Array.isArray(value) ? value : [];
  } catch (error) {
    console.error("Cannot read routes file:", error.message);
    return [];
  }
}
function saveRoutes(routes) {
  const temp = ROUTES_FILE + ".tmp";
  fs.writeFileSync(temp, JSON.stringify(routes, null, 2) + "\n", { mode: 0o600 });
  fs.renameSync(temp, ROUTES_FILE);
}
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function requestJson(url, options = {}) {
  const response = await fetch(url, options);
  const body = await response.text();
  let parsed;
  try { parsed = body ? JSON.parse(body) : {}; } catch { parsed = { raw: body.slice(0, 500) }; }
  if (!response.ok) throw new Error(`HTTP ${response.status}: ${JSON.stringify(parsed).slice(0, 700)}`);
  return parsed;
}
async function tg(method, params = {}) {
  const url = new URL(`${TG}/bot${TG_TOKEN}/${method}`);
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null) url.searchParams.set(key, typeof value === "object" ? JSON.stringify(value) : String(value));
  }
  const result = await requestJson(url);
  if (!result.ok) throw new Error(result.description || `Telegram method ${method} failed`);
  return result.result;
}
async function maxRequest(method, query, body) {
  const url = new URL(`${MAX}/${method}`);
  for (const [key, value] of Object.entries(query || {})) url.searchParams.set(key, String(value));
  return requestJson(url, {
    method: body === undefined ? (method === "uploads" ? "POST" : "GET") : "POST",
    headers: { Authorization: MAX_TOKEN, ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
}
async function maxSend(chatId, text, attachments) {
  const body = { text: (text || " ").slice(0, TEXT_LIMIT) };
  if (attachments?.length) body.attachments = attachments;
  return maxRequest("messages", { chat_id: chatId }, body);
}

function sourceLabel(message) {
  const chat = message.chat || {};
  const sender = message.from;
  const chatName = chat.title || [chat.first_name, chat.last_name].filter(Boolean).join(" ") || chat.username || String(chat.id);
  const senderName = sender ? [sender.first_name, sender.last_name].filter(Boolean).join(" ") || sender.username || String(sender.id) : "Канал";
  const channel = chat.type === "channel";
  return channel ? `Источник: ${chatName}` : `Источник: ${chatName}\nАвтор: ${senderName}`;
}
function messageText(message) {
  return message.text || message.caption || "";
}
function chunkText(text, limit = TEXT_LIMIT) {
  if (!text) return [];
  const chunks = [];
  while (text.length > limit) {
    let cut = text.lastIndexOf("\n", limit);
    if (cut < limit * 0.5) cut = text.lastIndexOf(" ", limit);
    if (cut < limit * 0.5) cut = limit;
    chunks.push(text.slice(0, cut));
    text = text.slice(cut).trimStart();
  }
  if (text) chunks.push(text);
  return chunks;
}
function mediaInfo(message) {
  if (message.photo?.length) {
    const p = message.photo.at(-1);
    return { fileId: p.file_id, type: "image", name: "photo.jpg" };
  }
  for (const [field, type] of [["video","video"],["animation","video"],["audio","audio"],["voice","audio"],["document","file"]]) {
    if (message[field]) return { fileId: message[field].file_id, type, name: message[field].file_name || `${field}${message[field].mime_type ? "" : ""}` };
  }
  return null;
}
async function downloadTelegramFile(fileId) {
  const info = await tg("getFile", { file_id: fileId });
  if (!info.file_path) throw new Error("Telegram did not return file_path");
  const response = await fetch(`${TG_FILE}/${TG_TOKEN}/${info.file_path}`);
  if (!response.ok) throw new Error(`Telegram file download failed: HTTP ${response.status}`);
  const bytes = Buffer.from(await response.arrayBuffer());
  if (bytes.length > MEDIA_LIMIT) throw new Error(`Media exceeds configured limit (${Math.round(MEDIA_LIMIT / 1024 / 1024)} MB)`);
  return { bytes, filePath: info.file_path };
}
function contentType(filePath, type) {
  const ext = path.extname(filePath).toLowerCase();
  const map = { ".jpg":"image/jpeg", ".jpeg":"image/jpeg", ".png":"image/png", ".gif":"image/gif", ".mp4":"video/mp4", ".mov":"video/quicktime", ".mp3":"audio/mpeg", ".m4a":"audio/mp4", ".ogg":"audio/ogg", ".pdf":"application/pdf", ".txt":"text/plain" };
  return map[ext] || (type === "image" ? "image/jpeg" : type === "video" ? "video/mp4" : type === "audio" ? "audio/mpeg" : "application/octet-stream");
}
async function uploadToMax(file, mediaType) {
  const ticket = await maxRequest("uploads", { type: mediaType });
  if (!ticket.url) throw new Error("MAX upload endpoint did not return url");
  const form = new FormData();
  const blob = new Blob([file.bytes], { type: contentType(file.filePath, mediaType) });
  form.append("data", blob, path.basename(file.filePath) || `upload.${mediaType}`);
  const uploaded = await requestJson(ticket.url, { method: "POST", body: form });
  if (mediaType === "image") {
    const photos = uploaded.photos || uploaded;
    return { type: "image", payload: { photos } };
  }
  const token = uploaded.token || uploaded.video?.token || uploaded.audio?.token || uploaded.file?.token;
  if (!token) throw new Error("MAX media upload response has no token");
  return { type: mediaType, payload: { token } };
}
async function forwardMessage(message, destinations) {
  const prefix = sourceLabel(message);
  const original = messageText(message);
  const text = original ? `${prefix}\n\n${original}` : prefix;
  const media = mediaInfo(message);
  let attachment = null;
  if (media) {
    const file = await downloadTelegramFile(media.fileId);
    attachment = await uploadToMax(file, media.type);
  }
  for (const destination of destinations) {
    const chunks = chunkText(text);
    if (attachment) {
      await maxSend(destination, chunks.shift() || prefix, [attachment]);
    }
    for (const part of chunks.length ? chunks : (!attachment ? [""] : [])) {
      await maxSend(destination, part);
    }
  }
}

function isAdmin(message) {
  return ADMINS.has(String(message.from?.id || ""));
}
async function reply(chatId, text) {
  await tg("sendMessage", { chat_id: chatId, text });
}
async function handleCommand(message) {
  const text = message.text || "";
  const [command, ...args] = text.trim().split(/\s+/);
  const cmd = command.split("@")[0].toLowerCase();
  if (cmd === "/start" || cmd === "/help") {
    return reply(message.chat.id,
      "Svaga Bridge — пересылка Telegram → MAX.\n\n" +
      "/id — показать ID чата\n" +
      "/add <telegram_chat_id> <max_chat_id> — добавить маршрут (администратор)\n" +
      "/remove <telegram_chat_id> <max_chat_id> — удалить маршрут\n" +
      "/routes — список маршрутов\n\n" +
      "Бот видит только личные сообщения, отправленные ему, группы с нужными правами и каналы, где он добавлен.");
  }
  if (cmd === "/id") return reply(message.chat.id, `Telegram chat_id: ${message.chat.id}\nТип: ${message.chat.type}`);
  if (!["/add", "/remove", "/routes"].includes(cmd)) return false;
  if (!isAdmin(message)) return reply(message.chat.id, "Команда доступна только администраторам бота.");
  const routes = loadRoutes();
  if (cmd === "/routes") {
    return reply(message.chat.id, routes.length
      ? routes.map((r, i) => `${i + 1}. Telegram ${r.telegramChatId} → MAX ${r.maxChatId}`).join("\n")
      : "Маршрутов пока нет.");
  }
  const [telegramChatId, maxChatId] = args;
  if (!telegramChatId || !maxChatId || !/^-?\d+$/.test(telegramChatId) || !/^-?\d+$/.test(maxChatId)) {
    return reply(message.chat.id, `Формат: ${cmd} <telegram_chat_id> <max_chat_id>`);
  }
  if (cmd === "/add") {
    if (routes.some(r => r.telegramChatId === telegramChatId && r.maxChatId === maxChatId)) {
      return reply(message.chat.id, "Такой маршрут уже существует.");
    }
    routes.push({ telegramChatId, maxChatId, enabled: true });
    saveRoutes(routes);
    return reply(message.chat.id, `Маршрут добавлен: Telegram ${telegramChatId} → MAX ${maxChatId}`);
  }
  const index = routes.findIndex(r => r.telegramChatId === telegramChatId && r.maxChatId === maxChatId);
  if (index < 0) return reply(message.chat.id, "Маршрут не найден.");
  routes.splice(index, 1);
  saveRoutes(routes);
  return reply(message.chat.id, "Маршрут удалён.");
}

async function main() {
  const me = await tg("getMe");
  console.log(`Telegram bot @${me.username} started; configured routes: ${loadRoutes().length}`);
  let offset = 0;
  while (true) {
    try {
      const updates = await tg("getUpdates", {
        offset, timeout: POLL_TIMEOUT,
        allowed_updates: ["message", "channel_post", "edited_message", "edited_channel_post"]
      });
      for (const update of updates) {
        offset = Math.max(offset, update.update_id + 1);
        const message = update.message || update.channel_post;
        if (!message) continue;
        try {
          if (message.text?.startsWith("/")) {
            const handled = await handleCommand(message);
            if (handled !== false) continue;
          }
          const destinations = loadRoutes()
            .filter(r => r.enabled !== false && String(r.telegramChatId) === String(message.chat.id))
            .map(r => r.maxChatId);
          if (!destinations.length) continue;
          await forwardMessage(message, destinations);
          console.log(`Forwarded Telegram update ${update.update_id} from ${message.chat.id} to ${destinations.length} MAX destination(s)`);
        } catch (error) {
          console.error(`Update ${update.update_id} failed:`, error.message);
        }
      }
    } catch (error) {
      console.error("Polling error:", error.message);
      await sleep(3000);
    }
  }
}

main().catch(error => {
  console.error(error);
  process.exit(1);
});
