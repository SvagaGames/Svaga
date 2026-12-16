# Svaga Bridge — Telegram → MAX

A small Node.js 20+ service that forwards messages from Telegram chats the bot can access to configured MAX chats.

## Important platform limits

- Telegram bots receive private messages sent **to the bot**, not all messages in a user's personal Telegram account.
- In groups, add the Telegram bot as an administrator or disable Group Privacy Mode in @BotFather to let it receive ordinary messages.
- In channels, add the Telegram bot as an administrator.
- Add the MAX bot to each destination chat/channel and grant the permissions needed to post.
- A bot cannot silently read private conversations between other people or bypass either platform's access controls.

## Features

- Multiple Telegram source chats mapped to one or more MAX destinations.
- Private chats with the Telegram bot, groups, supergroups and channels.
- Text, photo, video, audio, voice and document forwarding.
- Source chat and sender attribution.
- Duplicate-update protection during a running process.
- Admin commands: `/id`, `/add <telegram_chat_id> <max_chat_id>`, `/remove <telegram_chat_id> <max_chat_id>`, `/routes`, `/help`.
- Routes stored in `DATA_DIR/routes.json`; no database required.

## Setup

1. Create a Telegram bot with @BotFather and add it to the source groups/channels.
2. Create or select a MAX bot. Add it to destination chats/channels and grant posting permissions.
3. Copy `.env.example` to `.env`; fill in `TELEGRAM_BOT_TOKEN`, `MAX_BOT_TOKEN`, and your numeric Telegram user ID(s) in `ADMIN_TELEGRAM_IDS`.
4. Install Node.js 20+, then run:

```sh
npm start
```

No third-party npm dependencies are required.

## Configure routes

- Send `/id` to the Telegram bot in a source chat. It replies with the chat ID.
- In a private chat with the bot, an authorized administrator runs `/add <telegram_chat_id> <max_chat_id>`.
- Repeat for each source/destination pair.
- Use `/routes` to inspect mappings and `/remove` to delete one.

A source can have multiple MAX destinations. Each route is one Telegram source chat → one MAX chat.

## MAX API

Uses the official MAX Bot API at `https://platform-api2.max.ru`, with the token in the `Authorization` header. Media is uploaded through the official upload flow before the message is sent.

## Operational notes

- Keep both bot tokens in the server's environment only. Never commit `.env` or paste tokens into chat.
- The service uses Telegram long polling and does not need a public webhook endpoint.
- Telegram retains pending bot updates for a limited period; keep the process running.
- The MAX bot token already used by another service should only be shared if the bot is intended to serve both projects. Otherwise create a dedicated MAX bot.
