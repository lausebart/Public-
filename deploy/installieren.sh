#!/bin/sh
# Kopiert die App aus diesem Repo nach /opt/kisros-super und (re)startet den Dienst.
# Fasst /etc/kisros/*.env und die gespeicherten Listen (/var/lib/kisros-super) nicht an.
set -eu
REPO="$(cd "$(dirname "$0")/.." && pwd)"
sudo mkdir -p /opt/kisros-super
sudo rm -rf /opt/kisros-super/lib /opt/kisros-super/public
sudo cp -r "$REPO/server.mjs" "$REPO/lib" "$REPO/public" /opt/kisros-super/
sudo cp "$REPO/deploy/kisros-super.service" /etc/systemd/system/kisros-super.service
sudo systemctl daemon-reload
sudo systemctl enable kisros-super >/dev/null 2>&1 || true
sudo systemctl restart kisros-super
sleep 1
sudo systemctl --no-pager --lines=5 status kisros-super | sed -n '1,12p'
