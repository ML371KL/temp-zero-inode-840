#!/bin/bash
# Установка читателя книги бота для страницы 840. Бота, его конфиг и юниты не трогает.
#   sudo ./install.sh       поставить и включить (заголовок «Authorization: Bearer …» — на stdin, если /etc/panel840/auth ещё нет)
#   sudo ./install.sh off   выключить: таймер и отправка снимаются с запуска, файлы остаются на месте
set -euo pipefail
cd "$(dirname "$0")"
[ "$(id -u)" = 0 ] || { echo "нужен root" >&2; exit 1; }
if [ "${1:-}" = off ]; then
  systemctl disable --now panel840-botfeed.timer panel840-push.path panel840-fpi.timer
  echo "выключено; страница покажет «сводка бота не обновляется»"; exit 0
fi
python3 -I test_botfeed.py
python3 -I test_shadow.py
/opt/ib840/venv/bin/python -I -B test_fpi.py
if [ ! -s /etc/panel840/auth ]; then
  IFS= read -r head || true
  case "$head" in "Authorization: Bearer "?*) ;; *) echo "на stdin нет заголовка с токеном" >&2; exit 1;; esac
  # /etc ведёт историю (etckeeper): каталог с токеном исключается до того, как файл появится
  grep -qxF 'panel840/' /etc/.gitignore 2>/dev/null || echo 'panel840/' >> /etc/.gitignore
  install -d -m 0700 /etc/panel840
  (umask 077; printf '%s\n' "$head" > /etc/panel840/auth)
fi
install -d -m 0755 /usr/local/lib/panel840
install -m 0644 botfeed.py fpi.py shadow.py /usr/local/lib/panel840/
install -m 0644 panel840-botfeed.service panel840-botfeed.timer panel840-push.service panel840-push.path panel840-fpi.service panel840-fpi.timer /etc/systemd/system/
systemd-analyze verify /etc/systemd/system/panel840-botfeed.service /etc/systemd/system/panel840-botfeed.timer /etc/systemd/system/panel840-push.service /etc/systemd/system/panel840-push.path /etc/systemd/system/panel840-fpi.service /etc/systemd/system/panel840-fpi.timer
systemctl daemon-reload
systemctl enable --now panel840-push.path panel840-botfeed.timer panel840-fpi.timer
systemctl start panel840-fpi.service || echo "расчёт об иностранных не прошёл; сводка бота от него не зависит"
journalctl -u panel840-fpi.service -n 4 --no-pager -o cat
systemctl start panel840-botfeed.service
journalctl -u panel840-botfeed.service -n 3 --no-pager -o cat
sleep 5; echo "== отправка на страницу:"; journalctl -u panel840-push.service -n 4 --no-pager -o cat; systemctl is-active panel840-push.path
