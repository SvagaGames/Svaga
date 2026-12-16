#!/usr/bin/env bash
# Svaga: резервная копия базы svaga и аватаров. Запускается сам каждую ночь (svaga-backup.timer),
# можно и вручную: bash /opt/svaga/backup.sh
# Хранит 14 последних ежедневных копий и 8 последних воскресных.
set -euo pipefail
[ "$(id -u)" = 0 ] || exec sudo bash "$0" "$@"

DIR=/home/garik/svaga/backups
DAY="$(date +%F)"
# раньше копии лежали в /root/svaga/svaga1/backups: переносим один раз, ничего не теряя
OLD=/root/svaga/svaga1/backups
if [ -d "$OLD" ] && [ ! -L "$OLD" ] && [ ! -e "$DIR/.moved" ]; then
  mkdir -p "$DIR"
  cp -a "$OLD"/. "$DIR"/ && touch "$DIR/.moved"
fi
mkdir -p "$DIR/daily" "$DIR/weekly"
chmod 700 "$DIR"
chown -R garik:garik "$DIR" 2>/dev/null || true   # папка видна и доступна garik

DUMP="$DIR/daily/svaga-$DAY.dump"
TMP="$DUMP.part"
# свой формат pg_dump: сжатый, восстанавливается выборочно через pg_restore
sudo -u postgres pg_dump -Fc -Z 6 svaga > "$TMP"
mv "$TMP" "$DUMP"
[ -d /opt/svaga/data/avatars ] && tar -czf "$DIR/daily/avatars-$DAY.tar.gz" -C /opt/svaga/data avatars

# проверка: копия читается и в ней есть таблица пользователей
LIST="$(pg_restore -l "$DUMP" 2>/dev/null || true)"
if ! grep -q "TABLE public users" <<<"$LIST"; then
  echo "Копия $DUMP повреждена или неполная" >&2
  exit 1
fi

# по воскресеньям копия уходит ещё и в недельные
if [ "$(date +%u)" = 7 ]; then
  cp "$DUMP" "$DIR/weekly/"
  [ -f "$DIR/daily/avatars-$DAY.tar.gz" ] && cp "$DIR/daily/avatars-$DAY.tar.gz" "$DIR/weekly/"
fi

# оставить N самых свежих файлов по шаблону, остальные удалить
keep() { find "$1" -maxdepth 1 -name "$2" -printf '%T@ %p\n' | sort -rn | tail -n +"$(( $3 + 1 ))" | cut -d' ' -f2- | xargs -r rm -f; }
keep "$DIR/daily" 'svaga-*.dump' 14
keep "$DIR/daily" 'avatars-*.tar.gz' 14
keep "$DIR/weekly" 'svaga-*.dump' 8
keep "$DIR/weekly" 'avatars-*.tar.gz' 8

# для отчёта «Сервер» в панели создателя: когда и какого размера была последняя копия
SIZE="$(du -h "$DUMP" | cut -f1)"
if [ -d /opt/svaga/data ]; then
  printf '{"at":"%s","size":"%s"}\n' "$(date -u +%FT%TZ)" "$SIZE" > /opt/svaga/data/backup-status.json
  chown svaga:svaga /opt/svaga/data/backup-status.json 2>/dev/null || true
fi
chown -R garik:garik "$DIR" 2>/dev/null || true
echo "Копия готова: $DUMP ($SIZE)"
