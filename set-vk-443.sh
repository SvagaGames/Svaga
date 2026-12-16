#!/usr/bin/env bash
# VK ID не принимает адрес возврата с портом (:8443). Этот скрипт открывает вход VK на обычном порту 443
# (только пути /v1/auth/oauth/, остальное API остаётся на 8443) и переключает адрес возврата VK.
set -euo pipefail
[ "$(id -u)" = 0 ] || exec sudo bash "$0" "$@"
DOMAIN="103-114-43-66.sslip.io"
ENV=/opt/svaga/api/.env
[ -f "/etc/letsencrypt/live/$DOMAIN/fullchain.pem" ] || { echo "Нет сертификата для $DOMAIN — сначала setup.sh"; exit 1; }

echo "==> Кто слушает порт 443:"
OWN="$(ss -tlnpH 'sport = :443' 2>/dev/null || true)"
if [ -z "$OWN" ]; then
  echo "   никто — порт свободен"
elif echo "$OWN" | grep -q nginx; then
  echo "   nginx — добавлю отдельный сайт для $DOMAIN рядом с существующими"
else
  echo "$OWN"
  echo "Порт 443 занят другой программой (не nginx). Ничего не меняю."
  echo "Пришли этот вывод в чат — подберём другой способ."
  exit 1
fi

cat > /etc/nginx/sites-available/svaga-oauth443 <<NG
server {
    listen 443 ssl http2;
    listen [::]:443 ssl http2;
    server_name $DOMAIN;
    ssl_certificate     /etc/letsencrypt/live/$DOMAIN/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/$DOMAIN/privkey.pem;
    ssl_protocols TLSv1.2 TLSv1.3;
    location /v1/auth/oauth/ {
        proxy_pass http://127.0.0.1:3300;
        proxy_set_header Host \$host;
        proxy_set_header X-Real-IP \$remote_addr;
        proxy_set_header X-Forwarded-For \$proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto \$scheme;
    }
    location / { return 404; }
}
NG
ln -sf /etc/nginx/sites-available/svaga-oauth443 /etc/nginx/sites-enabled/svaga-oauth443
nginx -t
systemctl reload nginx
ufw allow 443/tcp >/dev/null 2>&1 || true

sed -i '/^VK_PUBLIC_URL=/d' "$ENV"
printf 'VK_PUBLIC_URL=https://%s\n' "$DOMAIN" >> "$ENV"
chown svaga:svaga "$ENV"; chmod 600 "$ENV"
systemctl restart svaga-api
sleep 2
echo -n "==> Проверка 443: "
curl -s -o /dev/null -w "%{http_code}\n" "https://$DOMAIN/v1/auth/oauth/vk/callback" || true
echo "(ответ 400 или 302 — это нормально: путь работает; 000 — порт недоступен снаружи)"
echo
echo "В VK ID укажи доверенный Redirect URL:"
echo "  https://$DOMAIN/v1/auth/oauth/vk/callback"
