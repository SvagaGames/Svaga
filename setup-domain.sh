#!/usr/bin/env bash
# Подключает свой домен к API Svaga Archive (HTTPS на порту 8443). Безопасно запускать повторно.
# Порт 443 занят VPN (Ярило / xray), его не трогаем, поэтому API живёт на :8443.
set -euo pipefail
[ "$(id -u)" = 0 ] || exec sudo bash "$0" "$@"
cd /tmp

API_DOMAIN="${1:-api.svagagames.ru}"
IP="103.114.43.66"

echo "==> Проверка DNS для $API_DOMAIN"
RESOLVED="$(getent ahostsv4 "$API_DOMAIN" 2>/dev/null | awk '{print $1; exit}' || true)"
echo "Домен указывает на: ${RESOLVED:-ничего (запись не найдена)}"
if [ "$RESOLVED" != "$IP" ]; then
  echo
  echo "Домен ещё не указывает на $IP."
  echo "Добавь у регистратора A-запись:  $API_DOMAIN  ->  $IP"
  echo "Подожди 10-30 минут (иногда до пары часов) и запусти скрипт снова."
  exit 1
fi

echo "==> Сертификат Let's Encrypt для $API_DOMAIN"
if [ ! -d "/etc/letsencrypt/live/$API_DOMAIN" ]; then
  certbot certonly --webroot -w /var/www/svaganews -d "$API_DOMAIN" \
    --non-interactive --agree-tos --register-unsafely-without-email \
    --deploy-hook "systemctl reload nginx"
fi

echo "==> nginx: $API_DOMAIN на порту 8443"
cat > /etc/nginx/sites-available/svaga-api-domain <<'NGINX'
server {
    listen 8443 ssl http2;
    listen [::]:8443 ssl http2;
    server_name __DOMAIN__;

    ssl_certificate     /etc/letsencrypt/live/__DOMAIN__/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/__DOMAIN__/privkey.pem;
    ssl_protocols TLSv1.2 TLSv1.3;

    client_max_body_size 2m;

    location / {
        proxy_pass http://127.0.0.1:3300;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_read_timeout 30s;
    }
}
NGINX
sed -i "s/__DOMAIN__/$API_DOMAIN/g" /etc/nginx/sites-available/svaga-api-domain
ln -sf /etc/nginx/sites-available/svaga-api-domain /etc/nginx/sites-enabled/svaga-api-domain
nginx -t
systemctl reload nginx

echo "==> Новый адрес для входа через Google, Яндекс и VK"
ENV=/opt/svaga/api/.env
sed -i '/^PUBLIC_URL=/d' "$ENV"
printf 'PUBLIC_URL=%s\n' "https://$API_DOMAIN:8443" >> "$ENV"
chown svaga:svaga "$ENV"; chmod 600 "$ENV"
systemctl restart svaga-api
sleep 3

echo "==> Проверка"
sleep 1
curl -s "https://$API_DOMAIN:8443/health" || echo "НЕ ОТВЕЧАЕТ"
echo
echo "ГОТОВО. Адрес API: https://$API_DOMAIN:8443"
echo "Старый адрес (sslip.io) продолжает работать, пока все не обновят приложения."
echo
echo "ОБЯЗАТЕЛЬНО добавь новые адреса возврата (старые пока не удаляй):"
echo "  Google Cloud Console -> Credentials -> твой OAuth-клиент -> Authorized redirect URIs:"
echo "      https://$API_DOMAIN:8443/v1/auth/oauth/google/callback"
echo "  oauth.yandex.ru -> Svaga Archive -> Redirect URI:"
echo "      https://$API_DOMAIN:8443/v1/auth/oauth/yandex/callback"
echo "  VK ID менять не нужно: он идёт через страницу на GitHub."
