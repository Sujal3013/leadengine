# leadengine — instructions for Claude

LinkedIn lead finder for Harish's Meta ads agency. It finds people and companies on
LinkedIn (posts + jobs) who want an **outside Meta ads freelancer or agency**, drops
sellers / recruiters / job seekers / excluded countries, scores what is left, writes it to
local Excel workbooks and mirrors it to his Google Sheet. It can also find emails and
phones for leads (enrichment engine), but that has been switched off (`--no-enrich`) for
every run since 2 Nov 2026.

**Read before working:**
- `docs/handover/CURRENT_STATUS.md` — where things stand right now
- `docs/handover/NEXT_STEPS.md` — what to do next, in order
- `docs/handover/FEATURE_STATUS.md` — what exists, verified or not, with code paths
- `docs/handover/TECHNICAL_DECISIONS.md` — why things are the way they are (do not re-litigate)
- `docs/handover/DEPLOY.md` — the server run (twice a day), database + Sheet sync (13 Dec)
- `docs/handover/PROJECT_OVERVIEW.md`, `CONVERSATION_HISTORY.md`, `SETUP_GUIDE.md`, `MIGRATION_CHECKLIST.md`
- `README.md` — full component docs, including LinkedIn Jobs and the daily run (26 Nov)
- `docs/KNOWLEDGE_BASE.md` — the same knowledge in one file (snapshot of 25 Nov 2026)

## Layout (restructured 26 Nov 2026)

| Folder | What |
|---|---|
| `src/discovery/` | LinkedIn posts → buyers (planner, Apify, prefilter, AI gate, location, scoring; `memory.ts`: the search learns from its runs) |
| `src/jobs/` | LinkedIn jobs → buyers (`run.ts` entry point, `rules.ts` verdicts) |
| `src/storage/` | Excel workbook (store, xlsx, layout, workbook) |
| `src/sheet/` | Google Sheet mirror (`gsheet.ts`, Apps Script `sheet-webapp.gs`) + its local copy `output/google-sheet-copy.xlsx` (`copy.ts`, 13 Dec) |
| `src/db/` | leads -> Postgres (`leads-db.ts`, one `leads` table) |
| `deploy/` | server: systemd service + timer, `setup-server.sh` (see `docs/handover/DEPLOY.md`) |
| `.github/workflows/leads.yml` | the same run on GitHub Actions (13 Dec); state encrypted in the cache (`scripts/ops/gh-state.sh`). Server **or** Actions, never both |
| `src/enrichment/` | email/phone engine + `sources/` (idle) |
| `src/shared/` | retry, breaker, extract, phone, types, run report + summary (`run-report.ts`, `run-summary.ts`: what a run did, no names) |
| `scripts/ops/` | daily run, installer, plist template, Apify usage |
| `scripts/analysis/` | scorecard, prefilter eval, one-off reviews |
| `inputs/` | `meta-ads-buyers.json` (current), `examples/`, `archive/` |
| `docs/` | `handover/`, `KNOWLEDGE_BASE.md`, `reference/` (ChatGPT PDF, brief) |
| `output/` | all data, git-ignored |

Shortcuts: `npm run search | jobs -- r86400 | sync | usage | daily | prod | db-setup | scorecard`.

## Running things

```bash
# New Mac (26 Nov 2026): Node 26 from Homebrew (/opt/homebrew/bin), project at
# ~/Desktop/Projects/leadengine until it is moved out of Desktop (needed for launchd).
cd <project folder>
npm test                                      # node --test "test/**/*.test.ts"  (97 tests, all pass on 13 Dec 2026)
npx tsc                                       # type-check src/, test/ and scripts/
node src/cli.ts run inputs/meta-ads-buyers.json --once --no-enrich   # the current search
node src/jobs/run.ts r86400               # LinkedIn Jobs, last 24h
node scripts/ops/apify-usage.ts                   # Apify spend vs monthly cap — check before any run
node src/cli.ts sync                          # push every workbook to the Google Sheet
bash scripts/ops/run.sh                           # the server run (twice a day, deploy/leadengine.timer): posts since last run, jobs daily, DB + Sheet sync
node src/cli.ts sync                          # local copy output/google-sheet-copy.xlsx, leads -> database (DATABASE_URL), new/changed rows (posts + jobs) -> Google Sheet
bash scripts/ops/daily.sh                         # the old Mac launchd run (never together with the server)
bash scripts/ops/install-daily.sh                 # Harish runs this himself: installs the launchd job
```

No build step: Node 24 runs `.ts` directly (type stripping). Every live run costs money
(Apify per post/job, Claude per call). Check `scripts/ops/apify-usage.ts` first: the Apify
monthly cap was exceeded on 3 Nov 2026 ($20.28 of $19) and runs fail until it is raised.

## Rules (from the user — follow them)

- **Replies to Harish in Hinglish** (Roman script), short, with tables. Anything that ships
  (docs, team pages, client text) in **English**. He dictates; voice-to-text mishears words
  ("sone" = done, "स्मैक" = Mac).
- **Secrets:** never print, echo or paste values from `.env`; never ask for keys in chat or
  screenshots. Keys go only in `~/leadengine/.env` (chmod 600). Check presence with
  `awk -F= '/^[A-Z_]+=/{print $1, (length($2)>0?"set":"EMPTY")}' .env`. A key that was
  exposed must be rotated. Do not scan other folders for API keys (blocked, and not wanted).
- **Never delete data** (workbooks, `output/*`, Google Sheet rows/tabs) without asking.
  Mark rows instead ("Weak - skip").
- **Ask before new spending** (enrichment credits, plan upgrades, big backfills). Small
  discovery runs inside the agreed direction are fine; say the expected cost first.
- **Don't commit/push unless asked.** Git repo with a GitHub remote (first commit 3 Dec 2026).
- **Background jobs / launchd:** installing persistence is blocked for Claude. Write the
  files; give Harish the one command to run.
- Target market: **anywhere except India, Pakistan, Bangladesh, Sri Lanka** (17 Dec 2026: the team
  finds Indian leads by hand, so the search drops India again: `HOME_MAX_SHARE=0`, set in config, not in
  the input's `exclude_locations`, which would change the workbook signature). India was a target from 12
  to 17 Dec (40% share at most from 16 Dec). The team still works from India in English/Hindi. Goal per
  run: more than 10 leads, all from abroad. Only buyers
  of outside help: freelance, project or agency work. No sellers, recruiters' employee jobs,
  in-house hiring (`HIRING_LEADS=off`), gambling or illegal businesses, posts that need a provider
  elsewhere in person or another language than English/Hindi. Posts at most 48 hours old; the server
  runs twice a day (09:30 / 21:30 IST), each searching the last 12 hours (13 Dec 2026).
- **LinkedIn only.** Upwork was rejected (they don't bid). They don't use Slack.
- Give **measured numbers** from real runs; label estimates as estimates.
- Harish wants to **see what the filter dropped**, with plain reasons — keep that visible.

## Coding conventions

- TypeScript ESM, Node ≥ 24, imports end in `.ts`, `verbatimModuleSyntax` and
  `erasableSyntaxOnly` (no enums, namespaces, parameter properties).
- Every tunable is read in `src/config.ts` (`loadConfig()`), with a default. A new knob
  goes in `config.ts` + `.env.example` + README settings table.
- Comments explain *why*, often naming the live run that taught it. Keep that style and
  the comment density of the surrounding file.
- Spreadsheet columns are matched **by header name**, never position (`src/storage/layout.ts`).
  New columns are appended; user-added columns and rows must survive saves and syncs.
- Money safety: anything that bills uses `http(url, { idempotent: false })`
  (`src/shared/retry.ts`) and is never retried on an uncertain failure; save a checkpoint right
  after a paid call.
- AI calls go through `ClaudeLlm.json()` (`src/discovery/llm.ts`) with a zod schema. The
  AI answers facts/booleans; code computes scores (`src/discovery/intent.ts score()`).
- New verdicts need a plain-words entry in `DROPPED_BECAUSE` (`src/sheet/gsheet.ts`).
- I/O is injectable (`fetchImpl`, `now()`); tests use `MemoryStore` and fakes in
  `test/helpers.ts` / `test/discovery.test.ts`. Run `npm test` and `npx tsc` after changes.
- Edit TypeScript with the Edit tool, not perl/sed (perl once interpolated `${...}` and mangled code).
- Shell quirks on Harish's Mac: `grep` is ugrep (use `/usr/bin/grep`); `curl` and `jq` are
  at `/usr/bin/`. The new Mac has Homebrew and python3 but no pdftotext.
- Keep the project outside `~/Desktop`, `~/Documents`, `~/Downloads`: macOS TCC stops
  launchd jobs from reading there.
