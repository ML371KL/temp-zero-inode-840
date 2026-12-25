#!/bin/bash
# Пароль страницы 840 и токен записи. Запускает владелец на Mac: пароль вводится здесь и в репозиторий не попадает.
#   ./set-secrets.sh           задать или сменить пароль страницы (PAGE_PASSWORD); в конце сценарий сам проверяет вход
#   ./set-secrets.sh --token   то же и новый токен записи (FEED_TOKEN), его знает только сервер. Нужен при первой установке
set -euo pipefail
cd "$(dirname "$0")/../../worker-panel"
FEED=https://radar840-panel.financehub.workers.dev/feed
WAIT="${PANEL840_WAIT:-5}"

while :; do
  read -r -s -p "Пароль страницы (символы не видны): " pass; echo
  read -r -s -p "Ещё раз: " again; echo
  if [ -z "$pass" ]; then echo "Пусто, введите ещё раз."
  elif [ "$pass" != "$again" ]; then echo "Не совпало, введите ещё раз."
  # стрелки и вставка дают невидимые символы, а пробелы по краям страница отрезает: такой пароль потом не подошёл бы
  elif printf '%s' "$pass" | LC_ALL=C grep -q '[[:cntrl:]]\|^ \| $'; then echo "Есть лишний пробел или служебный символ, введите ещё раз."
  else break; fi
done
echo "Принято, символов: ${#pass}. Записываю…"
printf '%s' "$pass" | npx --yes wrangler@4.92.0 secret put PAGE_PASSWORD

if [ "${1:-}" = --token ]; then
  token="$(openssl rand -hex 32)"
  printf '%s' "$token" | npx --yes wrangler@4.92.0 secret put FEED_TOKEN
  printf 'Authorization: Bearer %s\n' "$token" | ssh -i ~/.ssh/vps_claude claude@46.62.207.91 \
    'grep -qxF panel840/ /etc/.gitignore || echo panel840/ | sudo tee -a /etc/.gitignore >/dev/null; sudo install -d -m 0700 /etc/panel840 && sudo tee /etc/panel840/auth >/dev/null && sudo chmod 0600 /etc/panel840/auth'
fi

# Новый пароль доходит до узлов Cloudflare за время до минуты. Заголовок — через stdin, чтобы пароля не было в списке процессов
code=000
for _ in $(seq 24); do
  code="$(printf '%s' "$pass" | node -e 'process.stdout.write("Authorization: Bearer " + encodeURIComponent(require("fs").readFileSync(0, "utf8")) + "\n")' \
    | curl -s -m 10 -o /dev/null -w '%{http_code}' -H @- "$FEED" || true)"
  case "$code" in
    200) echo "Готово: вход с этим паролем проверен, страница откроется."; exit 0;;
    404) echo "Пароль верный, но сводки бота ещё нет: её пришлёт сервер."; exit 0;;
  esac
  sleep "$WAIT"
done
echo "Пароль записан, но вход пока не проходит (ответ $code). Подождите минуту и попробуйте на странице." >&2
exit 1
