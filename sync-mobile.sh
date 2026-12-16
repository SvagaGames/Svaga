#!/usr/bin/env bash
# Запускает сбор каталога Java ME / Symbian (IGDB + Wikidata + MobyGames при наличии ключа) и показывает ход.
# Сервер и так делает это сам раз в неделю; скрипт нужен, чтобы запустить сразу.
set -euo pipefail
API=http://127.0.0.1:3300
read -rp "E-mail Создателя: " MAIL
read -rsp "Пароль: " PASS; echo
TOKEN="$(curl -s -X POST "$API/v1/auth/login" -H 'content-type: application/json' \
  -d "$(printf '{"email":"%s","password":"%s"}' "$MAIL" "$PASS")" | sed -n 's/.*"accessToken":"\([^"]*\)".*/\1/p')"
[ -n "$TOKEN" ] || { echo "Не удалось войти."; exit 1; }
curl -s -X POST "$API/v1/admin/sync-mobile" -H "authorization: Bearer $TOKEN"; echo
for i in $(seq 1 120); do
  sleep 10
  S="$(curl -s "$API/v1/admin/sync-mobile" -H "authorization: Bearer $TOKEN")"
  echo "$S"
  case "$S" in *'"state":"done"'*) break;; esac
done
