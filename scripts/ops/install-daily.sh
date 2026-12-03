#!/bin/bash
# Installs (or re-installs) the 9:30 daily run for this project folder:
#   bash scripts/ops/install-daily.sh
# Run it yourself in Terminal: Claude is not allowed to install background jobs.
# Uninstall: launchctl bootout gui/$(id -u)/com.harish.leadengine.daily
set -euo pipefail
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"  # this file is scripts/ops/install-daily.sh
LABEL=com.harish.leadengine.daily
DEST="$HOME/Library/LaunchAgents/$LABEL.plist"

# macOS (TCC) blocks launchd jobs from reading Desktop, Documents and Downloads: the job
# would start and die with exit 78, silently (learned on leadmachine, Aug 2026).
case "$DIR/" in
  "$HOME/Desktop/"*|"$HOME/Documents/"*|"$HOME/Downloads/"*)
    echo "The project is in $DIR. macOS does not let background jobs read Desktop, Documents or Downloads."
    echo "Move the folder first, e.g.:  mv \"$DIR\" ~/leadengine  then run: bash ~/leadengine/scripts/ops/install-daily.sh"
    exit 1 ;;
esac
case "$DIR" in *'&'*|*'<'*|*'>'*) echo "The folder path has a character the plist cannot hold: $DIR"; exit 1 ;; esac

mkdir -p "$HOME/Library/LaunchAgents" "$DIR/output"
sed "s#__DIR__#$DIR#g" "$DIR/scripts/ops/com.harish.leadengine.daily.plist" > "$DEST"
/usr/bin/plutil -lint "$DEST" >/dev/null
launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
launchctl bootstrap "gui/$(id -u)" "$DEST"
echo "Installed: runs every day at 9:30 (or at wake-up if the Mac was asleep). Logs: $DIR/output/daily-<date>.log"
launchctl print "gui/$(id -u)/$LABEL" | /usr/bin/grep -E 'state|path' | head -3
