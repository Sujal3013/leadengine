# leadengine — Project Knowledge Base

> **Snapshot, 25 Nov 2026.** The maintained version is `docs/handover/` (audited the same
> day; it corrects weekdays, the Jobs-tab row breakdown and the Dubai workbook signature).
> Where the two differ, `docs/handover/` wins. Start with the root `CLAUDE.md`.

Written 25 Nov 2026 for a fresh Claude instance (or developer) taking over this project,
possibly on a new computer. It merges (a) the full raw transcript of the only project
session and (b) a complete read of the codebase on 25 Nov 2026.

**Status legend used throughout**

| Tag | Meaning |
|---|---|
| ✅ VERIFIED | Implemented, covered by tests and/or proven in a live run (date given) |
| 🟡 UNVERIFIED | Implemented, but never run live in its current form, or the last live run failed |
| 🟠 PARTIAL | Some of it exists; the rest was not built |
| 📋 PLANNED | Discussed / proposed, not built |
| ❌ REJECTED | Considered and dropped, with the reason |

**Sources and how to cite them**

| Ref | What | Dates |
|---|---|---|
| `S1` | Claude Code session `270cad18-5a04-4b11-a97e-cab6694c92d4` (file `~/.claude/projects/-Users-hari/270cad18-….jsonl`, ~20 MB). The ONLY session where leadengine was built. Compacted twice on 2 Nov (07:31 and 14:38 UTC); the raw transcript is complete. 5 sub-agent transcripts sit in `…/270cad18-…/subagents/`. | 31 Oct → 25 Nov 2026 |
| `S1·d` | A day within S1: 31 Oct (52 user msgs), 2 Nov (29), 3 Nov (11), 12 Nov (11), 25 Nov (migration analysis) | |
| `MEM` | Claude memory files in `~/.claude/projects/-Users-hari/memory/` (`leadengine-project.md`, `linkedin-lead-machine.md`, `harish-secrets-handling.md`, `harish-language-preference.md`, `mac-node-install.md`) | |
| `CODE` | `~/leadengine` as of 25 Nov 2026 | |
| — | NOT available: the sessions that built the predecessor `~/leadmachine` (Aug 2026), the "recent chat" Harish refers to on 31 Oct, and the ChatGPT share link (JS-rendered, unreadable). Nothing here is inferred from those. | |

Unrelated sessions that only mention leadengine through the memory index: `098700fc…`
(Job Hunter project, 25–31 Oct), `bbdf2252…` (Compound Effect UAE), ~18 others. Ignore them.

---

## 1. Project background and original requirements

**Who:** Harish Parihar (pariharharish723@gmail.com), runs a performance-marketing /
Meta ads agency (AR Media Group, India). Technical, but talks business. Has an outreach
team that contacts leads by **LinkedIn DM** (DM is what converts for them).

**Predecessor:** `~/leadmachine` ("LinkedIn Lead Machine", bash + curl + jq + sqlite3, built
Aug 2026, stopped 16 Oct 2026). Took LinkedIn profile URLs from a Google Sheet and
returned email + WhatsApp. Its problems are the reason leadengine exists (S1·31 Oct 07:51):
1. Posts were not refined by the **semantic context** of the input terms.
2. No **location-driven filtering**.
3. Email/phone came from **one source**; if it failed, the record was skipped. The
   chain was coupled: profile fail → posts skipped → website skipped; manual retry only.

**Original ask (31 Oct 07:51, verbatim essentials):** "bring this idea to production…
I can have access to all the 3rd party tools… email and phone number fetch is the very
primary requirement, for correct posts considering semantic analysis of keywords/terms
and location." Follow-ups the same day:
- Try multiple sources for email/phone, in parallel or fallback, keep the best (08:33),
  but "optimal retry", not infinite (08:36).
- Budget question: "minimum 100 qualified leads per day, what daily budget?" (08:09).
- "Implement Plan A/B" (08:38).
- Code in a local folder, a separate file for all API keys, a README with the whole flow (09:03–09:05).
- **No database. All data in Excel with proper headers** (10:05); **local Excel in an
  output folder, not a cloud sheet; same inputs append, new inputs → new workbook** (10:19–10:29).
- Leads tab = **only 8 business columns**: LinkedIn Post Link, Content, Country, Email(s),
  Phone Number(s), Name, Company Name, Last LinkedIn Post Link (12:09).
- Most recent posts first; first find posts matching phrases + country, then enrich;
  include **individuals AND companies**, freelancer AND agency asks (12:09, 13:19).
- Location = where the **author/profile** is (e.g. Dubai), or the post's place, not just a
  word in the post; use **industry alternatives** of the phrases, not exact strings (12:50, 13:19).

**How the goal evolved** (the current goal is the last row):

| Date | Goal |
|---|---|
| 31 Oct | Buyers of "marketing agency / Meta ads" in **Dubai/UAE**; also a **US** digital-marketing run |
| 2 Nov 07:28 | Mirror everything to his **Google Sheet** |
| 2 Nov 12:33 | **Anywhere in the world except India, Pakistan, Bangladesh, Sri Lanka.** People looking for a Meta ads freelancer / Meta ads person / media buyer. One day of data |
| 2 Nov 12:36–12:42 | **Only qualified leads**: no sellers, no hiring companies, no recruiters. Research how to cut them |
| 3 Nov | Use a ChatGPT research PDF to improve quality; daily **20** leads, then **50**; LinkedIn only (DM works; **Upwork rejected**: they don't bid); two categories, **Freelancer** and **Agency** |
| 12 Nov | Start with **10–15 leads/day**; also show **everything the filter dropped** so he can judge it; team-facing explainer page with comments |
| 25 Nov | Migrating to another computer: produce this knowledge base |

---

## 2. Complete feature history (chronological)

### 31 Oct 2026 (S1·31 Oct) — design + build + first live runs
- 07:51–08:37 Research and design: tool list, budget for 100 leads/day, live-priced
  Plan A / B / Hybrid / Ultra-low comparison, a **field-level** (not stage-level)
  enrichment state machine, bounded retry policy (see §7).
- 08:38 "implement plan A/B". Built `~/leadengine` (TypeScript on Node 24).
- 09:05 `.env` + `.env.example` + README.
- 10:05–10:31 Storage switched to **local Excel only** (a Supabase/PGlite database had been
  drafted first and was removed; Google Sheet output was dropped at this point too).
- 11:18–11:32 **Twilio key rotated** (Harish had exposed it in a screenshot).
- 11:34–12:09 First end-to-end live run. Posts were bought but the Leads tab stayed empty →
  rework: Leads = 8 business columns; qualify posts first, enrich after; newest first.
- 12:50–13:19 Location from the author profile (multi-signal voting); industry
  alternatives in queries; freelancer + agency terms; whole-post semantic judging.
- 13:35 Kreditsolve teaser post wrongly kept → stricter relevance; raised the open
  question on what "Last LinkedIn Post Link" should mean.
- 13:43–13:50 US run ("digital marketing company and freelancer, US"): 359 posts, 0 leads
  (118 off_topic, 22 self_promo, 6 job_board, 161 wrong_location). Bug found: sandhive
  geo `www` = US (fixed). Then added **hiring** and **pain** signals ("implement 1 and 2").
- Tests: 48/48. Spend across runs ≈ $5 (MEM).

### 2 Nov 2026 (S1·2 Nov) — Google Sheet mirror, global search, quality research
- 07:28–08:40 **Google Sheet sync** via Apps Script web app (`src/sheet/gsheet.ts`,
  `src/sheet/sheet-webapp.gs`, CLI `sheet-setup`, `sync`, auto-sync after `run`). Long
  deploy-debug loop (see §8). Tabs: Leads, Posts, Sync Log; new rows at bottom, yellow.
- 08:45 Review/conclusion requested; explained the 260 `wrong_location` posts.
- 09:03–12:29 Listed the wrong-location posts without sellers / hiring; built
  `scripts/analysis/review-wrong-location.ts` (AI re-judge → sheet tab "Review - Wrong Location (USA)":
  253 judged, 35 kept, $0.123).
- 12:33 New direction: global minus IN/PK/BD/LK. Built `exclude_locations`
  (`countryCodes()`, `excluded_location` verdict), `HIRING_LEADS=off`, `--no-enrich`.
  Run `inputs/archive/meta-ads-global.json`: 445 posts → 15 keep; of those only 3–4 truly
  qualified. Root causes: 50% South Asian authors, 104 sellers, 67 recruiters, 27 in-house
  hires, 1 real "ask".
- 12:42–13:41 "Plan A" (A1–A7) and "Plan B" research; project brief written as a Claude Doc
  and a Word file for other AIs.
- 17:58 Asked Claude to "sync with ChatGPT": not possible directly (no API key found; the
  credential scan was blocked). Offered OpenRouter key or a manual relay.

### 3 Nov 2026 (S1·3 Nov) — buyer-intent rework, volume tests, LinkedIn Jobs
- Read `~/Downloads/Chat GPT.pdf` (13 pages of ChatGPT research: hard/soft exclusions,
  6 buyer-signal groups, a points model, lead categories, outcome tracking).
- Built `src/discovery/intent.ts` (free prefilter + 9-item points checklist), new gate
  fields, `queries` in the input (exact quoted phrases), tiers, lead types, First DM,
  Agency Partnership sheet tab, Status column, scorecard and prefilter eval scripts.
  Prefilter eval: 1,026 old posts, 8% dropped, **0 buyers dropped**.
- Live: 24h window → 74 posts, 1 lead; 1 week → 123 posts, 2 more; then 72 phrases ×
  1 month backfill (max 50 posts each) → 1,036 posts (869 new), **14 leads, $4.44**.
  Total 17 post leads (3 hot). Added a "Looking For" column (Freelancer / Agency / Either).
- Harish: 20 leads/day needed → proposed sources; **Upwork rejected**, LinkedIn only.
- Built `src/jobs/run.ts` (LinkedIn Jobs, contract/part-time/freelance): one week →
  366 jobs → 90 keep (56 Strong). Per-country searches (US, UK, CA, AE, AU, SA) added;
  UAE/Saudi ran, the rest **failed: Apify monthly cap hit** ($20.28 of $19).
- Daily automation written (`scripts/ops/daily.sh` + plist) but **installing it was blocked**
  by the auto-mode classifier; Harish must run one command.

### 12 Nov 2026 (S1·12 Nov) — targets, filtered-out visibility, team explainer
- Forecast from data: ~12 leads/day (Freelancer ~10, Agency ~0.3, Agency Partner ~2),
  ~7 Strong/Hot; 50/day plan given (needs hiring-signal companies + more services).
- Harish chose **10–15/day** and wants to see the dropped leads → built "Jobs - Filtered Out"
  tab (520 rows backfilled) and "Dropped Because" + Status columns on Posts; `daily.sh`
  without end date; `scripts/ops/apify-usage.ts`.
- Funnel/structure ideas (Today tab, Hot alerts, Ad Library check, 3-message sequence,
  Status stages, weekly report). WhatsApp alerts: CallMeBot vs Cloud API vs Telegram explained.
- Published the **team playbook page** (claude.ai artifact
  https://claude.ai/artifact/JQBRGg6do2Pxdvs7pLKWey) with comments enabled.
- Discussed quality upgrades + learning from the sheet's Status column; "स्मैक" was
  misheard as Slack: **they do not use Slack** (it meant Mac; the system already runs on the Mac).

### 25 Nov 2026 — migration analysis (this document)

---

## 3. Feature-wise implementation status

### Discovery (finding leads)
| Feature | Status | Notes |
|---|---|---|
| Query planner (Sonnet) with industry alternatives, freelancer + agency terms, intents, hiring roles, pain phrases | ✅ VERIFIED (31 Oct) | Plan saved in workbook Inputs tab and reused; `--replan` to redo |
| Place-bound queries `kw AND ("Dubai" OR "UAE")` first, then location-free | ✅ VERIFIED (31 Oct) | Unused by the current global search (no target locations) |
| sandhive country-filtered index | ✅ VERIFIED (31 Oct) | Unused now (needs target countries) |
| Input `queries`: exact quoted phrases, override planner queries | ✅ VERIFIED (3 Nov) | Planner still runs for terms/targets (wasted Sonnet call) |
| Drop planner `hiring <role>` queries when `HIRING_LEADS=off` | ✅ VERIFIED (test) | |
| Apify post search, newest first, dedupe by activity id, save as soon as bought | ✅ VERIFIED | |
| Daily budget limit on queries (max half of today's remaining cap) | ✅ VERIFIED (test) | |
| Author location by weighted signals (profile 0.6, HQ 0.5, AI 0.5, phone 0.4, ccTLD 0.3) | ✅ VERIFIED | |
| `LOCATION_MATCH=author_or_post` (work place counts) | ✅ VERIFIED | |
| `exclude_locations` (IN/PK/BD/LK) pre-AI and post-AI | ✅ VERIFIED (2–3 Nov) | Authors with no location pass (see bugs) |
| Free prefilter (`pre_job`, `pre_seller`, `pre_training`, buyer-ask escape) | ✅ VERIFIED (3 Nov eval: 0 false drops / 1,026) | English-only regex |
| AI gate (Haiku): role, signal, provider, relevance, countries | ✅ VERIFIED | |
| 9-item checklist → points (0–19) → tier hot/strong/review/low | ✅ VERIFIED (3 Nov) | |
| Lead types incl. `agency_partnership`, `referral` (capped at review) | ✅ VERIFIED | |
| First DM per lead (AI) | ✅ VERIFIED | Quality judged by Harish as "super good" (3 Nov) |
| Hiring / pain signals with on/off flags | ✅ VERIFIED | `HIRING_LEADS=off` in .env since 2 Nov |
| One lead per author, newest qualifying post | ✅ VERIFIED | |
| Last LinkedIn post lookup per person | ✅ VERIFIED | Meaning of the column still debated (§9) |
| `--rejudge` / `--rejudge-only` | ✅ VERIFIED | |
| "Looking For" (Freelancer / Agency / Either) column | ✅ VERIFIED (3 Nov) | From `provider_sought` |
| Per-query scorecard (`scripts/analysis/scorecard.ts`) | ✅ VERIFIED | Manual; no auto-drop of bad phrases |
| Review of wrong-location posts (`scripts/analysis/review-wrong-location.ts`) | 🟠 PARTIAL | First run done 2 Nov; the later `--no-sheet` / JSON-output edit is in the file, but the rerun was interrupted |

### LinkedIn Jobs pipeline (`src/jobs/run.ts`)
| Feature | Status | Notes |
|---|---|---|
| Fetch contract/part-time/temporary jobs, 8 keywords | ✅ VERIFIED (3 Nov, worldwide) | `curious_coder~linkedin-jobs-scraper` |
| Per-market searches (Worldwide, USA, UK, Canada, UAE, Australia, Saudi) one at a time, async runs | 🟡 UNVERIFIED | UAE + Saudi ran in a parallel version; the sequential async version never ran (Apify cap) |
| Haiku judge: employer type, engagement, primary role, language, country, first DM | ✅ VERIFIED (3 Nov) | 366 → 90 keep (56 Strong, 34 Possible) |
| Sheet tab "Jobs - Freelance & Contract" (Fit, Language, Who To DM…) | ✅ VERIFIED | 113 rows at last sync |
| Re-check marks old rows "Weak - skip (…)" instead of deleting | ✅ VERIFIED | Re-sends the same 15 rows every run (harmless) |
| Sheet tab "Jobs - Filtered Out" with "Dropped Because" | ✅ VERIFIED (12 Nov, 520 rows) | |
| `--no-fetch`, `--backfill`, `--rejudge`, `--geos=` | ✅/🟡 | backfill verified; others untested |
| Decision-maker lookup when the poster is hidden (~85%) | 📋 PLANNED | |
| Jobs leads enriched (email/phone) or deduped against post leads | 📋 PLANNED | Separate store, not in the engine |

### Enrichment (email / phone)
| Feature | Status | Notes |
|---|---|---|
| Field-level state machine (`tick()`), free → validate → settle → paid → free again | ✅ VERIFIED (tests; live 31 Oct) | |
| Free sources: post/about text; company website crawl (5 pages, own-domain emails only) | ✅ VERIFIED | |
| Paid waterfall: BetterContact → FullEnrich (async submit + poll +2/+15/+60 min) | ✅ VERIFIED (tests; live 31 Oct) | |
| Twilio line-type validation (fallback: libphonenumber offline) | ✅ VERIFIED | |
| Bounded retries, typed errors, no resend of uncertain paid submits, circuit breaker | ✅ VERIFIED (tests) | |
| Per-lead $0.60 cap, daily $35 cap, phone policy `high_score` (Plan B) / `all` (Plan A) | ✅ VERIFIED (tests) | |
| Domain learned from a found email unlocks the website crawl | ✅ VERIFIED | |
| Enrichment of the current Meta-ads leads | 🟡 UNVERIFIED | Every run since 2 Nov used `--no-enrich` by choice |
| Reacher (self-hosted email finder), Google Places, Serper, Hetzner VPS (Hybrid plan) | 📋 PLANNED → effectively ❌ dropped | Never built; port 25 blocked on new Hetzner accounts |

### Storage, sheet, ops
| Feature | Status |
|---|---|
| Excel workbook per search (signature hash), atomic save, user columns preserved, Excel-open guard, run lock | ✅ VERIFIED |
| Google Sheet sync (upsert by key, yellow highlight, Sync Log, keep Added On/Search/Status) | ✅ VERIFIED (2 Nov onward) |
| Posts tab "Dropped Because" + Status | ✅ VERIFIED (12 Nov sync) |
| Leads tab extra columns: Tier, Looking For, Lead Type, Intent Points, Why, First DM; Status (sheet only) | ✅ VERIFIED |
| Daily run `scripts/ops/daily.sh` + launchd plist | 🟡 UNVERIFIED (written; plist NOT installed; never ran) |
| Apify usage check `scripts/ops/apify-usage.ts` | ✅ VERIFIED (12 Nov) |
| WhatsApp alerts (CallMeBot) | 📋 PLANNED (Harish to create key) |
| "Today" tab, Hot alerts, weekly report, learning loop from Status, Ad Library check, company size filter, 3-message sequence | 📋 PLANNED |
| Slack integration | ❌ REJECTED (they do not use Slack, 12 Nov) |
| Upwork source | ❌ REJECTED (they do not bid, 3 Nov) |
| Database (Supabase/PGlite) | ❌ REJECTED (31 Oct 10:05) |

---

## 4. Technical architecture

**Shape:** a local CLI. No server, no frontend, no DB. Node 24 runs `.ts` directly (type
stripping, `erasableSyntaxOnly`); `tsc` only type-checks `src/` and `test/`.

```
inputs/<search>.json
   │  node src/cli.ts run <input> [--once] [--no-enrich] [--rejudge] …
   ▼
cli.ts ── lock + Excel-open guard ── XlsxStore.load()  (output/<kw>_<loc>_<sig>.xlsx)
   │
   ├─ discovery/discover.ts
   │     plan (planner.ts, Sonnet; or input.queries)  →  fetch (apify.ts: harvestapi posts,
   │     sandhive index)  →  per post: location pre-check (location.ts) → exclusion →
   │     prefilter (intent.ts) → AI gate (gate.ts via llm.ts, Haiku) → points/tier →
   │     verdict  →  leads (engine.addLead)  →  latest post per person (apify.ts)
   │
   ├─ engine.ts tick() loop (unless --no-enrich)
   │     free: sources/text.ts, sources/website.ts
   │     validate: sources/twilio.ts | libphonenumber
   │     paid: sources/bettercontact.ts → sources/fullenrich.ts
   │     score.ts picks the best value; retry.ts / breaker.ts guard providers
   │
   ├─ XlsxStore.save()  (tabs: Leads view, Posts, Runs, Inputs, Lead Data, Attempts,
   │                     Candidates, Spend)
   └─ gsheet.syncWorkbook() → Apps Script web app → Google Sheet "Bulk Contacts"

src/jobs/run.ts (separate):  Apify jobs actor (per market) → Haiku judge →
   output/jobs-leads.json → sheet tabs "Jobs - Freelance & Contract", "Jobs - Filtered Out"

scripts/ops/daily.sh:  apify-usage → cli run meta-ads-buyers --once --no-enrich (24h, 50/query)
   → jobs-run r86400  → output/daily-YYYY-MM-DD.log
```

**Module map**

| Module | Files | Purpose | Talks to |
|---|---|---|---|
| CLI | `src/cli.ts` | commands `run`, `status`, `show`, `list`, `sheet-setup`, `sync` | everything |
| Config | `src/config.ts`, `src/enrichment/build.ts` | env → typed config; engine wiring (missing keys shrink the waterfall) | engine, discovery |
| Discovery | `src/discovery/*.ts` | find + judge posts → leads | Apify, Anthropic, engine.addLead, store |
| Engine | `src/enrichment/engine.ts`, `src/enrichment/sources/*`, `score.ts`, `report.ts`, `extract.ts`, `phone.ts`, `retry.ts`, `breaker.ts` | email/phone enrichment | BetterContact, FullEnrich, Twilio, websites |
| Store | `src/storage/store.ts`, `src/storage/xlsx.ts`, `src/storage/layout.ts`, `src/storage/workbook.ts` | tables ⇄ Excel | file system |
| Sheet | `src/sheet/gsheet.ts`, `src/sheet/sheet-webapp.gs` | mirror to Google Sheet | Apps Script |
| Jobs | `src/jobs/run.ts` | LinkedIn Jobs leads | Apify, Anthropic, sheet (via `upsertTab`) |
| Tools | `scripts/analysis/scorecard.ts`, `eval-prefilter.ts`, `apify-usage.ts`, `probe-jobs.ts`, `review-wrong-location.ts` | measurement / one-offs | workbooks, Apify |

---

## 5. Coding patterns and conventions

- **TypeScript ESM, Node ≥24, imports with `.ts` extensions**, `verbatimModuleSyntax`,
  `erasableSyntaxOnly` (no enums/namespaces/parameter properties). Run with
  `export PATH=~/.local/node/bin:$PATH` first (Node is a tarball install, not Homebrew).
- **Comments explain WHY, often citing the live run that taught it** ("first live run:
  executivechef@rdhsgroup.com was found and rdhsgroup.com was never used"). Keep that style.
- **Every tunable lives in `config.ts`, read from env with defaults**; README's settings
  tables mirror it. Add new knobs there plus `.env.example` plus README.
- **Columns are matched by header name, never position.** New columns are appended; a
  person's own columns/rows are preserved in Excel and in the Google Sheet.
- **Money safety first:** `http(..., { idempotent: false })` for anything that bills;
  an uncertain failure is never retried; checkpoint saves right after paid calls.
- **AI output is schema-checked with zod** (`llm.json`), and the AI answers facts or
  booleans; code computes scores (determinism).
- **Pure, injectable I/O:** fetchers take `fetchImpl`; the engine takes `now()`; tests use
  `MemoryStore`, a fake LLM and fake Apify.
- **Tests:** `node --test "test/**/*.test.ts"`; behaviour-named test titles.
- **Verdict strings** are a public contract (sheet "Dropped Because" mapping in
  `gsheet.ts DROPPED_BECAUSE`). Add a mapping when adding a verdict.
- Shell on this Mac: `grep` is aliased to **ugrep**, and project dirs under
  `~/.claude/projects` start with `-`: use `/usr/bin/grep` and `--`. No python3 for
  project work, no Homebrew; `curl` + `jq` at `/usr/bin/`.

---

## 6. Data model and API documentation

### 6.1 Tables (`src/storage/store.ts`) and workbook tabs
| Table (tab) | Key | Relations | Main columns |
|---|---|---|---|
| `leads` ("Lead Data") | `id`; unique normalised `linkedin_url` | — | full/first/last name, company, company_domain, website, country, score, about, post_text, post_url, posted_at, last_post_url, created_at, + email/phone field states |
| `fields` (inside Lead Data) | `lead_id`+`field` | → leads | state `pending/found_verified/found_partial/exhausted/duplicate`, best_candidate_id, closed_reason |
| `attempts` ("Attempts") | `lead_id`+`field`+`source` | → leads | status `pending/submitted/error/no_input/ok/empty/failed/skipped`, tries, polls, next_try_at, external_id, cost_usd, last_error |
| `candidates` ("Candidates") | `id` | → leads | field, value, norm (lowercase email / E.164), source, owner `self/company/unknown`, verified, line_type, country |
| `spend` ("Spend") | — | → leads (`0` = discovery) | at, source, usd |
| `posts` ("Posts") | `post_id` (activity id) | → leads via `lead_id` | query, author, headline, text, verdict, relevance, buyer_score, author_role, signal, provider_sought, need, engagement, urgency, company, country, city, location_confidence/evidence, reason, **intent_points, tier, lead_type, signals, evidence, first_dm** |
| "Leads" | derived | — | 8 business columns + Tier, Looking For, Lead Type, Intent Points, Why, First DM |
| "Inputs" | — | — | Service, Keywords, Locations, Excluded Locations, Plan Query/Term/Role/Pain/Target/Negative/Made At |
| "Runs" | — | — | started/finished, leads added, fields closed, still open, spend, note |

No migrations: old workbooks load because columns are header-matched; missing columns
parse as 0/null; a legacy all-columns "Leads" tab is read as Lead Data.

**Workbook identity:** `signature(spec)` = sha256 of normalised service + keywords +
locations (+ exclude when set). `queries` and `leads` are NOT part of it.
Current workbook: `output/looking-for-a-meta-ads-freelan_any_91a557c2.xlsx`.

**Verdicts:** keep, repeat_author, excluded_location, wrong_location, weak_location,
unknown_location, off_topic, self_promo, pre_seller, pre_job, pre_training, job_board,
hiring_off, pain_off, agency_off, not_buyer, low_score, not_english, empty, unclassified.

**Jobs store** `output/jobs-leads.json`: `{ jobs: { [id]: { id, verdict, reason
("employer · engagement · role:x · CC"), at, row?, raw } } }`. Verdicts: keep, recruiter,
fulltime, internship, off_topic, excluded_location, unclassified. `output/jobs-leads.v1.json`
holds the first (looser) run, used only to mark rows that later became weak.

### 6.2 Input file (`inputs/*.json`)
`service`, `keywords[]`, `locations[]`, `exclude_locations[]`, `queries[]` (exact phrases),
`leads[]` (pre-known leads; only `linkedin_url` required). Current: `inputs/meta-ads-buyers.json`
(exclusions IN/PK/BD/LK, ~70 queries in freelancer / agency / buyer-only / situation /
agency-partner groups).

### 6.3 Gate output schema (`gate.ts`)
is_english, relevance_score, author_role (buyer/hiring_company/job_board_or_recruiter/
seller/job_seeker/other), signal (ask/hiring/pain/none), provider_sought (agency/
freelancer/either/employee/none), is_buyer, self_promo, fulltime_job, matched_phrase,
buyer_score, need, engagement, urgency, company, author_country, post_country, reason,
**checks** {wants_outside_help 4, decision_maker 3, own_business 2, paid_engagement 2,
specific_problem 2, budget_or_timing 2, invites_contact 2, asks_for_proof 1,
service_match 1}, lead_type, evidence, first_dm.

### 6.4 External APIs
| Service | Endpoint / actor | Auth | Notes |
|---|---|---|---|
| Apify post search | `harvestapi~linkedin-post-search` run-sync | Bearer `APIFY_TOKEN` | inputs searchQueries, maxPosts, postedLimit (24h/week/month), sortBy date, profileScraperMode main. Quoted phrase works alone; quoted + place group → 0; NOT ignored; `authorKeywords` → 0. Free-plan cap returns 200 + error object |
| Apify profile posts | `harvestapi~linkedin-profile-posts` | same | 2 posts/person, skip reposts |
| Apify index | `sandhive~linkedin-posts-parser` | same | `country` filter; geo `www` = US |
| Apify jobs | `curious_coder~linkedin-jobs-scraper` (async run + poll + dataset) | same | public search URLs with `f_JT=C,P,T`, `f_TPR=r86400/r604800`, `geoId`; LinkedIn may ignore f_JT |
| Apify jobs alt | `harvestapi~linkedin-job-search` | same | **needs "full permission" approval in Apify console**; not used |
| Apify limits | `GET /v2/users/me/limits` | same | monthly cap check |
| Anthropic | Messages `parse` with zod output | `ANTHROPIC_API_KEY` | models `claude-sonnet-5-5` (planner), `claude-haiku-5-5` (gate, jobs); price table in `llm.ts` |
| BetterContact | `POST /api/v2/async`, `GET /api/v2/async/{id}` | `X-API-Key` | email 1 credit, phone 10; catch-alls free; NOT idempotent |
| FullEnrich | `POST /api/v2/contact/enrich/bulk`, `GET …/{id}` | Bearer | 400 "in_progress" = not ready; only mobiles billed |
| Twilio Lookup v2 | `GET /v2/PhoneNumbers/{e164}?Fields=line_type_intelligence` | Basic SID:token | $0.008 |
| Google Apps Script | POST `{action: upsert/log, secret, sheet, key, headers, rows, keepIfSet, clearHighlight}` | shared secret (TOFU) | returns `{ok, added, updated, firstNewRow, lastNewRow, totalRows}`; LockService serialises |

---

## 7. Technical decisions and reasoning

| Decision | Why | Date |
|---|---|---|
| TypeScript on Node 24, not bash (the old tool) | Production goal; testable; Node available at `~/.local/node` | 31 Oct |
| **Field-level** state machine; a record closes only when verified or every source is terminal | The old tool skipped whole records when one stage failed | 31 Oct 08:33 |
| Free sources in parallel, paid sources **sequential** (waterfall) | Paid sources in parallel bill twice for the same contact; BetterContact already waterfalls 15–20 providers internally | 31 Oct |
| Stop only on verified + own + score ≥75; company inbox/landline is kept but the hunt continues | "Found something" ≠ "found the person" | 31 Oct |
| Bounded retry: 3 attempts per source; timeout/network 1→10 min, 429 Retry-After or 5 min, 5xx 5→30 min; 4xx/auth never; polls +2/+15/+60 min; lead time budget 3 h; $0.60/lead; breaker 5 errors/10 min → 30 min pause; no requeue | Harish: "not infinitely, optimal retry" | 31 Oct 08:36 |
| Plan A (phone for all) vs **Plan B (phone only for score ≥70)** as `PHONE_POLICY` | Phone = 10 credits; B halves enrichment cost (live pricing 31 Oct: A ≈ $32/day, B ≈ $17/day for 100 leads) | 31 Oct |
| BetterContact **Pro** ($0.049/credit), FullEnrich as fallback | Starter lacks catch-all and phone verification | 31 Oct |
| **Excel only, no DB, no cloud sheet** | Harish's explicit choice | 31 Oct 10:05–10:29 |
| Later, **Google Sheet as a mirror** (Excel stays the store) | Harish wanted to read/share in his own sheet | 2 Nov |
| Apps Script secret pinned on first use (TOFU) | Pasting a secret-filled script failed repeatedly, and printing the secret was blocked; TOFU lets him paste a secret-free script | 2 Nov |
| Qualify posts first (cheap), enrich only kept leads | First live run bought posts but produced no leads | 31 Oct 12:09 |
| Location = author profile votes, not words in the post | "our Dubai clients" from Lahore is not a Dubai lead | 31 Oct 12:50 |
| No word-based seller filter (31 Oct) → later a **narrow** prefilter with a buyer-ask escape (3 Nov) | The broad filter killed real job posts ("we offer a competitive salary"); the narrow one was proven on 1,026 posts | 31 Oct / 3 Nov |
| AI answers yes/no; **code** adds points | Same input → same score; the reason is visible | 3 Nov |
| Exact quoted phrases per query for the global search | 2 Nov test: 10/10 posts contained the phrase; unquoted planner sets were noisy | 2–3 Nov |
| Exclude-list (IN/PK/BD/LK) instead of a target list | Harish wants anywhere else | 2 Nov |
| `HIRING_LEADS=off` | Harish: no hiring companies / recruiters | 2 Nov |
| Agency-partnership leads kept, but in their own tab | A different sale (white-label) | 3 Nov |
| LinkedIn Jobs (contract/freelance) as a second source | Posts cap out at ≈0.5 qualified lead/day; jobs gave ≈13/day | 3 Nov |
| Jobs fetch one market at a time, async runs | Parallel runs ABORTED; run-sync's 5-min limit left an orphan run that cost $2.49 | 3 Nov |
| Dropped items are shown, not hidden ("Dropped Because", Filtered Out tab) | Harish wants to judge the filter himself | 12 Nov |
| Re-checked rows are **marked** "Weak - skip", never deleted from the sheet | No deletions without consent | 3 Nov |

---

## 8. Problems encountered and their solutions

| Date | Problem | Solution |
|---|---|---|
| 31 Oct | Posts bought, Leads tab empty | Qualify first, then enrich; 8-column Leads view |
| 31 Oct | Quoted phrase + place group → 0 posts; OR-groups → 0 | Unquoted keyword sets + optional place group (planner); later quoted single phrases for global |
| 31 Oct | Only ~3% of location-free results were UAE authors | Place-bound first + sandhive country index |
| 31 Oct | sandhive geo `www` read as a country → 43 US posts rejected | `indexGeo('www') = 'US'`, `--rejudge-only` |
| 31 Oct | "ran 0 of 22 queries" wrong budget message | Fixed |
| 31 Oct | Kreditsolve teaser post kept | Stricter relevance/role judging |
| 31 Oct | Website footer emails from the web designer (info@weblegrafik.com) | `ownSiteEmail()` keeps only the site's own domain |
| 31 Oct | A company email was found but its domain never used | `learnDomains()` |
| 31 Oct | Twilio key exposed in a screenshot | Rotated; rule: keys only in .env |
| 2 Nov | Apps Script deploy loop: truncated paste ("Unexpected end of input"), placeholder secret → "bad secret", 401 (access not "Anyone"), Library URL instead of `/exec`, doubled `var SECRET = var SECRET`, "SECRET is not defined" | Final: TOFU `checkSecret`, script pasted secret-free; wrong secrets verified rejected |
| 2 Nov | Printing the secret-filled script blocked by the auto-mode classifier | Opened the file in VS Code; then TOFU |
| 2 Nov | Sync crash "Cannot read properties of null (reading 'slice')" | Null-safe post fields |
| 2 Nov | Bad-secret retries were slow | Break immediately on "bad secret" |
| 2 Nov | Perl replacement interpolated `${…}` and mangled a log line; perl brace errors in multi-file edits | Use the Edit tool for TypeScript edits |
| 2 Nov | Stale `.lock` on the global workbook | Removed after a crash (lock >6 h auto-cleans) |
| 2 Nov | Google Drive MCP returned "Bulk Contacts" when looking for the sheet | It **is** the leadengine sheet (confirmed 3 Nov by modified time) |
| 2 Nov | Global run: 50% South Asian authors, sellers, recruiters | Exclusions, prefilter, checklist, quoted buyer phrases |
| 3 Nov | 24/38 phrases return 0 posts in 24 h | Week/month windows for backfill; daily runs use 24 h |
| 3 Nov | "media buyer" alone pulls affiliate-network noise (Nutra, ACA calls) | Prefer "meta ads …" phrases; the AI drops the rest |
| 3 Nov | Situation phrases ("launching our new brand", "clicks but no sales") = pure noise | Removed from queries |
| 3 Nov | harvestapi job actor needs full-permission approval | Switched to curious_coder |
| 3 Nov | Jobs run-sync 300 s timeout; orphan run billed $2.49; parallel runs ABORTED | Async start + poll, one market at a time |
| 3 Nov | Loose jobs judge kept creative/copy/maintenance roles | `primary_role` enum, "Fit" Strong/Possible, re-mark old rows |
| 3 Nov | Apify monthly cap ($19) hit | Needs Harish to raise the limit (still open) |
| 3 Nov / 12 Nov | Installing the launchd job blocked ("Unauthorized Persistence") | Harish runs one command himself |
| 12 Nov | Heredoc command flagged by a safety check | Write files with the Write tool |

---

## 9. Known bugs and unresolved issues

1. **Nothing is scheduled and Apify is capped.** The plist is not installed; Apify shows
   $20.28 used of a $19 monthly limit (checked 12 Nov). No run can start.
2. **Not a git repository.** No history or backup.
3. **South-Asia leakage:** with only exclusions set, an author with no location signal is
   kept. Also, AI placement mistakes happen. Seen: Monik Puri (Nepal author wanting an
   agency **in India**) and Subhashree Das (Indian company placed as US). Harish was asked
   whether to remove them: **no answer yet.**
4. **Jobs duplicates by company** (e.g. bwise Media ×3, MM Coaching ×2). No company-level dedupe.
5. **Jobs leads are outside the engine:** no enrichment, no Spend tab, no daily cap.
6. **`jobs-run` re-sends 15 "Weak - skip" rows every run** (harmless noise).
7. **Every sheet sync re-sends all posts** (2,000+ rows, 250 per request), and Apps Script
   reads whole tabs. This will reach Apps Script's 6-minute limit as data grows.
8. **XlsxStore rewrites the whole workbook on every save**, including many checkpoint saves per run. This slows down as data grows.
9. **Hard-coded machine paths:** plist `/Users/hari/...`, `~/.local/node`, `$HOME/leadengine`.
10. **Dead or stale config:** `MIN_BUYER_SCORE` is unused; README lacks the jobs pipeline,
    `daily.sh`, the filtered-out tabs, Agency Partnership and `apify-usage`.
11. **The planner (Sonnet) still runs** when `queries` are given (small waste).
12. **Cost constants are estimates** (`APIFY_USD_PER_POST=0.004`, the price table).
13. **Old secret-filled `output/sheet-webapp.gs`** is still on disk. Delete it only with Harish's OK.
14. **Google Sheet Leads tab column order:** Status and the new columns sit after "Lead Key" (appended).
15. **Open question since 31 Oct:** what "Last LinkedIn Post Link" should mean. Option 1
    (default): rename to "Author's Latest Post (any topic)". Not changed yet.
16. **The Dubai workbook `looking-for-a-marketing-agency_dubai_7f12fb83.xlsx` is missing**
    from `output/` (noticed 2 Nov, cause unknown, Claude ran no delete). A Google-Sheet copy
    of the other Dubai workbook (`…_dubai_2f40aeda`) exists in Harish's Drive (created 31 Oct).
17. **Prefilter regexes are English-only**; ~⅓ of jobs are pt/fr/de/es.
18. **No AI-quality evaluation set.** Harish's "Oct .docx" (real client posts, cited by
    the ChatGPT PDF) was never found on disk.
19. **No alerting.** A failed daily run is silent.
20. `scripts/` is neither type-checked nor tested.

---

## 10. Planned but not implemented

| Item | Origin | Notes |
|---|---|---|
| Install the daily run (launchd 9:30) | 3 / 12 Nov | Harish runs the `cp … && launchctl bootstrap …` line |
| WhatsApp alerts via CallMeBot (Hot lead + 9:45 summary) | 12 Nov | Harish: get API key, put `WHATSAPP_PHONE` and `CALLMEBOT_APIKEY` in .env |
| "Today" tab (posts + jobs merged, deduped, Hot first) | 12 Nov | suggested first |
| Funnel Status stages + weekly report (leads → connection → accepted → DM → replied → call → proposal → client) | 12 Nov | stage words are on the playbook page |
| Learning loop: read Status/"Good" back from the sheet weekly, tune phrases/countries/thresholds, add "Good" examples to the prompt | 12 Nov | needs an Apps Script `read` action and ~100 statuses |
| Decision-maker lookup for jobs without a poster | 12 Nov | |
| Meta Ad Library check (is the company running ads?) for points + day-3 message | 12 Nov | Meta Ads MCP has `ads_library_search` |
| Company size filter (2–200 employees) | 12 Nov | curious_coder `scrapeCompany` option |
| Freshness ranking; staffing-firm blocklist; test set from team outcomes | 12 Nov | |
| 3-message DM sequence (day 0/1/3) | 12 Nov | |
| 50/day plan: add Google/TikTok/PPC services, non-English phrases, hiring-signal small companies (opt-in), more agency partnership | 12 Nov | **Harish has not decided** these 4 questions |
| Plan A1–A7 leftovers: A3 headline filter, A7 auto-drop of phrases | 2 Nov | scorecard exists, auto-drop not built |
| Plan B (Serper `site:linkedin.com/posts`, Reddit) | 2 Nov | on hold; Reddit later dropped by "LinkedIn only" |
| Cloud server so runs happen when the Mac sleeps (~$5/mo) | 12 Nov | optional |
| Enrich Hot/Strong leads (cost ~$0.3–0.6/lead) | 3–12 Nov | needs Harish's yes |
| LLM council with GPT via OpenRouter | 2 Nov | needs an OpenRouter key; not pursued |

---

## 11. Harish's instructions and preferences (follow these)

- **Language:** replies in **Hinglish** (Roman script), short. Anything that ships
  (documents, pages, messages to clients) in **English**. He often writes in Devanagari via
  dictation; voice-to-text mishears names ("स्मैक" was "Mac", "sone" = "done").
- **Secrets:** never ask for keys in chat or screenshots; keys only in `~/leadengine/.env`
  (chmod 600); verify presence without printing values; rotate any key that was exposed.
  The auto-mode classifier blocks scanning .env files for other keys: don't try.
- **Do not delete data** (workbooks, sheet rows, output files) without asking. Mark instead of delete.
- **Ask before spending real money on new things** (enrichment, plan upgrades). Small
  discovery runs inside an agreed direction have been accepted.
- **Don't commit or push unless asked** (not a repo anyway).
- He wants **numbers from real runs, not guesses**. Label estimates as estimates.
- He wants to **see what was filtered out**, with plain reasons.
- **LinkedIn only**, DM-based outreach. No Upwork, no Slack.
- Target: **anywhere except India, Pakistan, Bangladesh, Sri Lanka**; Meta ads
  freelancer/agency buyers; no sellers, recruiters, or full-time in-house hiring.
- Leads tab keeps the 8 business columns first (31 Oct); extra columns go after them.
- He shares work with his team: **team-facing material must be simple English**, and the
  team writes **Status** in the sheet (the system never overwrites it).
- He likes structured replies: tables, "what changed / what's next / what I need from you".

---

## 12. Milestones

| Date | Milestone | Tests |
|---|---|---|
| 31 Oct | leadengine built; enrichment engine + discovery + Excel store; first UAE leads (~11 from ~600 posts); US run 0 leads | 48 |
| 2 Nov | Google Sheet mirror live; global exclusion search; quality root-cause analysis; brief for other AIs (Claude Doc https://claude.ai/artifact/1nE37DaoYydE4nXZh9ALpa, `~/Desktop/LinkedIn Lead Engine - Project Brief.docx`) | 53 |
| 3 Nov | Buyer-intent rework (prefilter + checklist + tiers + First DM); 17 post leads; LinkedIn Jobs pilot 90 leads/week | 57 |
| 12 Nov | Filtered-out visibility; daily script ready; team playbook page | 57 |
| 25 Nov | Migration analysis + this knowledge base | 57 (all pass, tsc clean) |

---

## 13. Latest progress (as of 25 Nov 2026)

- Code is stable: **57/57 tests pass, `tsc` clean** (25 Nov).
- Data: 17 post leads (sheet Leads + Agency Partnership tabs), 93 jobs leads ("Jobs - Freelance &
  Contract"), 520 filtered-out jobs, ~2,050 judged posts with "Dropped Because".
- Forecast from real data: **≈12 leads/day** (Freelancer ≈10, Agency ≈2/week, Agency
  Partnership ≈2/day), ≈7 Strong/Hot; ≈$2/day.
- **Blocked on Harish:** (1) raise the Apify monthly limit (to ≈$80), (2) install the daily
  launchd job, (3) CallMeBot key for WhatsApp.
- Harish is **migrating to another computer**. Analysis only so far; no code changed on 25 Nov.

**Key places**
- Google Sheet "Bulk Contacts": https://docs.google.com/spreadsheets/d/1f8cZXFUzwHWZr6_aFLTsH_vcHqGu_FR8w_FuINrpy8Y/edit
- Team playbook (comments on): https://claude.ai/artifact/JQBRGg6do2Pxdvs7pLKWey
- ChatGPT research PDF: `~/Downloads/Chat GPT.pdf`
- Run logs: `output/run-*.log`, `output/daily-*.log`

---

## 14. Exact next steps

### A. Migration (do in this order)
1. On the old Mac, copy **the whole `~/leadengine` folder including `output/` and `.env`**
   (output = all lead data + `jobs-leads.json`). Exclude `node_modules/` (reinstall).
   Transfer `.env` privately (not by chat or email).
2. On the new Mac: install **Node 24** (this Mac used a tarball at `~/.local/node`; see
   MEM `mac-node-install.md`), then `npm ci` in the project.
3. Run `npm test` (expect 57 pass) and `npx tsc`.
4. If the user name or path is not `/Users/hari/leadengine`, edit
   `scripts/ops/com.harish.leadengine.daily.plist` paths. Keep the project **outside
   ~/Desktop, ~/Documents and ~/Downloads**: macOS TCC blocks launchd there (learned on leadmachine).
5. Sheet sync needs nothing new: `SHEET_WEBAPP_URL` + `SHEET_SECRET` from `.env` still
   work (the secret is pinned in the Apps Script). Test with `node src/cli.ts sync`.
6. `node scripts/ops/apify-usage.ts`: confirm the limit has been raised.
7. Install the daily job (Harish runs it himself):
   `bash ~/leadengine/scripts/ops/install-daily.sh` (updated 26 Nov: the plist is now a template)
8. Run `bash ~/leadengine/scripts/ops/daily.sh` once by hand and read `output/daily-<date>.log`.
9. Recommended: `git init` + a private remote (ask first), keeping `output/` and `.env` ignored.
10. Copy Claude memory (`~/.claude/projects/-Users-hari/memory/`) if the new machine should
    keep Claude's notes; the path key changes if the home folder name changes.

### B. Product work, in the order last agreed (12 Nov)
1. Confirm the daily run delivers 10–15 leads/day; report per source after 3 days.
2. Today tab + Status stages + weekly report.
3. WhatsApp alerts (after Harish adds the CallMeBot key).
4. Quality: company size, Ad Library check, decision-maker lookup for jobs, company-level dedupe.
5. After 2–3 weeks of Status data: the learning loop.
6. Housekeeping: README update for the jobs pipeline and tabs, remove `MIN_BUYER_SCORE`,
   skip the planner when `queries` are given, type-check `scripts/`, incremental sheet sync.

### C. Questions still waiting for Harish
- Remove Monik Puri and Subhashree Das (India-related)? 
- 50/day levers: add Google/TikTok/PPC? hiring-signal small companies? non-English leads? daily DM capacity?
- Enrich Hot/Strong leads (paid)?
- "Last LinkedIn Post Link" meaning (default option 1).
- Delete the old secret-filled `output/sheet-webapp.gs`?
- Where is "Oct .docx" (real client posts) for a test set?
