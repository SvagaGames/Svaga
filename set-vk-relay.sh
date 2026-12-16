#!/usr/bin/env bash
# Порт 443 занят VPN (xray), а VK ID не принимает адрес с портом. Поэтому VK возвращает пользователя
# на страницу-пересылку на GitHub Pages (без порта), а она сразу передаёт ответ сюда, на :8443.
set -euo pipefail
[ "$(id -u)" = 0 ] || exec sudo bash "$0" "$@"
ENV=/opt/svaga/api/.env
RELAY="https://svagagames.github.io/svaga-archive/vk/"
echo -n "==> Проверяю страницу-пересылку: "
code=$(curl -s -o /dev/null -w "%{http_code}" "$RELAY" || true); echo "$code"
[ "$code" = 200 ] || { echo "Страница не открывается. Включи GitHub Pages (Settings → Pages → main, /docs) и подожди пару минут."; exit 1; }
sed -i '/^VK_REDIRECT_URI=/d;/^VK_PUBLIC_URL=/d' "$ENV"
printf 'VK_REDIRECT_URI=%s\n' "$RELAY" >> "$ENV"
chown svaga:svaga "$ENV"; chmod 600 "$ENV"
systemctl restart svaga-api
sleep 2
curl -s http://127.0.0.1:3300/health; echo
echo "В VK ID укажи доверенный Redirect URL: $RELAY"
echo "Базовый домен: svagagames.github.io"
