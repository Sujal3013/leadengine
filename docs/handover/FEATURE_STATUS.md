# Feature status

Related: [PROJECT_OVERVIEW.md](PROJECT_OVERVIEW.md) · [CURRENT_STATUS.md](CURRENT_STATUS.md) ·
[NEXT_STEPS.md](NEXT_STEPS.md) · [TECHNICAL_DECISIONS.md](TECHNICAL_DECISIONS.md)

| Tag | Meaning |
|---|---|
| ✅ VERIFIED | Implemented; tests and/or a live run proved it (date) |
| 🟡 UNVERIFIED | Implemented; not proven in its current form, or the last live run failed |
| 🟠 PARTIAL | Part exists |
| 📋 PLANNED | Discussed, not built |
| ❌ REJECTED | Dropped, with reason |

Test suite on 25 Nov 2026: 57/57 pass, `npx tsc` clean. Test files: `test/discovery.test.ts`
(20), `test/engine.test.ts` (12), `test/xlsx.test.ts` (10), `test/units.test.ts` (8),
`test/intent.test.ts` (4), `test/gsheet.test.ts` (3); fakes in `test/helpers.ts`.

## 1. CLI and configuration

| Feature | Status | Code |
|---|---|---|
| `run <input.json>` with `--once`, `--no-discover`, `--no-enrich`, `--replan`, `--rejudge`, `--rejudge-only` | ✅ VERIFIED (31 Oct–3 Nov) | `src/cli.ts` `main()` case `run` |
| `status`, `show <id>`, `list` | ✅ VERIFIED | `src/cli.ts` |
| `sheet-setup` (adds `SHEET_SECRET`, writes `output/sheet-webapp.gs`) | ✅ VERIFIED (2 Nov) | `src/cli.ts` |
| `sync [input|xlsx]` | ✅ VERIFIED (2, 3, 12 Nov) | `src/cli.ts` `syncSheet()` |
| One run per workbook (lock file, stale after 6 h) | ✅ VERIFIED | `src/cli.ts` `lock()` |
| Refuse when the workbook is open in Excel | ✅ VERIFIED (test) | `src/storage/xlsx.ts` `openInExcel()` |
| All knobs from env with defaults | ✅ VERIFIED | `src/config.ts` `loadConfig()` |
| Missing keys shrink the engine instead of failing | ✅ VERIFIED | `src/enrichment/build.ts` `buildEngine()` |
| `MIN_BUYER_SCORE` | ⚪ dead setting (read, never used since 3 Nov) | `src/config.ts` |

## 2. Discovery (LinkedIn posts)

| Feature | Status | Code |
|---|---|---|
| Query planner (Sonnet): industry terms (freelancer + company kinds, interleaved), intents, phrases, hiring roles, pain phrases, negatives, targets | ✅ VERIFIED (31 Oct) | `src/discovery/planner.ts` `makePlan()`, `semanticSets()`, `signalSets()`, `interleave()` |
| Place-bound queries first, then location-free | ✅ VERIFIED (31 Oct); idle now | `planner.ts` `buildQueries()`, `isPlaceBound()` |
| Plan saved in Inputs tab, reused | ✅ VERIFIED | `src/storage/xlsx.ts` `planRows()`, `parsePlan()` |
| Input `queries` = exact quoted phrases override planner queries | ✅ VERIFIED (3 Nov) | `src/discovery/discover.ts` `searchQueries()` |
| Drop planner `hiring <role>` queries when `HIRING_LEADS=off` | ✅ VERIFIED (test) | `searchQueries()` |
| Planner skipped when `queries` given | 📋 PLANNED (currently still called) | — |
| Apify post search (newest first, `postedLimit`, `profileScraperMode`) | ✅ VERIFIED | `src/discovery/apify.ts` `apifyFetcher()`, `normalizePost()` |
| Free-plan cap (HTTP 200 + error object) → clear error, stop all queries | ✅ VERIFIED (test) | `apify.ts`, `discover.ts` |
| sandhive country index (`geo www` = US) | ✅ VERIFIED (31 Oct); idle now (needs targets) | `apify.ts` `sandhiveFetcher()`, `normalizeIndexPost()`, `indexGeo()` |
| Dedupe across queries/sources by activity id | ✅ VERIFIED | `apify.ts` `activityId()`, `dedupeKey()` |
| Daily budget: discovery uses ≤ half of today's remaining cap | ✅ VERIFIED (test) | `discover.ts` |
| Save posts right after each query (paid) | ✅ VERIFIED | `discover.ts` `checkpoint()` |
| Author location: weighted votes (profile 0.6, index 0.5, HQ 0.5 / office 0.15, AI 0.5, phone 0.4, ccTLD 0.3; generic TLDs ignored) | ✅ VERIFIED | `src/discovery/location.ts` `structuredSignals()`, `resolve()`, `tldCountry()` |
| Work-place counts (`LOCATION_MATCH=author_or_post`) | ✅ VERIFIED | `discover.ts` `judge()` |
| Target place named as a whole word | ✅ VERIFIED | `location.ts` `targetPlaces()`, `mentionedTarget()` |
| `exclude_locations` (names → ISO via `Intl.DisplayNames`), drop before and after the AI | ✅ VERIFIED (2–3 Nov) | `location.ts` `countryCodes()`, `discover.ts` |
| Authors with no location kept when only exclusions are set | 🟡 by design, causes leakage (see CURRENT_STATUS bugs) | `discover.ts` verdict chain |
| Free prefilter: `pre_job`, `pre_seller`, `pre_training`; a buyer's ask always passes | ✅ VERIFIED (3 Nov eval: 1,026 posts, 8% dropped, 0 buyers dropped) | `src/discovery/intent.ts` `prefilter()`; `scripts/analysis/eval-prefilter.ts` |
| AI gate (Haiku, zod schema) | ✅ VERIFIED | `src/discovery/gate.ts` `GateSchema`, `classify()`; `src/discovery/llm.ts` `ClaudeLlm` |
| 9-item checklist → points 0–19 → tier hot/strong/review/low; referral capped at review | ✅ VERIFIED (3 Nov) | `intent.ts` `CHECKLIST`, `score()`, `MAX_POINTS` |
| Lead types (brand_buyer, problem_advertiser, new_launch, agency_partnership, referral, recruitment, seller, other) | ✅ VERIFIED | `intent.ts` `LEAD_TYPES`, `gate.ts` |
| Evidence quotes + First DM per post | ✅ VERIFIED (3 Nov) | `gate.ts` |
| Verdict chain (not_english, off_topic, job_board, self_promo, not_buyer, hiring_off, agency_off, pain_off, low_score, excluded/wrong/weak/unknown_location, keep) | ✅ VERIFIED | `discover.ts` `judge()` |
| Hiring and pain signals with `.env` switches | ✅ VERIFIED (31 Oct); hiring off since 2 Nov | `config.ts`, `discover.ts` |
| One lead per author, newest qualifying post wins (`repeat_author`) | ✅ VERIFIED | `discover.ts` |
| Latest post per person ("Last LinkedIn Post Link") | ✅ VERIFIED; meaning disputed | `apify.ts` `apifyLatestPosts()` |
| `--rejudge` (dropped verdicts in `REJUDGE`) and `--rejudge-only` | ✅ VERIFIED | `discover.ts` `REJUDGE`, `postFromRec()` |
| Per-query scorecard | ✅ VERIFIED (manual) | `scripts/analysis/scorecard.ts` |
| Auto-drop of phrases with no leads (Plan A7) | 📋 PLANNED | — |
| Headline filter (Plan A4) | 📋 PLANNED | — |
| Wrong-location re-review tool | 🟠 PARTIAL — first run 2 Nov; `--no-sheet` + JSON output edit present, rerun interrupted | `scripts/analysis/review-wrong-location.ts` |

## 3. LinkedIn Jobs pipeline

| Feature | Status | Code |
|---|---|---|
| Fetch contract/part-time/temporary jobs (8 `KEYWORDS`, `f_JT=C,P,T`, `f_TPR`) | ✅ VERIFIED (3 Nov, worldwide) | `src/jobs/run.ts` |
| Per market (`GEOS`: Worldwide, USA, UK, Canada, UAE, Australia, Saudi Arabia), async start + poll, one at a time | 🟡 UNVERIFIED (never ran: Apify cap) | `src/jobs/run.ts` `fetchGeo()` |
| `--geos=`, `--no-fetch`, `--backfill`, `--rejudge` | `--no-fetch --backfill` ✅ (12 Nov); others 🟡 | `src/jobs/run.ts` |
| Haiku judge: employer_type, engagement, primary_role, language, country, remote, need, first_dm | ✅ VERIFIED (3 Nov: 366 → 90 keep, 56 Strong) | `src/jobs/run.ts` `judge()` |
| Sheet tab "Jobs - Freelance & Contract" (Fit, Language, Who To DM, Poster Profile…); since 18 Dec 2026 new job leads go to "Leads" instead (tests only, not yet seen in a live run) | ✅ VERIFIED (old tab) | `src/jobs/run.ts` + `src/sheet/gsheet.ts` `upsertTab()` |
| Mark rows the stricter rules no longer keep as "Weak - skip (…)" | 🟠 PARTIAL — 15 rows marked; 5 first-run rows never re-judged (bug B8) | `src/jobs/run.ts` (uses `output/jobs-leads.v1.json`) |
| Sheet tab "Jobs - Filtered Out" with "Dropped Because", "AI Read" | ✅ VERIFIED (12 Nov, 520 rows) | `src/jobs/run.ts` `filteredRow()`, `WHY` |
| Spend recorded / daily cap for jobs | 📋 PLANNED (not enforced) | — |
| Company-level dedupe, dedupe vs post leads | 📋 PLANNED | — |
| Enrich job leads / decision-maker lookup | 📋 PLANNED | — |
| Type-check + tests for scripts | 📋 PLANNED | `tsconfig.json` includes only `src`, `test` |

## 4. Enrichment engine

| Feature | Status | Code |
|---|---|---|
| Field-level state machine, `tick()` passes: free → validate → settle → paid → free → validate → settle | ✅ VERIFIED (tests; live 31 Oct) | `src/enrichment/engine.ts` `tick()` |
| Pasted leads adopted; duplicates flagged | ✅ VERIFIED | `engine.ts` `adoptPasted()` |
| Post link backfilled from Posts tab | ✅ VERIFIED | `engine.ts` `backfillPosts()` |
| Domain learned from a found company email | ✅ VERIFIED | `engine.ts` `learnDomains()` |
| Free source: About/post text | ✅ VERIFIED | `src/enrichment/sources/text.ts` `textSource` |
| Free source: website crawl (`''`, `/contact`, `/contact-us`, `/about`, `/about-us`), own-domain emails only | ✅ VERIFIED | `src/enrichment/sources/website.ts` `websiteSource()`, `ownSiteEmail()` |
| Paid: BetterContact (async v2, batch 100, catch-alls free) | ✅ VERIFIED (tests; live 31 Oct) | `src/enrichment/sources/bettercontact.ts` |
| Paid: FullEnrich (bulk v2, only mobiles billed) | ✅ VERIFIED (tests) | `src/enrichment/sources/fullenrich.ts` |
| Twilio Lookup line type; libphonenumber fallback; reuse prior validation | ✅ VERIFIED | `src/enrichment/sources/twilio.ts`, `src/shared/phone.ts`, `engine.ts` `runValidation()` |
| Typed errors, bounded retry, uncertain paid submit never resent | ✅ VERIFIED (tests) | `src/shared/retry.ts` `http()`, `decide()` |
| Circuit breaker (5 errors / 10 min → 30 min) | ✅ VERIFIED | `src/shared/breaker.ts` |
| Caps: $0.60/lead, $35/day (UTC), 3 h per lead; phone policy `high_score` (≥70) | ✅ VERIFIED (tests) | `engine.ts` `submitPaid()` |
| Best value: owner/verified/agreement/line type/shared-number scoring; stop at verified + own + ≥75 | ✅ VERIFIED | `src/enrichment/score.ts` `score()`, `best()`, `isDone()` |
| Strict extraction, junk/placeholder emails dropped | ✅ VERIFIED | `src/shared/extract.ts` |
| Enrichment of the current Meta-ads leads | 🟡 UNVERIFIED (all runs since 2 Nov use `--no-enrich`) | — |
| Reacher, Google Places, Serper, Hetzner VPS ("Hybrid" plan) | ❌ never built (not pursued) | — |

## 5. Storage and Google Sheet

| Feature | Status | Code |
|---|---|---|
| One workbook per search (sha256 signature of service+keywords+locations[+exclude]) | ✅ VERIFIED | `src/storage/workbook.ts` `signature()`, `resolveWorkbook()` |
| Tabs: Leads (view), Posts, Runs, Inputs, Lead Data, Attempts, Candidates, Spend | ✅ VERIFIED | `src/storage/xlsx.ts`, `src/storage/layout.ts` |
| Atomic save (temp + rename), header-name matching, user columns kept | ✅ VERIFIED (tests) | `XlsxStore.save()` |
| Leads view: 8 business columns + Tier, Looking For, Lead Type, Intent Points, Why, First DM | ✅ VERIFIED (3 Nov) | `layout.ts` `LEADS_VIEW`, `leadView()` |
| Google Sheet upsert by key, yellow new rows, Sync Log, `keepIfSet` | ✅ VERIFIED | `src/sheet/gsheet.ts` `syncWorkbook()`, `src/sheet/sheet-webapp.gs` `upsert()` |
| Status column (team-owned, never overwritten) on Leads, Agency, Posts, Jobs tabs | ✅ VERIFIED | `gsheet.ts` `keepIfSet` |
| "Agency Partnership" tab | ✅ VERIFIED | `gsheet.ts` `AGENCY_TAB` |
| "Dropped Because" on Posts | ✅ VERIFIED (12 Nov) | `gsheet.ts` `DROPPED_BECAUSE` |
| Incremental sync (only changed rows) | 📋 PLANNED | — |
| Read Status back from the sheet (learning loop) | 📋 PLANNED (needs a `read` action in the Apps Script) | — |

## 6. Operations and team

| Feature | Status | Code / link |
|---|---|---|
| Daily run script | 🟡 UNVERIFIED (never ran) | `scripts/ops/daily.sh` |
| launchd job 9:30 | 🟡 written, **not installed** | `scripts/ops/com.harish.leadengine.daily.plist` |
| Apify usage check | ✅ VERIFIED (12 Nov) | `scripts/ops/apify-usage.ts` |
| Team playbook page with comments | ✅ published 12 Nov | https://claude.ai/artifact/JQBRGg6do2Pxdvs7pLKWey; offline copy of the page source: `docs/handover/team-playbook/index.html` (version 1794478165-9ee0). To update the live page, publish to that URL |
| Project brief for other AIs | ✅ 2 Nov | Claude Doc https://claude.ai/artifact/1nE37DaoYydE4nXZh9ALpa, `~/Desktop/LinkedIn Lead Engine - Project Brief.docx` |
| WhatsApp alerts (CallMeBot) | 📋 PLANNED | — |
| Today tab, funnel stages, weekly report, learning loop, Ad Library check, company size, decision-maker lookup, 3-message sequence, freshness rank, staffing blocklist | 📋 PLANNED (12 Nov) | — |
| Cloud server for unattended runs | 📋 optional | — |
| Slack integration | ❌ REJECTED (12 Nov: they don't use Slack) | — |
| Upwork source | ❌ REJECTED (3 Nov: they don't bid) | — |
| Reddit / Serper Plan B | ❌ on hold, then superseded by "LinkedIn only" | — |
| Database (Supabase / PGlite) | ❌ REJECTED (31 Oct) | — |
| harvestapi job actor | ❌ not used (needs full-permission approval) | — |
