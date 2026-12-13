#!/bin/bash
# Daily lead run on the Mac: LinkedIn posts (last 48h) + LinkedIn Jobs (last 48h), worldwide except
# the input's exclude_locations (Pakistan, Bangladesh, Sri Lanka since 12 Dec 2026). Leads and everything
# filtered out go to the Google Sheet. On the server, scripts/ops/run.sh replaces this (13 Dec 2026):
# never run both against the same data. Run by launchd (install with: bash scripts/ops/install-daily.sh), or by hand:
#   bash scripts/ops/daily.sh
#
# Works from wherever the project folder is: the old version had /Users/hari/leadengine and
# ~/.local/node built in, and the folder and Node moved with the new Mac (26 Nov 2026).
# A failed step shows a Mac notification and is written in the log; launchd itself is silent.
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"  # this file is scripts/ops/daily.sh
cd "$DIR" || exit 1
# launchd starts with a bare PATH: Node may be a tarball install or Homebrew's.
export PATH="$HOME/.local/node/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
mkdir -p output
LOG="output/daily-$(date +%F).log"
FAILED=()

notify() {
  /usr/bin/osascript -e "display notification \"$1\" with title \"leadengine daily run\"" >/dev/null 2>&1 || true
}

step() {  # step <name> <command...>: run it, remember a failure, go on with the next step
  local name="$1"; shift
  echo "== $(date) $name"
  "$@"
  local code=$?
  if [ $code -ne 0 ]; then
    echo "== $(date) $name FAILED (exit $code)"
    FAILED+=("$name")
  fi
  return $code
}

{
  echo "== $(date) start in $DIR, node $(node -v 2>/dev/null || echo MISSING)"
  if ! command -v node >/dev/null; then
    echo "== node not found on PATH ($PATH)"
    FAILED+=("node missing")
  else
    step apify-usage node scripts/ops/apify-usage.ts
    usage=$?
    if [ $usage -eq 2 ]; then
      echo "== $(date) Apify monthly limit reached: posts and jobs skipped (raise it in console.apify.com -> Billing -> Usage limits)"
    else
      # usage 1 = the limit could not be read: try anyway, a real failure shows below.
      # Contacts from free sources only (post/About text, the company website, found from the
      # company name when missing). Paid lookups need Harish's yes: drop ENRICH_PAID=off then.
      # One Apify budget for the whole run (owner, 3 Dec 2026: at most $2), shared by the posts
      # step and the jobs step through a file; what does not fit waits for the next run.
      export APIFY_RUN_BUDGET_USD="${APIFY_RUN_BUDGET_USD:-2}"
      export APIFY_RUN_BUDGET_FILE="output/run-budget-$(date +%F-%H%M%S).json"
      step posts env DISCOVERY_POSTED_LIMIT=48h DISCOVERY_GLOBAL_MAX_POSTS=50 ENRICH_PAID=off node src/cli.ts run inputs/meta-ads-buyers.json --once
      step jobs node src/jobs/run.ts r172800
      echo "== $(date) Apify spent this run: $(cat "$APIFY_RUN_BUDGET_FILE" 2>/dev/null)"
    fi
  fi
  if [ ${#FAILED[@]} -eq 0 ]; then
    echo "== $(date) done"
  else
    echo "== $(date) done with failures: ${FAILED[*]}"
  fi
} >> "$LOG" 2>&1

if [ ${#FAILED[@]} -gt 0 ]; then
  notify "Failed: ${FAILED[*]}. See $LOG"
  exit 1
fi
