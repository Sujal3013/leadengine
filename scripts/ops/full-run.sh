#!/bin/bash
# One complete run into a NEW workbook, with one Apify budget for all of it, and a results file:
#   bash scripts/ops/full-run.sh [budget_usd] [posts_window] [jobs_window]
#   defaults: 2  48h  r172800   (the owner's rules, 12 Dec 2026: posts 24-48 hours old at most, $2 a run)
# Writes output/run-<date>/ (the workbook), output/leads-<date>.xlsx (the results) and a log.
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"  # this file is scripts/ops/full-run.sh
cd "$DIR" || exit 1
export PATH="$HOME/.local/node/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
STAMP="$(date +%F-%H%M)"  # date and time: two runs on one day keep both result files
OUT="output/run-$STAMP"
mkdir -p "$OUT"
export APIFY_RUN_BUDGET_USD="${1:-2}"
export APIFY_RUN_BUDGET_FILE="$OUT/run-budget.json"
POSTS_WINDOW="${2:-48h}"
JOBS_WINDOW="${3:-r172800}"
SINCE="$(date -u +%Y-%m-%dT%H:%M:%S)"
LOG="$OUT/run.log"
{
  echo "== $(date) start: budget \$$APIFY_RUN_BUDGET_USD, posts $POSTS_WINDOW, jobs $JOBS_WINDOW"
  node scripts/ops/apify-usage.ts || { echo "== Apify limit reached or unreadable: stop"; exit 2; }
  echo "== $(date) posts"
  OUTPUT_DIR="$OUT" DISCOVERY_POSTED_LIMIT="$POSTS_WINDOW" DISCOVERY_GLOBAL_MAX_POSTS=50 ENRICH_PAID=off \
    node src/cli.ts run inputs/meta-ads-buyers.json --once
  echo "== $(date) jobs (budget so far: $(cat "$APIFY_RUN_BUDGET_FILE" 2>/dev/null))"
  APIFY_USD_PER_JOB="${APIFY_USD_PER_JOB:-0.001}" node src/jobs/run.ts "$JOBS_WINDOW"
  echo "== $(date) results file"
  WB="$(ls "$OUT"/*.xlsx | head -1)"
  node scripts/analysis/export-run.ts --workbook="$WB" --since="$SINCE" --out="output/leads-$STAMP.xlsx" --budget="$APIFY_RUN_BUDGET_FILE"
  echo "== $(date) Apify spent this run: $(cat "$APIFY_RUN_BUDGET_FILE" 2>/dev/null)"
  node scripts/ops/apify-usage.ts
  echo "== $(date) done"
} 2>&1 | tee -a "$LOG"
