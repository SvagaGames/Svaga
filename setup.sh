#!/usr/bin/env bash
# Svaga Archive API - installer. Safe to re-run. Does not touch other sites/databases.
set -euo pipefail

[ "$(id -u)" = 0 ] || exec sudo bash "$0" "$@"
HERE="$(cd "$(dirname "$0")" && pwd)"
cd /tmp

DOMAIN="103-114-43-66.sslip.io"
APP=/opt/svaga/api
API_PORT=3300
SSL_PORT=8443
NODE_BIN="$(command -v node || true)"

step() { echo; echo "==> $*"; }
[ -n "$NODE_BIN" ] || { echo "Node.js не найден"; exit 1; }

step "Проверка портов $API_PORT и $SSL_PORT"
if [ ! -f /etc/systemd/system/svaga-api.service ]; then
  for p in "$API_PORT" "$SSL_PORT"; do
    if ss -tln | awk '{print $4}' | grep -qE "[:.]${p}\$"; then
      echo "Порт $p уже занят другой программой. Останавливаюсь, ничего не менял."
      exit 1
    fi
  done
fi

step "Пакеты (unzip, rsync, certbot)"
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq unzip rsync certbot openssl >/dev/null

step "Системный пользователь svaga"
id svaga >/dev/null 2>&1 || useradd --system --home /opt/svaga --shell /usr/sbin/nologin svaga
mkdir -p "$APP"
rsync -a --exclude .env --exclude node_modules "$HERE/api/" "$APP/"
install -m 755 "$HERE/set-twitch.sh" /opt/svaga/set-twitch.sh
install -m 755 "$HERE/set-translate.sh" /opt/svaga/set-translate.sh
mkdir -p /opt/svaga/seed; [ -d "$HERE/seed" ] && cp -r "$HERE/seed/." /opt/svaga/seed/
for f in set-creator.sh set-smtp.sh set-oauth.sh set-vk-443.sh set-vk-relay.sh import-seed.sh set-keys.sh sync-mobile.sh backup.sh backup-check.sh monitor.sh; do [ -f "$HERE/$f" ] && install -m 755 "$HERE/$f" "/opt/svaga/$f"; done

echo "Версия сервера в этом архиве: $(grep -o '"version": "[^"]*"' "$HERE/api/package.json")"

step "База данных svaga (отдельная, чужие базы не трогаю)"
NEW_ENV=0
if [ ! -f "$APP/.env" ]; then
  NEW_ENV=1
  DBPASS="$(openssl rand -hex 24)"
  JWT="$(openssl rand -hex 48)"
  role_exists="$(sudo -u postgres psql -tAc "SELECT 1 FROM pg_roles WHERE rolname='svaga'")"
  if [ "$role_exists" = "1" ]; then
    sudo -u postgres psql -v ON_ERROR_STOP=1 -qc "ALTER ROLE svaga WITH LOGIN PASSWORD '$DBPASS'"
  else
    sudo -u postgres psql -v ON_ERROR_STOP=1 -qc "CREATE ROLE svaga LOGIN PASSWORD '$DBPASS'"
  fi
fi
db_exists="$(sudo -u postgres psql -tAc "SELECT 1 FROM pg_database WHERE datname='svaga'")"
[ "$db_exists" = "1" ] || sudo -u postgres createdb -O svaga svaga

if [ "$NEW_ENV" = "1" ]; then
  cat > "$APP/.env" <<EOF
NODE_ENV=production
HOST=127.0.0.1
PORT=$API_PORT
DATABASE_URL=postgres://svaga:${DBPASS}@127.0.0.1:5432/svaga
JWT_SECRET=${JWT}
TWITCH_CLIENT_ID=
TWITCH_CLIENT_SECRET=
EOF
fi
mkdir -p /opt/svaga/data/avatars
chown -R svaga:svaga /opt/svaga
chmod 600 "$APP/.env"

step "Установка зависимостей Node.js"
sudo -u svaga -H bash -c "cd '$APP' && npm install --omit=dev --no-audit --no-fund --loglevel=error"

step "Служба svaga-api"
cat > /etc/systemd/system/svaga-api.service <<EOF
[Unit]
Description=Svaga Archive API
After=network.target postgresql.service

[Service]
User=svaga
Group=svaga
WorkingDirectory=$APP
EnvironmentFile=$APP/.env
ExecStart=$NODE_BIN src/server.js
Restart=always
RestartSec=3
NoNewPrivileges=true
ProtectSystem=full
PrivateTmp=true

[Install]
WantedBy=multi-user.target
EOF
systemctl daemon-reload
systemctl enable svaga-api >/dev/null 2>&1
systemctl restart svaga-api

# всё, что было в /root (ключи подписи, копии, папки приложений), переезжает в /home/garik/svaga
[ -f "$HERE/migrate-to-garik.sh" ] && bash "$HERE/migrate-to-garik.sh" || true

step "Резервные копии: каждую ночь в 04:30, папка /home/garik/svaga/backups"
cat > /etc/systemd/system/svaga-backup.service <<'EOF'
[Unit]
Description=Svaga database backup
After=postgresql.service

[Service]
Type=oneshot
ExecStart=/bin/bash /opt/svaga/backup.sh
EOF
cat > /etc/systemd/system/svaga-backup.timer <<'EOF'
[Unit]
Description=Svaga database backup every night

[Timer]
OnCalendar=*-*-* 04:30:00
Persistent=true
RandomizedDelaySec=10min

[Install]
WantedBy=timers.target
EOF
systemctl daemon-reload
systemctl enable --now svaga-backup.timer >/dev/null 2>&1
# первая копия сразу, если ещё ни одной нет
ls /home/garik/svaga/backups/daily/svaga-*.dump >/dev/null 2>&1 || bash /opt/svaga/backup.sh || echo "Первая копия не получилась — проверь: bash /opt/svaga/backup.sh"

step "Мониторинг: проверка сервера каждые 5 минут, сообщения создателю в Telegram"
cat > /etc/systemd/system/svaga-monitor.service <<'EOF'
[Unit]
Description=Svaga server check

[Service]
Type=oneshot
ExecStart=/bin/bash /opt/svaga/monitor.sh
EOF
cat > /etc/systemd/system/svaga-monitor.timer <<'EOF'
[Unit]
Description=Svaga server check every 5 minutes

[Timer]
OnBootSec=3min
OnUnitActiveSec=5min

[Install]
WantedBy=timers.target
EOF
systemctl daemon-reload
systemctl enable --now svaga-monitor.timer >/dev/null 2>&1

step "nginx: страница Svaga News + проверка домена для сертификата"
[ -f /etc/nginx/sites-available/svaganews ] && cp -n /etc/nginx/sites-available/svaganews /root/svaganews.nginx.bak || true
cat > /etc/nginx/sites-available/svaganews <<'EOF'
server {
    listen 80 default_server;
    listen [::]:80 default_server;
    server_name _;
    root /var/www/svaganews;
    index index.html;
    location ^~ /.well-known/acme-challenge/ {
        root /var/www/svaganews;
        try_files $uri =404;
    }
    location / { try_files $uri $uri/ =404; }
}
EOF
ln -sf /etc/nginx/sites-available/svaganews /etc/nginx/sites-enabled/svaganews
nginx -t
systemctl reload nginx

step "HTTPS-сертификат для $DOMAIN"
getent hosts "$DOMAIN" >/dev/null || { echo "Домен $DOMAIN не резолвится. Проверь интернет на сервере."; exit 1; }
if [ ! -d "/etc/letsencrypt/live/$DOMAIN" ]; then
  certbot certonly --webroot -w /var/www/svaganews -d "$DOMAIN" \
    --non-interactive --agree-tos --register-unsafely-without-email \
    --deploy-hook "systemctl reload nginx"
fi

step "nginx: HTTPS API на порту $SSL_PORT"
cat > /etc/nginx/sites-available/svaga-api <<'EOF'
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
EOF
sed -i "s/__DOMAIN__/$DOMAIN/g" /etc/nginx/sites-available/svaga-api
ln -sf /etc/nginx/sites-available/svaga-api /etc/nginx/sites-enabled/svaga-api
nginx -t
systemctl reload nginx
ufw allow "$SSL_PORT/tcp" >/dev/null

step "Проверка"
sleep 3
echo -n "Локально:  "; curl -s "http://127.0.0.1:$API_PORT/health" || echo "НЕ ОТВЕЧАЕТ"
echo
echo -n "По HTTPS: "; curl -s "https://$DOMAIN:$SSL_PORT/health" || echo "НЕ ОТВЕЧАЕТ"
echo
systemctl is-active svaga-api

echo
echo "ГОТОВО. Адрес API: https://$DOMAIN:$SSL_PORT"
echo "Каталог игр заработает после: bash /opt/svaga/set-twitch.sh"
