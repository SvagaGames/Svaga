#!/usr/bin/env bash
# Включает вход через Google / Яндекс ID / VK ID (Svaga ID). Можно запускать повторно; пустой ввод оставляет значение как есть.
set -euo pipefail
[ "$(id -u)" = 0 ] || exec sudo bash "$0" "$@"
ENV=/opt/svaga/api/.env
[ -f "$ENV" ] || { echo "Сначала выполни setup.sh"; exit 1; }
BASE="https://103-114-43-66.sslip.io:8443"
echo "Адрес возврата (Redirect URI) для каждого сервиса:"
echo "  Google:  $BASE/v1/auth/oauth/google/callback"
echo "  Яндекс:  $BASE/v1/auth/oauth/yandex/callback"
echo "  VK ID:   $BASE/v1/auth/oauth/vk/callback"
echo
setv() { sed -i "/^$1=/d" "$ENV"; printf '%s=%s\n' "$1" "$2" >> "$ENV"; }
ask() { # имя переменной, подсказка, секрет(1/0)
  local v
  if [ "$3" = 1 ]; then read -rsp "$2: " v; echo; else read -rp "$2: " v; fi
  [ -n "$v" ] && setv "$1" "$v" || true
}
sed -i '/^PUBLIC_URL=/d' "$ENV"; printf 'PUBLIC_URL=%s\n' "$BASE" >> "$ENV"
echo "--- Google (пропусти Enter, если не нужен)"
ask GOOGLE_CLIENT_ID "Google Client ID" 0
ask GOOGLE_CLIENT_SECRET "Google Client Secret" 1
echo "--- Яндекс ID"
ask YANDEX_CLIENT_ID "Яндекс ID приложения" 0
ask YANDEX_CLIENT_SECRET "Яндекс пароль приложения" 1
echo "--- VK ID (секрет не нужен, используется PKCE)"
ask VK_CLIENT_ID "VK ID приложения (client_id)" 0
chown svaga:svaga "$ENV"; chmod 600 "$ENV"
systemctl restart svaga-api
sleep 2
echo -n "Ответ сервера: "; curl -s http://127.0.0.1:3300/health; echo
echo 'В поле "oauth" должны быть перечислены включённые сервисы.'
