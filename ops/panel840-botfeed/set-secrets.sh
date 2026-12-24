#!/bin/bash
# Пароль страницы 840 и токен записи. Запускает владелец на Mac: пароль вводится здесь и в репозиторий не попадает.
#   PAGE_PASSWORD — пароль страницы (чтение результата бота); FEED_TOKEN — длинный случайный токен записи, его знает только сервер.
set -euo pipefail
cd "$(dirname "$0")/../../worker-panel"
read -r -s -p "Пароль страницы: " pass; echo
[ -n "$pass" ] || { echo "пустой пароль" >&2; exit 1; }
token="$(openssl rand -hex 32)"
printf '%s' "$pass" | npx --yes wrangler@4.92.0 secret put PAGE_PASSWORD
printf '%s' "$token" | npx --yes wrangler@4.92.0 secret put FEED_TOKEN
printf 'Authorization: Bearer %s\n' "$token" | ssh -i ~/.ssh/vps_claude claude@46.62.207.91 \
  'grep -qxF panel840/ /etc/.gitignore || echo panel840/ | sudo tee -a /etc/.gitignore >/dev/null; sudo install -d -m 0700 /etc/panel840 && sudo tee /etc/panel840/auth >/dev/null && sudo chmod 0600 /etc/panel840/auth'
echo "Готово: пароль и токен на месте."
