# Project overview — leadengine

Related: [FEATURE_STATUS.md](FEATURE_STATUS.md) · [TECHNICAL_DECISIONS.md](TECHNICAL_DECISIONS.md) ·
[CURRENT_STATUS.md](CURRENT_STATUS.md) · [SETUP_GUIDE.md](SETUP_GUIDE.md) · root `CLAUDE.md`

## 1. Purpose

Harish Parihar runs a Meta ads / performance-marketing agency. His team wins clients by
**LinkedIn DM**. leadengine finds, every day, LinkedIn posts and LinkedIn job listings in
which a business (or another agency) asks for an **outside Meta ads freelancer, media
buyer or agency**, and hands the team a scored list with a ready first message.

It replaces `~/leadmachine` (bash, Aug 2026), which (in Harish's words, 31 Oct 2026):
1. did not refine posts by the **semantic** meaning of the input terms;
2. could not filter by **location**;
3. got email/phone from **one** source and skipped the record when it failed.

## 2. Requirements

### Original (31 Oct 2026, session `270cad18`)
- Production-grade; any third-party tool allowed.
- Email + phone are the primary output; correct posts by semantic meaning + location.
- Multiple sources for email/phone, fallback or parallel, best value wins; bounded retry.
- Budget model for 100 qualified leads/day; Plan A / Plan B (see TECHNICAL_DECISIONS).
- Code in a local folder; one file for all API keys; a README with the full flow.
- **No database**; local Excel in `output/`; same search appends, new search → new file.
- Leads tab = 8 business columns: LinkedIn Post Link, Content, Country, Email(s),
  Phone Number(s), Name, Company Name, Last LinkedIn Post Link.
- Most recent posts first; qualify posts first, enrich after; individuals AND companies;
  freelancer AND agency; industry synonyms of the phrases; location from the author profile.

### Current (2 Nov → 12 Nov 2026)
- Mirror all data to his Google Sheet ("Bulk Contacts").
- Anywhere in the world **except India, Pakistan, Bangladesh, Sri Lanka**.
- Only qualified buyers: no sellers, no recruiters, no full-time in-house hiring.
- Two categories: **Freelancer** wanted and **Agency** wanted (+ Agency Partnership).
- **LinkedIn only** (no Upwork, no Slack). Target **10–15 leads/day** for now (50/day discussed).
- Show everything the filter dropped, with plain reasons, so he can judge the filter.
- A Status column the team fills; nothing the team writes is overwritten.

## 3. Technology stack

| Layer | Choice | Version (25 Nov 2026) |
|---|---|---|
| Runtime | Node.js, runs `.ts` directly (type stripping) | v24.21.0 at `~/.local/node` |
| Language | TypeScript (type-check only, `noEmit`) | typescript 7.0.2, `@types/node` 26.6.6 |
| AI | Anthropic SDK; `claude-sonnet-5-5` (planner), `claude-haiku-5-5` (judge) | `@anthropic-ai/sdk` 1.3.0 |
| Schemas | zod | 4.6.7 |
| Storage | Excel via exceljs (one workbook per search) | exceljs 4.4.0 |
| Phones | libphonenumber-js (`/max` metadata) | 1.13.15 |
| Scraping | Apify actors (harvestapi post search + profile posts, sandhive index, curious_coder jobs) | SaaS |
| Enrichment | BetterContact (primary), FullEnrich (fallback), Twilio Lookup (line type) | SaaS |
| UI / sharing | Google Sheet via Apps Script web app (`src/sheet/sheet-webapp.gs`) | Google |
| Scheduling | launchd plist (`scripts/ops/com.harish.leadengine.daily.plist`) — written, not installed | macOS |
| Tests | `node:test` | built-in |

There is no web frontend, no server and no database.

## 4. Features (summary — full list with status in FEATURE_STATUS.md)

1. **Post discovery** — exact buyer phrases (`inputs/meta-ads-buyers.json`, ~70 phrases)
   searched on LinkedIn posts via Apify, newest first.
2. **Filtering** — country exclusion, free word prefilter, AI gate reading the whole post.
3. **Scoring** — 9-question checklist → 0–19 points → Hot / Strong / Review; lead type;
   "Looking For" (Freelancer / Agency / Either); evidence; a personal First DM.
4. **LinkedIn Jobs pipeline** — contract / part-time / freelance Meta ads jobs, judged by
   AI (staffing firms and full-time dropped), Fit Strong/Possible, Who To DM, First DM.
5. **Enrichment engine** — email/phone waterfall with free sources, BetterContact →
   FullEnrich, Twilio validation, retries, caps, circuit breaker (built and tested; idle now).
6. **Storage** — one Excel workbook per search in `output/`, atomic saves, human columns kept.
7. **Google Sheet mirror** — Leads (since 18 Dec 2026 also job board, in-house and LinkedIn job leads), Agency Partnership, Posts, Jobs - Freelance & Contract (rows before 18 Dec),
   Jobs - Filtered Out, Sync Log; new rows highlighted yellow; Status column for the team.
8. **Measurement tools** — per-query scorecard, prefilter evaluation, Apify usage check.

## 5. Architecture

```
inputs/<search>.json
  │  node src/cli.ts run <input> [--once] [--no-enrich] [--rejudge|--rejudge-only] [--replan] [--no-discover]
  ▼
src/cli.ts ── lock (<workbook>.lock) + Excel-open guard ── XlsxStore.load()
  │
  ├─ src/discovery/discover.ts  discover()
  │    1 plan    planner.ts makePlan() (Sonnet) — or input.queries via searchQueries()
  │    2 fetch   apify.ts apifyFetcher() / sandhiveFetcher(); dedupe by activityId()
  │    3 judge   location.ts resolve() → exclude_locations → intent.ts prefilter()
  │              → gate.ts classify() (Haiku) → intent.ts score() → verdict
  │    4 leads   engine.ts addLead(), one per author; apify.ts apifyLatestPosts()
  │
  ├─ src/enrichment/engine.ts tick()  (skipped with --no-enrich)
  │    free:     sources/text.ts textSource, sources/website.ts websiteSource()
  │    validate: sources/twilio.ts twilioValidator() | phone.ts normalizePhone()
  │    paid:     sources/bettercontact.ts → sources/fullenrich.ts (async submit/poll)
  │    choose:   score.ts best()/isDone(); guards: retry.ts, breaker.ts
  │
  ├─ src/storage/xlsx.ts XlsxStore.save()  → output/<kw>_<loc>_<sig>.xlsx
  └─ src/sheet/gsheet.ts syncWorkbook()  → Apps Script web app → Google Sheet

src/jobs/run.ts       Apify curious_coder jobs (per market) → Haiku judge (rules.ts)
                      → output/jobs-leads.json → sheet tabs via gsheet.ts upsertTab()
scripts/ops/daily.sh  apify-usage → cli run (24h) → jobs/run.ts (24h) → output/daily-<date>.log
```

### Folder layout

```
leadengine/
├── CLAUDE.md  README.md  package.json  tsconfig.json  .env  .env.example  .gitignore
├── docs/
│   ├── handover/            these documents (+ team-playbook/)
│   ├── KNOWLEDGE_BASE.md    25 Nov snapshot
│   └── reference/           ChatGPT research PDF, project brief .docx
├── src/                     cli, config
│   ├── discovery/           posts: planner, apify, intent, gate, llm, location, discover
│   ├── jobs/                jobs: run (entry point), rules
│   ├── storage/             store, xlsx, layout, workbook
│   ├── sheet/               gsheet, sheet-webapp.gs (Apps Script, deployed by hand)
│   ├── enrichment/          engine, build, score, report, sources/ (text, website, bettercontact, fullenrich, twilio)
│   └── shared/              retry, breaker, extract, phone, types
├── scripts/
│   ├── ops/                 daily.sh, install-daily.sh, plist template, apify-usage
│   └── analysis/            scorecard, eval-prefilter, review-wrong-location, probe-jobs
├── test/                    discovery, engine, xlsx, units, intent, gsheet, jobs (+ helpers)
├── inputs/                  meta-ads-buyers.json (current); examples/, archive/
└── output/                  ALL DATA (git-ignored): workbooks, jobs-leads*.json, logs
```

### Input files (`inputs/`)
| File | Search | Status |
|---|---|---|
| `meta-ads-buyers.json` | **Current.** Meta ads, outside freelancer/agency, `exclude_locations` IN/PK/BD/LK, ~70 exact `queries` (freelancer asks, agency asks, buyer-only phrases like "send your commercials", problem phrases, agency-partner phrases). Workbook `…_any_91a557c2.xlsx` | used daily |
| `meta-ads-global.json` | 2 Nov global v1 (8 keywords, planner queries, same exclusions). Workbook `…_any_7289949f.xlsx` | superseded |
| `digital-marketing-us.json` | 31 Oct US run. Workbook `…_usa_06700b88.xlsx` | historical |
| `marketing-agency-uae.json` | 31 Oct Dubai/UAE run. Its signature is `2f40aeda` (computed 25 Nov); that workbook is **not** in `output/`, only a Google-Sheet copy "looking-for-a-marketing-agency_dubai_2f40aeda" in Harish's Drive (1 lead per memory). The other Dubai workbook `…_dubai_7f12fb83.xlsx` (~10 leads) came from an earlier version of this input and is also missing | historical |
| `search-example.json`, `example.json` | README examples (`example.json` shows pre-known `leads[]`) | examples |

## 6. Measured performance (real runs)

| Run | Date | Input | Result |
|---|---|---|---|
| UAE (Dubai) | 31 Oct | marketing agency / Meta ads | ~600 posts → ~11 leads |
| US | 31 Oct | digital marketing company/freelancer | 359 posts → 0 leads |
| Global v1 | 2 Nov | `meta-ads-global.json`, unquoted | 445 posts → 15 keep, 3–4 truly qualified |
| Global v2, 24h | 3 Nov | `meta-ads-buyers.json`, 38 phrases | 74 posts → 1 lead |
| Global v2, week | 3 Nov | 33 phrases | 123 posts → 2 leads |
| Global v2, month backfill | 3 Nov | 72 phrases, max 50/query | 1,036 posts (869 new) → 14 leads, $4.44 |
| LinkedIn Jobs, week | 3 Nov | 8 keywords (`KEYWORDS` in `src/jobs/run.ts`), worldwide | 366 jobs → 90 keep (56 Strong), AI $0.13; Apify ≈$0.002/job |
| LinkedIn Jobs, UAE + Saudi | 3 Nov | 8 keywords, 2 markets | 254 jobs (mostly full-time) → 3 keep |

Forecast from these: ≈12 leads/day (≈10 Freelancer, ≈2/week Agency, ≈2/day Agency
Partnership), ≈7 Hot/Strong, ≈$2/day. This is an estimate; the daily job has never run.
