#!/usr/bin/env bash
# Загружает стартовый набор игр Java ME / Symbian (N-Gage) в каталог. Нужен аккаунт Создателя.
# Повторный запуск безопасен: уже существующие игры пропускаются.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
FILE="${1:-$HERE/seed/java-symbian-starter.json}"
[ -f "$FILE" ] || { echo "Нет файла $FILE"; exit 1; }
API=http://127.0.0.1:3300
read -rp "E-mail Создателя: " MAIL
read -rsp "Пароль: " PASS; echo
TOKEN="$(curl -s -X POST "$API/v1/auth/login" -H 'content-type: application/json' \
  -d "$(printf '{"email":"%s","password":"%s"}' "$MAIL" "$PASS")" | sed -n 's/.*"accessToken":"\([^"]*\)".*/\1/p')"
[ -n "$TOKEN" ] || { echo "Не удалось войти (проверь e-mail и пароль)."; exit 1; }
curl -s -X POST "$API/v1/admin/import-games" -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' --data-binary @"$FILE"
echo
