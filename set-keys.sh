#!/usr/bin/env bash
# Ключи внешних сервисов: Яндекс Диск (хранилище Svaga Vault), TMDB (каталог Svaga Movies), Steam (импорт библиотеки), RetroAchievements, MobyGames (необязательно), Google Books (необязательно), Telegram-бот (мини-приложение).
# Пустой ввод = оставить как есть. Пишет в /opt/svaga/api/.env и перезапускает API.
set -euo pipefail
[ "$(id -u)" = 0 ] || exec sudo bash "$0" "$@"
ENV=/opt/svaga/api/.env
[ -f "$ENV" ] || { echo "Сначала выполни setup.sh"; exit 1; }
put() {
  local name="$1" value="$2"
  [ -n "$value" ] || return 0
  case "$value" in *[!A-Za-z0-9_+=/:-]*) echo "$name: недопустимые символы, пропускаю."; return 0;; esac
  sed -i "/^$name=/d" "$ENV"
  printf '%s=%s\n' "$name" "$value" >> "$ENV"
  echo "$name записан."
}
echo "TMDB (фильмы и сериалы для Svaga Movies): https://www.themoviedb.org/settings/api -> API Key (v3) или API Read Access Token"
read -rsp "TMDB_API_KEY (ввод скрыт, Enter = пропустить): " V; echo; put TMDB_API_KEY "$V"
echo "Steam Web API key: https://steamcommunity.com/dev/apikey (домен можно указать svagagames.github.io)"
read -rsp "STEAM_API_KEY (ввод скрыт, Enter = пропустить): " V; echo; put STEAM_API_KEY "$V"
echo "RetroAchievements: https://retroachievements.org/settings -> Keys -> Web API Key"
read -rsp "RA_API_KEY (ввод скрыт, Enter = пропустить): " V; echo; put RA_API_KEY "$V"
echo "MobyGames (необязательно): https://www.mobygames.com/info/api/"
read -rsp "MOBYGAMES_API_KEY (ввод скрыт, Enter = пропустить): " V; echo; put MOBYGAMES_API_KEY "$V"
echo "Яндекс Диск для Svaga Vault: токен OAuth с доступом к папке приложения (инструкция в гайде «Запуск и магазины»)"
read -rsp "YANDEX_DISK_TOKEN (ввод скрыт, Enter = пропустить): " V; echo; put YANDEX_DISK_TOKEN "$V"
echo "Google Books (необязательно, книги работают и без ключа): https://console.cloud.google.com -> Books API -> ключ"
read -rsp "GOOGLE_BOOKS_KEY (ввод скрыт, Enter = пропустить): " V; echo; put GOOGLE_BOOKS_KEY "$V"
echo "Telegram-бот для мини-приложения Svaga Archive: @BotFather -> /newbot -> токен вида 123456:ABC..."
read -rsp "TELEGRAM_BOT_TOKEN (ввод скрыт, Enter = пропустить): " V; echo; put TELEGRAM_BOT_TOKEN "$V"
chown svaga:svaga "$ENV"; chmod 600 "$ENV"
systemctl restart svaga-api
sleep 2
curl -s http://127.0.0.1:3300/health; echo
