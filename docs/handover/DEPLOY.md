# Deploying leadengine (server or GitHub Actions)

What runs: `scripts/ops/run.sh`, twice a day (09:30 and 21:30 IST), from a systemd timer on a server
(sections 1-5 below) **or** from GitHub Actions (section "GitHub Actions" at the end). Use one, never
both: each keeps its own copy of the state, and two copies buy the same posts twice. Each run:

1. checks Apify usage; at the monthly limit the paid steps are skipped and only the sync runs
2. searches LinkedIn posts of the last 12 hours (`RUN_WINDOW_HOURS`)
3. searches LinkedIn Jobs of the same 12 hours (`RUN_JOBS=off` = posts only)
4. writes the leads to the database (`DATABASE_URL`, table `leads`), then new / changed rows to the Google Sheet
5. tries a failed step once more after 15 minutes (`RUN_RETRIES`, `RUN_RETRY_DELAY_MIN`), only that step plus the sync
6. pings healthchecks.io (`HEALTHCHECK_URL`): start, success, or fail with the end of the log

| Piece | File |
|---|---|
| The run | `scripts/ops/run.sh` |
| Timer and service | `deploy/leadengine.timer`, `deploy/leadengine.service` |
| First-time server setup | `deploy/setup-server.sh` |
| Database sync | `src/db/leads-db.ts` (`node src/cli.ts db-setup`, `node src/cli.ts sync`) |
| Incremental Sheet sync | `SentLog` in `src/sheet/gsheet.ts` (state in `output/sheet-sent.json`) |
| Local copy of the Sheet | `output/google-sheet-copy.xlsx` (`src/sheet/copy.ts`): every row, written before the Google call |

## What you need

| | Suggested | Cost (estimate) |
|---|---|---|
| Server | Ubuntu 24.04, 2 GB RAM, 20 GB disk (Hetzner CX22 or DigitalOcean basic) | ~$5-12 / month |
| Database | Supabase free project (or any Postgres) | $0 to start |
| Alerts | healthchecks.io free account, one check, schedule `30 9,21 * * *`, time zone Asia/Kolkata, grace 2 h; add your email or Telegram as integration | $0 |
| Apify | a paid plan: at two runs a day the free plan's $5 runs out in about 2 days | see costing |
| Code | the private GitHub repo | $0 |

## 1. Database (Supabase)

1. supabase.com -> New project (region near the server, e.g. Mumbai or Singapore). Save the database password in your password manager.
2. Project Settings -> Database -> Connection string -> URI. Use the **session pooler** (port 5432) or direct connection URL, and add `?sslmode=require` at the end.
3. That URL is `DATABASE_URL`. It is a secret: it goes only in `.env`.

The table is created by the first sync (or `node src/cli.ts db-setup`). The pipeline writes only its own columns and never deletes a row, so columns added later (for example a status column for a dashboard) are safe.

## 2. Server

```bash
# on the server, as your admin user (the repo is private: a read-only deploy key or token)
git clone <repo URL> ~/leadengine-src
sudo bash ~/leadengine-src/deploy/setup-server.sh
```

It installs Node 26, a `leadengine` user, copies the code to `/opt/leadengine`, installs the npm
packages and the timer. It does not write `.env`, never touches `output/`, and does not start a run.
Until `.env` is there, a timer run stops at once with "keys missing" (and alerts, once step 3's
`HEALTHCHECK_URL` is in).

## 3. Keys: `.env`

From your Mac (never paste keys into chat, tickets or screenshots):

```bash
scp .env <user>@<server>:/tmp/leadengine.env
ssh <user>@<server> 'sudo install -o leadengine -g leadengine -m 600 /tmp/leadengine.env /opt/leadengine/.env && rm /tmp/leadengine.env'
```

Then on the server add the two new lines with an editor (`sudo -u leadengine nano /opt/leadengine/.env`):
`DATABASE_URL=...` and `HEALTHCHECK_URL=...`. Check without printing values:

```bash
cd /opt/leadengine && sudo -u leadengine awk -F= '/^[A-Z_]+=/{print $1, (length($2)>0?"set":"EMPTY")}' .env
```

## 4. Bring the history along (important)

The run remembers which posts it already bought, which phrases are dry and which leads it already
has, in the workbook (`output/*.xlsx`) and in `output/jobs-leads.json`. Without them the server starts
from zero: posts are judged again and the Sheet's `Lead Key`s still stop duplicate rows, but the
first runs cost more.

```bash
# from the Mac, after the last local run (no local run may start after this)
rsync -av output/ <user>@<server>:/tmp/leadengine-output/
ssh <user>@<server> 'sudo rsync -a /tmp/leadengine-output/ /opt/leadengine/output/ && sudo chown -R leadengine:leadengine /opt/leadengine/output'
```

Copy the workbook of the current search (`looking-for-a-meta-ads-freelan_any_8745b519.xlsx`), `jobs-leads.json`,
`jobs-leads.v1.json` and `drafts.json`. Two machines must never run against the same data: after the
move, stop the Mac's launchd job (`launchctl unload ~/Library/LaunchAgents/com.harish.leadengine.daily.plist`) if it was installed.

## 5. First run, by hand

```bash
cd /opt/leadengine
sudo -u leadengine node src/cli.ts db-setup          # table "leads", says how many rows
sudo -u leadengine node scripts/ops/apify-usage.ts   # money left this month
sudo systemctl start leadengine.service              # one full run now (10-60 min)
journalctl -u leadengine -f                          # watch it
ls /opt/leadengine/output/logs/                      # one log per run
```

Check after it: new rows in the Supabase table editor (`leads`), new rows in the Google Sheet, the
healthchecks.io check green. The first database sync sends every lead of every workbook once; later
ones only new and changed leads.

## Everyday

| Want to | Command (on the server) |
|---|---|
| When is the next run | `systemctl list-timers leadengine.timer` |
| Run now | `sudo systemctl start leadengine.service` |
| See a run's log | `ls output/logs/` then `less output/logs/run-<date>.log`, or `journalctl -u leadengine` |
| Pause the runs | `sudo systemctl disable --now leadengine.timer` (start again: `enable --now`) |
| Only the sync again | `sudo -u leadengine node src/cli.ts sync` (`--no-db`, `--no-sheet`, `--full` = every Sheet row again) |
| Update the code | `cd ~/leadengine-src && git pull && sudo bash deploy/setup-server.sh` (keeps `.env` and `output/`) |
| Posts only, no jobs | `RUN_JOBS=off` in `.env` |
| A longer window for one run | `sudo -u leadengine env RUN_WINDOW_HOURS=24 bash scripts/ops/run.sh` |

## How it behaves when something goes wrong

| Situation | What happens |
|---|---|
| Apify monthly limit reached | posts and jobs skipped, sync runs, the run counts as OK; the next run that can pay searches back to the last successful one (catch-up, at most 48 h) |
| Posts, jobs or sync step fails | that step (and then the sync) is tried again after 15 min, reaching back to the same start of the window and within the same $2 budget. Only when the retry fails too is the run marked failed (alert); the next run catches up the missed hours by itself (`RUN_CATCH_UP`, at most `RUN_WINDOW_MAX_HOURS` = 48) |
| A run starts late (GitHub) or is dropped | the next run searches back to the start of the last successful run, in whole hours; up to 5 min late counts as on time |
| Keys missing | the run stops at once, no retry, marked failed |
| Run budget (`APIFY_RUN_BUDGET_USD`, $2) used up mid-run | the queries that did not fit are skipped for this window; they are not retried later. Raise the budget if this shows in the logs often |
| Database down | the sync is retried after 15 min; if still down the run is marked failed (alert); the next run sends what was missed |
| Google Sheet sync fails | every row is already in `output/google-sheet-copy.xlsx`. The sync is tried again after 15 min; if it still fails the run is marked failed (alert). The next sync sends the rows that did not get there, job rows included (`output/sheet-sent.json` only records accepted rows). The jobs step itself never fails because of the Sheet (a retry would buy the same jobs again) |
| A run is still going at the next timer | the new one skips (lock `output/.run.lock`; a lock older than 6 h is treated as stale) |
| Server was off at 09:30 | the timer runs the missed run when the server is back (`Persistent=true`); it takes the 12 hours before that moment |

## Not covered yet (known)

- The workbook grows with every post (about 30,000 a month at full speed). Excel files that large get slow to load; plan a yearly new workbook or moving posts out of Excel before that.
- `output/jobs-leads.json` keeps every job's raw data (47 MB after one month). Same: fine for months, not years.
- Backups: turn on the provider's server snapshots (Hetzner ~20% of the server price) for `output/`; Supabase backs up the database.

## GitHub Actions (instead of a server, 13 Dec 2026)

`.github/workflows/leads.yml` runs the same `scripts/ops/run.sh` on GitHub's runners at 04:07 and
16:07 UTC (09:37 / 21:37 IST; minute 7, not 0: GitHub drops scheduled runs at the top of the hour
under load, and the first 09:30 run on 14 Dec 2026 never started). No server to pay for or patch.

| Piece | How it works |
|---|---|
| Keys | Repository secrets (below), passed only to the steps that need them; there is no `.env` on the runner |
| Settings | `env:` block of the workflow (`HIRING_LEADS=off`, `ENRICH_PAID=off`, `DISCOVERY_GLOBAL_MAX_POSTS=50`, `APIFY_RUN_BUDGET_USD=2`); everything else is the `src/config.ts` default, which matched the Mac's `.env` on 13 Dec 2026 |
| State between runs | A runner starts empty. `output/` (workbook, `jobs-leads.json`, `sheet-sent.json`, catch-up marks) is packed after every run that was not cancelled, encrypted with `STATE_KEY` (`scripts/ops/gh-state.sh`), and kept in the Actions cache; the next run takes the newest copy |
| Logs and Excel | The console shows only the step lines (`RUN_CONSOLE=steps`): the repo is public and anyone can read its run pages. The full log, the workbooks and `google-sheet-copy.xlsx` (every row the Google Sheet should have) are in the run's `run-output-...` artifact (kept 14 days), encrypted |
| Late or dropped runs | GitHub starts scheduled runs 5-30 min late and may drop one at busy hours. Catch-up (`RUN_CATCH_UP`) makes the next run search the missed time, up to 48 h |
| One at a time | `concurrency: leadengine`: a run that is still going makes the next one wait |
| Alerts | GitHub emails the account on a failed run; `HEALTHCHECK_URL` (optional) also covers runs that never started |

### Setup (once)

1. **Stop the other runners.** If the server timer is installed: `sudo systemctl disable --now leadengine.timer`.
   Mac launchd job, if installed: `launchctl unload ~/Library/LaunchAgents/com.harish.leadengine.daily.plist`.
2. **Make a state key** on the Mac and keep a copy in your password manager:
   `openssl rand -base64 32 | pbcopy` (copies it without showing it).
3. **Add the secrets**: GitHub repo -> Settings -> Secrets and variables -> Actions -> New repository secret.
   Paste the values from your `.env` (never into chat or screenshots).

   | Secret | Needed |
   |---|---|
   | `APIFY_TOKEN` | yes |
   | `ANTHROPIC_API_KEY` | yes |
   | `STATE_KEY` | yes (step 2) |
   | `DATABASE_URL` | for the database. Supabase: use the **session pooler** URL (port 5432, `...pooler.supabase.com`), not the direct one: GitHub's runners have no IPv6, and Supabase's direct host is IPv6-only. End it with `?sslmode=require` |
   | `SHEET_WEBAPP_URL`, `SHEET_SECRET` | for the Google Sheet |
   | `HEALTHCHECK_URL` | optional |

4. **Push** `.github/workflows/leads.yml` to `main` (a token that pushes workflow files needs the `workflow` scope).
5. **First run by hand**: Actions tab -> leads -> Run workflow (branch `main`). The first run says
   "no saved state" and starts with an empty `output/`: it makes a new search plan (one Sonnet call,
   cents) and its own workbook. The Sheet and the database already know the older leads (by `Lead Key` /
   `lead_key`), so nothing is duplicated there.

### Everyday

| Want to | Do |
|---|---|
| See runs | Actions tab -> leads |
| Run now | Actions -> leads -> Run workflow (on `main`; the state is saved for `main` only) |
| Longer window once | Run workflow -> window_hours `24` |
| Posts only once | Run workflow -> jobs `off` |
| Pause | Actions -> leads -> `...` -> Disable workflow |
| Read a run's full log or open its Excel | Download the run's `run-output-...` artifact, unzip, then `bash scripts/ops/gh-state.sh unpack run-output.enc ~/Downloads/leadengine-run` (asks for `STATE_KEY`); files land in `~/Downloads/leadengine-run/output/` |
| Full console output | Once the repo is private: Settings -> Secrets and variables -> Actions -> Variables -> `RUN_CONSOLE` = `full` |

### Reading a run (14 Dec 2026)

Open the run (Actions -> leads -> the run). Two places, both without names (public repo):

| Where | What it shows |
|---|---|
| **Summary** tab of the run (top of the page) | Tables: result and steps, the window, every new lead (kind: buyer / agency / job board / hiring / job, tier, country, what they want, post age, email / phone found), why posts and jobs were dropped in plain words, posts and leads per phrase (folded), jobs per market, money (Apify and Claude, posts and jobs, the run budget, Apify's month), the Sheet's new row numbers per tab, the database and the Excel copy |
| The **Run** step's log | The same as text at the end ("RUN SUMMARY"), the phrase table folded; before it the step lines with each step's time, the verdict counts and what the Sheet received |
| Annotations (top of the run page) | Red: a failed step, Sheet or database not updated. Yellow: Apify limit reached or money low, a search cut short by the budget. Blue: catch-up, no new leads |

Names, profiles and companies are only in the Google Sheet, the database and the encrypted `run-output` artifact.
Each step writes its part to `output/logs/run-report-<stamp>.json` (`src/shared/run-report.ts`); the summary is
`scripts/ops/run-summary.ts` (`src/shared/run-summary.ts`), run by `run.sh` after the steps. It runs on a server too
(the text part).

### Limits to know

- **Public repo:** Actions minutes are free. The run pages and artifacts can be seen by anyone, which is
  why the console is cut down and the state and logs are encrypted. GitHub turns scheduled workflows off
  in a public repo after **60 days without a commit**; it emails first, and one click (or any commit) turns it back on.
- **Private repo** (recommended: the code and search phrases are the agency's): run pages are private, but
  minutes count. Free plan 2,000 min/month; two runs a day at an estimated 15-40 min each is ~900-2,400 min,
  so it may go over. Extra Linux minutes are $0.008 each (estimate: $0-4/month). Not measured yet: read the
  run times in the Actions tab after the first week.
- The Actions cache is removed after 7 days without a run, and when the repo's caches pass 10 GB (oldest
  first). Pausing for more than a week therefore starts the next run from an empty `output/`: no data is
  lost from the Sheet or the database, but the next run makes a new plan and judges again.
- Lose `STATE_KEY` and the same happens: set a new one, and the next run starts empty.
- `jobs-leads.json` (tens of MB) is only in the cache, which cannot be downloaded; the workbooks come with
  every run's artifact.
