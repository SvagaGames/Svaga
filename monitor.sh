#!/usr/bin/env bash
# Svaga: проверка сервера каждые 5 минут (служба svaga-monitor.timer). Пишет создателю в Telegram,
# когда что-то сломалось и когда починилось: API не отвечает, мало места на диске, нет свежей копии базы,
# скоро истекает HTTPS-сертификат, остановлены Postgres или nginx. Если API молчит 3 проверки подряд — перезапускает его.
# Вручную: bash /opt/svaga/monitor.sh   (покажет состояние, ничего не отправит, если всё в порядке)
set -uo pipefail
[ "$(id -u)" = 0 ] || exec sudo bash "$0" "$@"

ENV=/opt/svaga/api/.env
STATE=/opt/svaga/data/monitor-state
BACKUPS=/home/garik/svaga/backups/daily
TOKEN="$(sed -n 's/^TELEGRAM_BOT_TOKEN=//p' "$ENV" 2>/dev/null | head -1 | tr -d '"'"'"' ')"

problems=()
# 1. API
if curl -fsS -m 10 http://127.0.0.1:3300/health >/dev/null 2>&1; then
  echo 0 > "$STATE.apifail"
else
  n=$(( $(cat "$STATE.apifail" 2>/dev/null || echo 0) + 1 )); echo "$n" > "$STATE.apifail"
  problems+=("API не отвечает ($n проверки подряд)")
  if [ "$n" -ge 3 ]; then systemctl restart svaga-api && problems+=("API перезапущен"); echo 0 > "$STATE.apifail"; fi
fi
# 2. службы
for s in postgresql nginx; do systemctl is-active --quiet "$s" || problems+=("служба $s остановлена"); done
# 3. диск
USE="$(df -P /opt/svaga | awk 'NR==2 {gsub("%","",$5); print $5}')"
[ -n "$USE" ] && [ "$USE" -ge 90 ] && problems+=("диск занят на ${USE}%")
# 4. резервная копия не старше 36 часов
LAST="$(find "$BACKUPS" -maxdepth 1 -name 'svaga-*.dump' -mmin -2160 2>/dev/null | head -1)"
[ -n "$LAST" ] || problems+=("нет резервной копии за последние 36 часов")
# 5. сертификаты: меньше 14 дней
for CERT in /etc/letsencrypt/live/*/cert.pem; do
  [ -f "$CERT" ] || continue
  END="$(openssl x509 -enddate -noout -in "$CERT" | cut -d= -f2)"
  DAYS=$(( ( $(date -d "$END" +%s) - $(date +%s) ) / 86400 ))
  [ "$DAYS" -lt 14 ] && problems+=("сертификат $(basename "$(dirname "$CERT")") истекает через $DAYS дн.")
done

NOW="$(printf '%s\n' "${problems[@]:-}" | sed '/^$/d' | sort)"
WAS="$(cat "$STATE" 2>/dev/null || true)"
if [ -z "$NOW" ]; then echo "Сервер в порядке"; else echo "Проблемы:"; echo "$NOW"; fi

send() {
  [ -n "$TOKEN" ] || return 0
  IDS="$(sudo -u postgres psql -d svaga -tAc "SELECT tl.tg_id FROM telegram_links tl JOIN users u ON u.id = tl.user_id WHERE u.role = 'creator'" 2>/dev/null)"
  for id in $IDS; do
    curl -fsS -m 15 "https://api.telegram.org/bot$TOKEN/sendMessage" --data-urlencode "chat_id=$id" --data-urlencode "text=$1" >/dev/null 2>&1 || true
  done
}
if [ "$NOW" != "$WAS" ]; then
  if [ -n "$NOW" ]; then send "⚠️ Сервер Svaga: $(echo "$NOW" | paste -sd ';' | sed 's/;/; /g')"
  elif [ -n "$WAS" ]; then send "✅ Сервер Svaga снова в порядке"; fi
  printf '%s' "$NOW" > "$STATE"
fi
exit 0
