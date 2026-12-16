#!/usr/bin/env bash
# Создаёт постоянный ключ подписи APK (один раз). Дальше все сборки подписываются им,
# поэтому новая версия всегда ставится поверх старой, а Google/VK/Яндекс привязываются к одному отпечатку.
# Если на сервере уже есть debug-ключ, прежние установки не потеряют обновления: берём именно его.
set -euo pipefail
DIR="${SVAGA_KEYS:-/home/garik/svaga/svaga-keys}"
[ -d /root/svaga-keys ] && [ ! -L /root/svaga-keys ] && [ ! -d "$DIR" ] && { echo "==> Переношу /root/svaga-keys в $DIR"; mkdir -p "$(dirname "$DIR")"; mv /root/svaga-keys "$DIR"; }
mkdir -p "$DIR"; chmod 700 "$DIR"
PROPS="$DIR/keystore.properties"
if [ ! -f "$PROPS" ]; then
  if [ -f /root/.android/debug.keystore ]; then
    echo "==> Беру существующий debug-ключ этого сервера (обновления поверх установленной версии продолжат работать)"
    cp /root/.android/debug.keystore "$DIR/svaga.jks"
    printf 'storeFile=%s\nstorePassword=android\nkeyAlias=androiddebugkey\nkeyPassword=android\n' "$DIR/svaga.jks" > "$PROPS"
  else
    echo "==> Создаю новый ключ"
    PASS="$(openssl rand -hex 12)"
    keytool -genkeypair -keystore "$DIR/svaga.jks" -alias svaga -keyalg RSA -keysize 2048 -validity 10000 \
      -storepass "$PASS" -keypass "$PASS" -dname "CN=Svaga Games, O=Svaga Games, C=RU" >/dev/null 2>&1
    printf 'storeFile=%s\nstorePassword=%s\nkeyAlias=svaga\nkeyPassword=%s\n' "$DIR/svaga.jks" "$PASS" "$PASS" > "$PROPS"
  fi
  chmod 600 "$PROPS" "$DIR/svaga.jks"
fi
sed -i "s|^storeFile=.*|storeFile=$DIR/svaga.jks|" "$PROPS"
ALIAS="$(grep '^keyAlias=' "$PROPS" | cut -d= -f2-)"; PASS="$(grep '^storePassword=' "$PROPS" | cut -d= -f2-)"
echo
echo "Ключ: $DIR/svaga.jks"
echo "Отпечатки (нужны для регистрации приложения в Google/VK):"
keytool -list -v -keystore "$DIR/svaga.jks" -alias "$ALIAS" -storepass "$PASS" 2>/dev/null | grep -E "SHA1|SHA256"
echo
echo "ВАЖНО: сохрани копию папки $DIR у себя (например, скачай svaga.jks и keystore.properties)."
echo "Без этого ключа обновления придётся ставить только после удаления приложения."
