#!/bin/bash
# One production run, twice a day: on a server (systemd timer, deploy/leadengine.timer) or on
# GitHub Actions (.github/workflows/leads.yml). Each run:
#   1. Apify usage check: at the monthly limit, the paid steps are skipped (the sync still runs)
#   2. LinkedIn posts of the last 12 hours (RUN_WINDOW_HOURS), or since the last successful run (catch-up, below)
#   3. LinkedIn Jobs of the same window
#   4. Leads to the database (DATABASE_URL), then new / changed rows to the Google Sheet
#   5. A failed step is tried once more after 15 min (RUN_RETRIES, RUN_RETRY_DELAY_MIN), only that
#      step (plus the sync after it); the run fails only when the retry fails too
#   6. healthchecks.io ping (HEALTHCHECK_URL): start, success, or fail with the log's end
# By hand: bash scripts/ops/run.sh        Works on Linux and macOS.
#
# The owner's frame (13 Dec 2026): two runs a day, 12 hours apart (09:30 and 21:30 IST), each
# taking the last 12 hours, so every hour of the day is searched once. A fixed 48 h window would
# buy most posts three or four times (12 Dec 2026: 131 of 402 posts were bought by the run before).
# Catch-up (RUN_CATCH_UP=on): each step remembers when its last successful run started
# (output/.window-posts, output/.window-jobs). A run that starts late, or follows a failed or skipped
# run, reaches back to that moment instead of only 12 hours, up to RUN_WINDOW_MAX_HOURS (48 = the
# oldest a lead may be). GitHub Actions starts scheduled runs 5-30 min late and drops some at busy
# hours: without this, those minutes or whole runs would never be searched. The run's Apify budget
# still caps a long catch-up.
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"  # this file is scripts/ops/run.sh
cd "$DIR" || exit 1
# launchd / systemd start with a bare PATH, so Node's usual places are listed. GitHub Actions keeps
# its own PATH: setup-node puts Node 26 there, and the image's /usr/local/bin has an older Node that
# cannot run .ts files.
[ -n "${GITHUB_ACTIONS:-}" ] || export PATH="$HOME/.local/node/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"

# Non-secret settings from .env, read one by one (sourcing .env would run it as shell code).
# The values are never printed.
env_get() { [ -f .env ] && awk -v k="$1" 'index($0, k "=") == 1 { v = substr($0, length(k) + 2) } END { gsub(/^["'\'']|["'\'']$/, "", v); print v }' .env; }
setting() { local v="${!1:-$(env_get "$1")}"; echo "${v:-$2}"; }

INPUT="$(setting RUN_INPUT inputs/meta-ads-buyers.json)"
HOURS="$(setting RUN_WINDOW_HOURS 12)"           # posts and jobs of the last N hours (owner, 13 Dec 2026: 12)
[[ "$HOURS" =~ ^[0-9]+$ ]] && (( HOURS >= 1 && HOURS <= 168 )) || { echo "RUN_WINDOW_HOURS must be 1-168, got \"$HOURS\""; exit 1; }
MAX_HOURS="$(setting RUN_WINDOW_MAX_HOURS 48)"    # catch-up never reaches further back than this
[[ "$MAX_HOURS" =~ ^[0-9]+$ ]] && (( MAX_HOURS >= HOURS && MAX_HOURS <= 168 )) || { echo "RUN_WINDOW_MAX_HOURS must be $HOURS-168, got \"$MAX_HOURS\""; exit 1; }
CATCH_UP="$(setting RUN_CATCH_UP on)"             # off = always exactly the last RUN_WINDOW_HOURS
SKIP_SEEN="$(setting RUN_SKIP_SEEN on)"           # off = the full RUN_WINDOW_HOURS even when part of it was searched already
CONSOLE="$(setting RUN_CONSOLE full)"             # steps = only the "== " step lines on screen (the log file keeps everything)
STEP_LINES='/^== |^discovery: |^ *(narrowed searches: |every narrowed search |memory: |learned: |without India words: |the search without India words |country mix: )|^jobs: |^judged [0-9]+: |^google sheet( <-|: job rows)|^sheet copy <- |^database <- |^apify: |^(database sync|sheet copy) failed|^Google Sheet (sync failed|refused)/{ print; fflush() }'
JOBS="$(setting RUN_JOBS on)"                     # off = posts only
HC="$(setting HEALTHCHECK_URL '')"
export APIFY_RUN_BUDGET_USD="$(setting APIFY_RUN_BUDGET_USD 2)"

mkdir -p output/logs
STAMP="$(date +%F-%H%M%S)"  # one log per run, even for two runs in one minute
LOG="output/logs/run-$STAMP.log"
export APIFY_RUN_BUDGET_FILE="output/logs/run-budget-$STAMP.json"
# What each step did (counts, reasons, money; no names), read by the summary at the end.
export RUN_REPORT_FILE="output/logs/run-report-$STAMP.json"
STEPS_FILE="output/logs/run-steps-$STAMP.txt"   # "<step> <exit code> <seconds>", one line per try

ping_hc() {  # ping_hc [start|fail|""] [file to send]
  [ -n "$HC" ] || return 0
  if [ -n "${2:-}" ]; then curl -fsS -m 15 --retry 3 -o /dev/null --data-binary "@$2" "$HC${1:+/$1}" || true
  else curl -fsS -m 15 --retry 3 -o /dev/null "$HC${1:+/$1}" || true; fi
}

# One run at a time: a run that is still going (they take up to an hour) makes the next one wait out.
LOCK=output/.run.lock
if ! mkdir "$LOCK" 2>/dev/null; then
  if [ -n "$(find "$LOCK" -maxdepth 0 -mmin +360 2>/dev/null)" ]; then
    rm -rf "$LOCK" && mkdir "$LOCK" || exit 1   # left by a run that crashed more than 6 h ago
  else
    echo "another run is going (lock $LOCK): skipped" | tee -a "$LOG"
    exit 0
  fi
fi
trap 'rm -rf "$LOCK"' EXIT
# For the hourly "Due?" check on GitHub (scripts/ops/due.ts): this slot has its run, whatever happens next.
echo "$(date +%s)" > output/.last-run

RETRIES="$(setting RUN_RETRIES 1)"               # a failed step is tried again this many times
RETRY_MIN="$(setting RUN_RETRY_DELAY_MIN 15)"      # minutes to wait before that
[[ "$RETRIES" =~ ^[0-9]+$ && "$RETRY_MIN" =~ ^[0-9]+$ ]] || { echo "RUN_RETRIES and RUN_RETRY_DELAY_MIN must be whole numbers"; exit 1; }

say() { echo "== $(date '+%F %T %Z') $*"; }
step() {  # step <name> <command...>: run it, say how it ended and how long it took, return its exit code
  local name="$1"; shift
  local t0; t0="$(date +%s)"
  say "$name"
  "$@"
  local code=$?
  local secs=$(( $(date +%s) - t0 ))
  echo "$name $code $secs" >> "$STEPS_FILE"
  if [ $code -ne 0 ]; then say "$name FAILED (exit $code) after $(( secs / 60 )) min $(( secs % 60 )) s"
  else say "$name ok ($(( secs / 60 )) min $(( secs % 60 )) s)"; fi   # never "done": the outcome is read from the last "done" line
  return $code
}

# The window is fixed when the run starts: a retry 15 minutes later still reaches back to the same
# moment, so the hours of a retried run match the first try's.
RUN_START="$(date +%s)"
window_from() {  # window_from <posts|jobs>: the moment this run's window starts
  local from=$(( RUN_START - HOURS * 3600 )) last=""
  [ "$CATCH_UP" != off ] && [ -f "output/.window-$1" ] && last="$(cat "output/.window-$1")"
  if [[ "$last" =~ ^[0-9]+$ ]] && (( last < from )); then
    local floor=$(( RUN_START - MAX_HOURS * 3600 ))
    from=$(( last > floor ? last : floor ))
  # Run again early (by hand, or after a late scheduled run): the hours of the last run are paid for
  # already. Until 17 Dec 2026 they were bought again: the 16 Dec 13:11 run came 4 h after the one
  # before and searched 12. One hour of overlap stays, for posts LinkedIn shows late.
  elif [ "$SKIP_SEEN" != off ] && [[ "$last" =~ ^[0-9]+$ ]] && (( last - 3600 > from && last <= RUN_START )); then
    from=$(( last - 3600 ))
  fi
  echo "$from"
}
POSTS_FROM="$(window_from posts)"
JOBS_FROM="$(window_from jobs)"
mark_done() { echo "$RUN_START" > "output/.window-$1"; }  # the next run's catch-up starts here
do_posts() {
  # The search takes whole hours, rounded up, but up to 5 min over RUN_WINDOW_HOURS counts as
  # RUN_WINDOW_HOURS, so an on-time first try asks for exactly that (a retry 15 min later: one hour more).
  local secs=$(( $(date +%s) - POSTS_FROM ))
  local hours=$(( secs <= HOURS * 3600 + 300 && POSTS_FROM <= RUN_START - HOURS * 3600 ? HOURS : (secs + 3599) / 3600 ))
  # Contacts from free sources only (post / About text, company website). Paid lookups need the owner's yes.
  step posts env DISCOVERY_POSTED_LIMIT="${hours}h" DISCOVERY_GLOBAL_MAX_POSTS="$(setting DISCOVERY_GLOBAL_MAX_POSTS 50)" ENRICH_PAID="$(setting ENRICH_PAID off)" \
    node src/cli.ts run "$INPUT" --once --no-sync && mark_done posts
}
do_jobs() {
  # LinkedIn's job search takes the window in seconds (f_TPR=r43200 = 12 h).
  # --leads-later: the job leads go to the Sheet's Leads tab with the post leads in the sync step
  # (18 Dec 2026), so that step's new-row highlight shows both.
  step jobs node src/jobs/run.ts "r$(( $(date +%s) - JOBS_FROM ))" --input="$INPUT" --leads-later && mark_done jobs
}
do_sync() { step sync node src/cli.ts sync; }

ping_hc start
{
  say "start in $DIR, node $(node -v 2>/dev/null || echo MISSING), input $INPUT, window ${HOURS}h, Apify budget \$$APIFY_RUN_BUDGET_USD, retries $RETRIES after ${RETRY_MIN} min"
  (( POSTS_FROM < RUN_START - HOURS * 3600 - 300 )) && say "posts: catching up, window $(( (RUN_START - POSTS_FROM + 3599) / 3600 ))h (the last successful posts run started $(( (RUN_START - POSTS_FROM) / 60 )) min ago)"
  (( JOBS_FROM < RUN_START - HOURS * 3600 - 300 )) && [ "$JOBS" != "off" ] && say "jobs: catching up, window $(( (RUN_START - JOBS_FROM + 3599) / 3600 ))h"
  (( POSTS_FROM > RUN_START - HOURS * 3600 )) && say "posts: only the last $(( (RUN_START - POSTS_FROM + 3599) / 3600 ))h, the hours before were searched already"
  FAILED=()
  if ! command -v node >/dev/null; then
    FAILED=("node-missing")
  elif [ -z "$(setting APIFY_TOKEN '')" ] || [ -z "$(setting ANTHROPIC_API_KEY '')" ]; then
    say "APIFY_TOKEN / ANTHROPIC_API_KEY missing in .env: nothing was run"
    FAILED=("keys-missing")
  else
    # The limit check is not a step that can fail the run: 2 = limit reached (paid steps skipped,
    # the run is still OK), 1 = could not be read (try anyway; a real failure shows below).
    node scripts/ops/apify-usage.ts
    usage=$?
    PAID=yes
    if [ $usage -eq 2 ]; then PAID=no; echo "apify-limit 0 0" >> "$STEPS_FILE"; say "Apify monthly limit reached: posts and jobs skipped, the sync still runs"; fi

    TODO=()
    [ "$PAID" = yes ] && TODO+=(posts)
    [ "$PAID" = yes ] && [ "$JOBS" != "off" ] && TODO+=(jobs)
    [ "$JOBS" = "off" ] && say "jobs: off (RUN_JOBS=off)"
    TODO+=(sync)

    # First try, then each retry runs only the steps that failed. A retried posts or jobs step is
    # followed by the sync, so its leads still reach the database and the Sheet.
    # Money: the retry shares this run's Apify budget file, so first try + retry together stay
    # within APIFY_RUN_BUDGET_USD. A retried search is billed again by Apify for the posts it
    # returns, but posts already saved are not judged again (no second AI cost).
    attempt=0
    while :; do
      FAILED=()
      for s in "${TODO[@]}"; do "do_$s" || FAILED+=("$s"); done
      say "Apify spent this run so far: $(cat "$APIFY_RUN_BUDGET_FILE" 2>/dev/null || echo '{}')"
      [ ${#FAILED[@]} -eq 0 ] && break
      (( attempt >= RETRIES )) && break
      attempt=$(( attempt + 1 ))
      say "failed: ${FAILED[*]}. Retry $attempt of $RETRIES in ${RETRY_MIN} min"
      sleep $(( RETRY_MIN * 60 ))
      TODO=("${FAILED[@]}")
      [[ " ${TODO[*]} " == *" sync "* ]] || TODO+=(sync)
    done
    (( attempt > 0 )) && [ ${#FAILED[@]} -eq 0 ] && say "all steps OK after $attempt retry"
  fi
  if [ ${#FAILED[@]} -eq 0 ]; then say "done"; else say "done with failures: ${FAILED[*]}"; fi
} 2>&1 | tee -a "$LOG" | if [ "$CONSOLE" = steps ]; then awk "$STEP_LINES"; else cat; fi
# RUN_CONSOLE=steps: on a public repo's Actions page anyone can read the console, and the full log
# names the people behind the posts. Their names stay in the log file only. The console keeps the
# lines that carry counts and money, never names (14 Dec 2026: the first GitHub run showed only
# "== posts", and why it made 1 lead could not be read without decrypting the log): the step lines,
# each phrase's post count (the data for dropping dry phrases), the verdict counts per step, what
# the Sheet / database / copy received, and Apify's spend. Job lines naming a company ("  + US |")
# and anything else stay out.
# tee runs the block in a subshell: the outcome is read back from the log's last "done" line.
FAILED_STEPS="$(grep '^== .* done' "$LOG" | tail -n 1 | sed -n 's/.*done with failures: //p')"
# The run summary (scripts/ops/run-summary.ts): leads by kind, the funnel with plain drop reasons,
# phrases, money, the Sheet rows, step times, and on GitHub the run page's summary and annotations.
# Built from counts only, so it is printed whole on the public console. It never fails the run.
if command -v node >/dev/null; then
  env RUN_STEPS_FILE="$STEPS_FILE" RUN_START="$RUN_START" RUN_POSTS_FROM="$POSTS_FROM" RUN_JOBS_FROM="$JOBS_FROM" \
    RUN_WINDOW_HOURS="$HOURS" RUN_JOBS="$JOBS" RUN_FAILED="$FAILED_STEPS" \
    node scripts/ops/run-summary.ts "$RUN_REPORT_FILE" 2>&1 | tee -a "$LOG"
fi
if grep '^== .* done' "$LOG" | tail -n 1 | grep -q 'done with failures:'; then
  tail -c 10000 "$LOG" > "$LOG.tail"; ping_hc fail "$LOG.tail"; rm -f "$LOG.tail"
  command -v osascript >/dev/null && osascript -e "display notification \"Run failed. See $LOG\" with title \"leadengine\"" >/dev/null 2>&1
  exit 1
fi
ping_hc ""
