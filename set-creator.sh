#!/usr/bin/env bash
# Назначает аккаунт Создателя (удаление/бан пользователей, секретные достижения) по e-mail.
set -euo pipefail
[ "$(id -u)" = 0 ] || exec sudo bash "$0" "$@"
ENV=/opt/svaga/api/.env
[ -f "$ENV" ] || { echo "Сначала выполни setup.sh"; exit 1; }
read -rp "E-mail аккаунта Создателя: " MAIL
case "$MAIL" in *@*.*) ;; *) echo "Это не похоже на e-mail."; exit 1;; esac
sed -i '/^CREATOR_EMAIL=/d' "$ENV"
printf 'CREATOR_EMAIL=%s\n' "$MAIL" >> "$ENV"
chown svaga:svaga "$ENV"; chmod 600 "$ENV"
systemctl restart svaga-api
sleep 2
curl -s http://127.0.0.1:3300/health; echo
echo "Аккаунт с этим e-mail получит роль Создателя (зарегистрируйся в приложении, если ещё нет)."
