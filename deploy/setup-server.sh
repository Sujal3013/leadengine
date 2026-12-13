#!/bin/bash
# Setup and update of an Ubuntu 24.04 server for leadengine. Run as root from a checkout of the repo:
#   git clone <repo URL> ~/leadengine-src && sudo bash ~/leadengine-src/deploy/setup-server.sh
# Update later:  cd ~/leadengine-src && git pull && sudo bash deploy/setup-server.sh
#
# It installs Node 26, makes a "leadengine" user, copies the code from this checkout into
# /opt/leadengine (so the run user needs no access to the private repo), installs the packages and
# the twice-a-day timer. It never touches /opt/leadengine/.env or /opt/leadengine/output/, never
# writes keys, and does not start a run (docs/handover/DEPLOY.md).
set -euo pipefail
SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
APP=/opt/leadengine
NODE_MAJOR=26

[ "$(id -u)" -eq 0 ] || { echo "run as root (sudo)"; exit 1; }
[ "$SRC" != "$APP" ] || { echo "run it from the repo checkout, not from $APP"; exit 1; }

echo "== packages"
apt-get update -y
apt-get install -y ca-certificates curl rsync

if ! command -v node >/dev/null || [ "$(node -p 'process.versions.node.split(".")[0]')" -lt "$NODE_MAJOR" ]; then
  echo "== Node $NODE_MAJOR (NodeSource)"
  curl -fsSL "https://deb.nodesource.com/setup_${NODE_MAJOR}.x" | bash -
  apt-get install -y nodejs
fi
node -v

echo "== user and code"
id leadengine >/dev/null 2>&1 || useradd --system --create-home --shell /bin/bash leadengine
install -d -o leadengine -g leadengine "$APP"
# The code only: keys, data and installed packages on the server stay as they are.
rsync -a --delete --exclude '.git/' --exclude '.env' --exclude 'output/' --exclude 'node_modules/' --exclude '*.lock' "$SRC/" "$APP/"
chown -R leadengine:leadengine "$APP"
install -d -o leadengine -g leadengine -m 700 "$APP/output"

echo "== npm packages"
sudo -u leadengine bash -c "cd $APP && npm ci --omit=dev"

echo "== timer"
install -m 644 "$APP/deploy/leadengine.service" /etc/systemd/system/leadengine.service
install -m 644 "$APP/deploy/leadengine.timer" /etc/systemd/system/leadengine.timer
systemctl daemon-reload
systemctl enable --now leadengine.timer
systemctl list-timers leadengine.timer --no-pager

if [ ! -f "$APP/.env" ]; then
  echo
  echo "NEXT: copy your .env to $APP/.env (owner leadengine, chmod 600): docs/handover/DEPLOY.md step 3."
  echo "Until then each run stops at once and reports 'keys missing'."
fi
