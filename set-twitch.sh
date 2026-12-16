#!/usr/bin/env bash
# Записывает Twitch Client ID/Secret в /opt/svaga/api/.env и перезапускает API.
set -euo pipefail
[ "$(id -u)" = 0 ] || exec sudo bash "$0" "$@"
ENV=/opt/svaga/api/.env
[ -f "$ENV" ] || { echo "Сначала выполни setup.sh"; exit 1; }

read -rp "Twitch Client ID: " CID
read -rsp "Twitch Client Secret (ввод скрыт): " CSEC
echo
[ -n "$CID" ] && [ -n "$CSEC" ] || { echo "Пустое значение, отмена."; exit 1; }
case "$CID$CSEC" in *[!A-Za-z0-9]*) echo "Ключи должны состоять из букв и цифр. Проверь, что скопировал без пробелов."; exit 1;; esac

sed -i '/^TWITCH_CLIENT_ID=/d;/^TWITCH_CLIENT_SECRET=/d' "$ENV"
printf 'TWITCH_CLIENT_ID=%s\nTWITCH_CLIENT_SECRET=%s\n' "$CID" "$CSEC" >> "$ENV"
chown svaga:svaga "$ENV"
chmod 600 "$ENV"
systemctl restart svaga-api
sleep 2
curl -s http://127.0.0.1:3300/health
echo
echo "Если в ответе \"catalog\":true, каталог игр включён."
