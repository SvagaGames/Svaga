#!/usr/bin/env bash
# Настраивает отправку писем (код восстановления пароля) через SMTP.
set -euo pipefail
[ "$(id -u)" = 0 ] || exec sudo bash "$0" "$@"
ENV=/opt/svaga/api/.env
[ -f "$ENV" ] || { echo "Сначала выполни setup.sh"; exit 1; }
read -rp "SMTP-сервер (например smtp.yandex.ru): " H
read -rp "Порт (465): " PT; PT=${PT:-465}
read -rp "Логин: " U
read -rsp "Пароль (ввод скрыт): " PW; echo
read -rp "Адрес отправителя (например noreply@svagagames.ru): " F
[ -n "$H" ] && [ -n "$F" ] || { echo "Пустое значение, отмена."; exit 1; }
sed -i '/^SMTP_/d' "$ENV"
printf 'SMTP_HOST=%s\nSMTP_PORT=%s\nSMTP_USER=%s\nSMTP_PASS=%s\nSMTP_FROM=%s\n' "$H" "$PT" "$U" "$PW" "$F" >> "$ENV"
chown svaga:svaga "$ENV"; chmod 600 "$ENV"
systemctl restart svaga-api
sleep 2
curl -s http://127.0.0.1:3300/health; echo
echo "Если в ответе \"mail\":true, письма включены."
