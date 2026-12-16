#!/usr/bin/env bash
# Svaga: проверка, что последняя резервная копия восстанавливается.
# Разворачивает её в отдельную временную базу svaga_restore_check, считает игроков и записи и удаляет её.
# Рабочую базу svaga не трогает.
# Запуск: bash /opt/svaga/backup-check.sh
set -euo pipefail
[ "$(id -u)" = 0 ] || exec sudo bash "$0" "$@"

DIR=/home/garik/svaga/backups
LAST="$(ls -1t "$DIR"/daily/svaga-*.dump 2>/dev/null | head -1 || true)"
[ -n "$LAST" ] || { echo "Копий пока нет. Сделай: bash /opt/svaga/backup.sh"; exit 1; }

CHECK=svaga_restore_check
cleanup() { sudo -u postgres dropdb --if-exists "$CHECK" >/dev/null 2>&1 || true; }
trap cleanup EXIT
cleanup
sudo -u postgres createdb "$CHECK"
# у копии владелец svaga; во временной базе владельцы не нужны
sudo -u postgres pg_restore --no-owner --no-privileges -d "$CHECK" < "$LAST" >/dev/null 2>&1 || true

q() { sudo -u postgres psql -tAd "$CHECK" -c "$1" 2>/dev/null || echo "?"; }
users="$(q 'SELECT count(*) FROM users')"
games="$(q 'SELECT count(*) FROM user_games')"
live_users="$(sudo -u postgres psql -tAd svaga -c 'SELECT count(*) FROM users' 2>/dev/null || echo '?')"

echo "Копия:            $LAST"
echo "Игроков в копии:  $users (сейчас в базе: $live_users)"
echo "Игр в библиотеках: $games"
if [ "$users" = "?" ] || [ "$users" = "0" ]; then
  echo "ПРОВЕРКА НЕ ПРОЙДЕНА: копия не восстановилась"
  exit 1
fi
echo "ПРОВЕРКА ПРОЙДЕНА: копия восстанавливается"
