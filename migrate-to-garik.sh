#!/usr/bin/env bash
# Svaga: переносит всё, что связано с проектами Svaga, из /root в /home/garik/svaga:
# ключи подписи, резервные копии, папки приложений, VPN, заметки. Ничего не теряет:
# каждый файл копируется, сверяется по содержимому, и только потом удаляется оригинал.
# На старом месте остаётся ссылка, поэтому старые пути и службы продолжают работать.
# Запуск (можно повторять, уже перенесённое пропускается): bash api/migrate-to-garik.sh
set -uo pipefail
[ "$(id -u)" = 0 ] || exec sudo bash "$0" "$@"

ROOTD="${ROOTD:-/root}"
OWNER="${OWNER:-garik}"
DEST="${DEST:-/home/$OWNER/svaga}"
id "$OWNER" >/dev/null 2>&1 || { echo "Нет пользователя $OWNER"; exit 1; }
command -v rsync >/dev/null || { echo "==> Ставлю rsync"; apt-get install -y -qq rsync >/dev/null; }
mkdir -p "$DEST"
fail=0; moved=()

# move SRC DST — копия, сверка, замена оригинала ссылкой
move() {
  local src="$1" dst="$2"
  [ -e "$src" ] && [ ! -L "$src" ] || return 0
  mkdir -p "$(dirname "$dst")"
  if [ -d "$src" ]; then
    mkdir -p "$dst"
    rsync -a "$src"/ "$dst"/ || { echo "!! не скопировалось: $src"; fail=1; return; }
    [ -z "$(rsync -rcn --itemize-changes "$src"/ "$dst"/ | head -1)" ] || { echo "!! не совпало, оставляю на месте: $src"; fail=1; return; }
  else
    rsync -a "$src" "$dst" || { echo "!! не скопировалось: $src"; fail=1; return; }
    cmp -s "$src" "$dst" || { echo "!! не совпало, оставляю на месте: $src"; fail=1; return; }
  fi
  rm -rf "$src" && ln -s "$dst" "$src"
  moved+=("$src -> $dst")
}

# 1. дерево /root/svaga (svaga1: ключи, резервные копии и всё остальное)
if [ -d "$ROOTD/svaga" ] && [ ! -L "$ROOTD/svaga" ]; then
  for sub in "$ROOTD"/svaga/svaga1/* "$ROOTD"/svaga/svaga1/.[!.]*; do
    [ -e "$sub" ] || continue
    [ -L "$sub" ] && continue
    move "$sub" "$DEST/$(basename "$sub")"
  done
  for sub in "$ROOTD"/svaga/*; do
    [ -e "$sub" ] || continue
    [ "$(basename "$sub")" = svaga1 ] && continue
    [ -L "$sub" ] && continue
    move "$sub" "$DEST/$(basename "$sub")"
  done
fi
# 2. ключи в старом месте
move "$ROOTD/svaga-keys" "$DEST/svaga-keys"

# 3. всё остальное в /root, что относится к проектам Svaga
shopt -s nocaseglob nullglob
for p in "$ROOTD"/*svaga* "$ROOTD"/*yarilo* "$ROOTD"/*vpn* "$ROOTD"/*vault* "$ROOTD"/*movies* "$ROOTD"/*books* \
         "$ROOTD"/*emulator* "$ROOTD"/*legend* "$ROOTD"/*life* "$ROOTD"/*archive* "$ROOTD"/*studio*; do
  [ "$p" = "$ROOTD/svaga" ] && continue
  [ -L "$p" ] && continue
  move "$p" "$DEST/$(basename "$p")"
done
shopt -u nocaseglob nullglob

# 4. старый корень /root/svaga: если в нём остались только ссылки, заменить его одной ссылкой; svaga1 — псевдоним (старые пути работают)
if [ -d "$ROOTD/svaga" ] && [ ! -L "$ROOTD/svaga" ]; then
  if [ -z "$(find "$ROOTD/svaga" -mindepth 1 ! -type l ! -type d | head -1)" ] && [ -z "$(find "$ROOTD/svaga" -mindepth 1 -type d -empty -o -mindepth 1 -type d | grep -v "/svaga1$" | head -1)" ]; then
    rm -rf "$ROOTD/svaga" && ln -s "$DEST" "$ROOTD/svaga"
  fi
fi
[ -L "$ROOTD/svaga" ] && [ ! -e "$DEST/svaga1" ] && ln -s . "$DEST/svaga1"

# 5. пути внутри ключей и права
if [ -f "$DEST/svaga-keys/keystore.properties" ]; then
  sed -i "s|^storeFile=.*|storeFile=$DEST/svaga-keys/svaga.jks|" "$DEST/svaga-keys/keystore.properties"
  chmod 700 "$DEST/svaga-keys"; chmod 600 "$DEST/svaga-keys"/* 2>/dev/null || true
fi
[ -d "$DEST/backups" ] && chmod 700 "$DEST/backups"
chown -R "$OWNER:$OWNER" "$DEST"

echo
if [ "${#moved[@]}" = 0 ]; then echo "Переносить нечего: в $ROOTD ничего нового."; else
  echo "Перенесено в $DEST:"; printf '  %s\n' "${moved[@]}"; fi
# 6. что ещё ссылается на /root (служба или nginx) — посмотреть глазами
refs="$(grep -ls "$ROOTD/" /etc/systemd/system/*.service /etc/nginx/sites-enabled/* /etc/nginx/conf.d/* 2>/dev/null || true)"
[ -n "$refs" ] && { echo; echo "Эти файлы настроек упоминают $ROOTD (работают через ссылки, ничего менять не нужно, если службы запускаются):"; echo "$refs" | sed 's/^/  /'; }
[ "$fail" = 0 ] || { echo; echo "Часть файлов не перенесена (см. «!!» выше), они остались в $ROOTD."; exit 1; }
