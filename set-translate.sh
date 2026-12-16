#!/usr/bin/env bash
# Настройка перевода описаний игр (Yandex Cloud Translate). Ключи вводятся скрыто.
set -euo pipefail
[ "$(id -u)" = 0 ] || exec sudo bash "$0" "$@"
ENV=/opt/svaga/api/.env
[ -f "$ENV" ] || { echo "Сначала выполни setup.sh"; exit 1; }

read -rp "Yandex Cloud: идентификатор каталога (folder ID): " FOLDER
read -rsp "Yandex Cloud: API-ключ (ввод скрыт): " KEY
echo
[ -n "$FOLDER" ] && [ -n "$KEY" ] || { echo "Пустое значение, отмена."; exit 1; }
case "$FOLDER$KEY" in *[!A-Za-z0-9_-]*) echo "Недопустимые символы. Проверь, что скопировал без пробелов."; exit 1;; esac

sed -i '/^TRANSLATE_PROVIDER=/d;/^YANDEX_API_KEY=/d;/^YANDEX_FOLDER_ID=/d' "$ENV"
printf 'TRANSLATE_PROVIDER=yandex\nYANDEX_FOLDER_ID=%s\nYANDEX_API_KEY=%s\n' "$FOLDER" "$KEY" >> "$ENV"
chown svaga:svaga "$ENV"
chmod 600 "$ENV"
systemctl restart svaga-api
sleep 2
curl -s http://127.0.0.1:3300/health
echo
echo 'Если в ответе "translation":true, перевод включён.'
