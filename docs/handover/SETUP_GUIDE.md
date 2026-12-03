# Setup guide — new machine

Related: [MIGRATION_CHECKLIST.md](MIGRATION_CHECKLIST.md) · [CURRENT_STATUS.md](CURRENT_STATUS.md) ·
root `CLAUDE.md` · `README.md` → "API keys", "Discovery settings"

Tested setup: macOS (Apple Silicon), Node v24.21.0 from the official tarball, no
Homebrew, no Xcode Command Line Tools, no python3. Other setups are **unverified**.

## 1. Required software

| Software | Version | Notes |
|---|---|---|
| macOS | any recent | launchd is used for the daily run |
| Node.js + npm | **≥ 24** (`package.json` `engines`); used: v24.21.0 | Must run `.ts` files natively (type stripping) |
| curl, jq | system (`/usr/bin/curl`, `/usr/bin/jq`) | for quick checks only |
| Excel / Numbers | optional | to open workbooks. Close Excel before a run (the run refuses otherwise) |
| A Google account with the "Bulk Contacts" sheet | — | Apps Script web app already deployed there |

### Install Node the way the old Mac did (no Homebrew)
```bash
mkdir -p ~/.local && cd ~/.local
curl -fLO https://nodejs.org/dist/v24.21.0/node-v24.21.0-darwin-arm64.tar.gz
curl -fLO https://nodejs.org/dist/v24.21.0/SHASUMS256.txt
grep node-v24.21.0-darwin-arm64.tar.gz SHASUMS256.txt | shasum -a 256 -c -
tar -xzf node-v24.21.0-darwin-arm64.tar.gz
ln -sfn ~/.local/node-v24.21.0-darwin-arm64 ~/.local/node
echo 'export PATH="$HOME/.local/node/bin:$PATH"' >> ~/.zshrc
export PATH="$HOME/.local/node/bin:$PATH"; node -v   # v24.21.0
```
(Intel Mac: use `darwin-x64`. Homebrew `brew install node@24` should also work — unverified.)

## 2. Project location
Put the project at **`~/leadengine`** (paths in `scripts/ops/daily.sh` use `$HOME/leadengine`;
the plist hard-codes `/Users/hari/leadengine`). Do **not** put it in `~/Desktop`,
`~/Documents` or `~/Downloads`: macOS TCC blocks launchd jobs there (exit code 78, empty log).

## 3. Dependencies
```bash
cd ~/leadengine
npm ci            # installs exactly package-lock.json: @anthropic-ai/sdk 1.3.0, exceljs 4.4.0,
                  # libphonenumber-js 1.13.15, zod 4.6.7, typescript 7.0.2, @types/node 26.6.6
```

## 4. Environment configuration (`.env`)
Copy the old `.env` privately (see MIGRATION_CHECKLIST), or start from the template:
```bash
cp .env.example .env && chmod 600 .env
```
Never paste key values into chat, screenshots or documents.

### Keys
| Key | Needed for | Where to get it |
|---|---|---|
| `APIFY_TOKEN` | all LinkedIn search (posts, jobs, latest post) | console.apify.com → Settings → API & Integrations. Paid plan needed (free plan caps runs at 10 items); raise the monthly usage limit |
| `ANTHROPIC_API_KEY` | planner + judges | platform.claude.com → Settings → API Keys (needs credits) |
| `BETTERCONTACT_API_KEY` | enrichment (primary) | app.bettercontact.rocks → Settings → API (Pro plan; phone add-on) |
| `FULLENRICH_API_KEY` | enrichment (fallback) | app.fullenrich.com → Settings → API |
| `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN` | phone line type | console.twilio.com → Account → API keys & tokens |
| `SHEET_WEBAPP_URL` | Google Sheet sync | the Apps Script deployment URL ending in `/exec` |
| `SHEET_SECRET` | Google Sheet sync | must be the **same value** that the sheet pinned on first use (copy from the old `.env`). A new value is rejected ("bad secret") unless the pinned one is reset — see §6 |
| `WHATSAPP_PHONE`, `CALLMEBOT_APIKEY` | planned alerts | not used by code yet |

A missing key switches its part off (no search without Apify/Anthropic; no paid
enrichment without BetterContact/FullEnrich; libphonenumber instead of Twilio).

### Settings in use on the old machine (non-secret)
```
OUTPUT_DIR=output
PHONE_POLICY=high_score   HIGH_SCORE=70
LEAD_SPEND_CAP_USD=0.60   DAILY_SPEND_CAP_USD=35   CREDIT_USD=0.049   LEAD_TIME_BUDGET_MIN=180
DISCOVERY_QUERY_LIMIT=12  DISCOVERY_MAX_POSTS_PER_QUERY=10
DISCOVERY_GLOBAL_QUERY_LIMIT=6  DISCOVERY_GLOBAL_MAX_POSTS=20  DISCOVERY_POSTED_LIMIT=week
INDEX_SOURCE=on  INDEX_QUERY_LIMIT=20
MIN_BUYER_SCORE=50 (unused)  MIN_RELEVANCE=40
HIRING_LEADS=off  PAIN_LEADS=on
LOCATION_MIN_CONFIDENCE=0.5  LOCATION_UNKNOWN=reject  LOCATION_MATCH=author_or_post
LAST_POST_LOOKUP=on
# not set → defaults: MIN_INTENT_POINTS=5  AGENCY_LEADS=on  PREFILTER=on
#                     GATE_MODEL=claude-haiku-5-5  PLANNER_MODEL=claude-sonnet-5-5
#                     GATE_CONCURRENCY=5  FETCH_CONCURRENCY=4  APIFY_USD_PER_POST=0.004
```
`scripts/ops/daily.sh` overrides `DISCOVERY_POSTED_LIMIT=24h DISCOVERY_GLOBAL_MAX_POSTS=50`.
Full list and meanings: `src/config.ts` and README "Discovery settings".

Check which keys are present without printing values:
```bash
awk -F= '/^[A-Z_]+=/{print $1, (length($2)>0?"set":"EMPTY")}' .env
```

## 5. "Database" setup
There is **no database**. Storage is Excel files in `output/` (created on first run; one
workbook per search, named `<first-keyword>_<first-location|any>_<8-char-signature>.xlsx`).
To keep history, copy the old `output/` folder. Nothing else to create.

## 6. Google Sheet (only if the sheet or script must be re-created)
The existing deployment keeps working after a move: nothing on the Google side depends on the Mac.
To set it up from scratch:
1. `node src/cli.ts sheet-setup` (adds `SHEET_SECRET` to `.env` if missing; writes `output/sheet-webapp.gs`).
   Simpler (what works now): paste **`src/sheet/sheet-webapp.gs` unchanged** (its `SECRET` stays
   `'__SECRET__'`); the first sync pins your `.env` secret.
2. Google Sheet → Extensions → Apps Script → replace all code → Save.
3. Deploy → New deployment → **Web app**, Execute as **Me**, Who has access **Anyone** → copy the URL ending `/exec` into `SHEET_WEBAPP_URL`. (A `/macros/library/…` URL is wrong.)
4. To change the secret later: Apps Script → Project Settings → Script Properties → delete `SECRET`; the next sync pins the new one.
5. To update code without changing the URL: Deploy → Manage deployments → Edit → Version: New version.
6. Test: `node src/cli.ts sync`.

## 7. Run and test

```bash
export PATH="$HOME/.local/node/bin:$PATH"; cd ~/leadengine

# verify
npm test                         # expect: tests 57, pass 57
npx tsc                          # expect: no output, exit 0
node src/cli.ts list             # workbooks in output/ and their searches
node scripts/ops/apify-usage.ts      # spend vs monthly cap (costs nothing)
node src/cli.ts sync             # push all workbooks to the Google Sheet (no Apify cost)

# run (costs money — check apify-usage first)
node src/cli.ts run inputs/meta-ads-buyers.json --once --no-enrich      # posts, uses DISCOVERY_POSTED_LIMIT
DISCOVERY_POSTED_LIMIT=24h DISCOVERY_GLOBAL_MAX_POSTS=50 \
  node src/cli.ts run inputs/meta-ads-buyers.json --once --no-enrich    # what daily.sh does
node src/jobs/run.ts r86400                 # jobs, last 24h (r604800 = week); --geos=USA,UK
node src/jobs/run.ts --no-fetch --backfill  # re-send stored filtered-out jobs to the sheet (no Apify)
node src/cli.ts run inputs/meta-ads-buyers.json --rejudge-only --no-enrich  # re-judge stored posts (AI cost only)

# inspect
node scripts/analysis/scorecard.ts output/looking-for-a-meta-ads-freelan_any_91a557c2.xlsx
node scripts/analysis/eval-prefilter.ts output/*.xlsx
node src/cli.ts status inputs/meta-ads-buyers.json
node src/cli.ts show inputs/meta-ads-buyers.json <lead_id>

# daily job
bash scripts/ops/daily.sh            # writes output/daily-YYYY-MM-DD.log
bash scripts/ops/install-daily.sh   # fills the plist template with this folder, installs it (Harish runs it)
launchctl print gui/$(id -u)/com.harish.leadengine.daily | head    # check it is loaded
# remove: launchctl bootout gui/$(id -u)/com.harish.leadengine.daily
```
The installer writes the real project path into the plist, so nothing needs editing by hand
(changed 26 Nov 2026; before that the plist hard-coded `/Users/hari/leadengine`).

## 8. Troubleshooting (seen before)
| Symptom | Cause / fix |
|---|---|
| `another run is using … (lock …)` | A run is going, or a crash left `<workbook>.lock` (auto-cleared after 6 h; delete it if no run is going) |
| `… is open in Excel. Close it first.` | Close the workbook (Excel keeps a `~$` file) |
| `Google Sheet refused the secret` | `.env` `SHEET_SECRET` ≠ the pinned one; copy the old value or reset Script Properties |
| Sheet returns an HTML page / 401 | Deployment access is not "Anyone", or the URL is not the `/exec` one |
| `apify: … monthly usage / limit exceeded` or jobs `run … did not start` | Apify monthly cap reached — raise it |
| `full-permission-actor-not-approved` | That actor (harvestapi job search) needs approval in Apify; the code uses curious_coder instead |
| `Claude API has no credits` | Add credits at platform.claude.com |
| launchd job never writes a log, exit 78 | Project lives under Desktop/Documents/Downloads (TCC) — move it |
