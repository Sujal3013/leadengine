# Current status — 25 Nov 2026

Related: [NEXT_STEPS.md](NEXT_STEPS.md) · [FEATURE_STATUS.md](FEATURE_STATUS.md) ·
[MIGRATION_CHECKLIST.md](MIGRATION_CHECKLIST.md) · [CONVERSATION_HISTORY.md](CONVERSATION_HISTORY.md)

## 1. Application state

| Item | State |
|---|---|
| Code | Stable. `npm test` 57/57 pass, `npx tsc` clean (25 Nov). No code changed since 12 Nov |
| Git | **Not a git repository** (no history, no remote) |
| Last live discovery run | 3 Nov 2026 (posts month backfill; jobs week + UAE/Saudi) |
| Last sheet sync | 12 Nov 2026 (posts "Dropped Because" columns; 520 filtered-out jobs) |
| Daily automation | `scripts/ops/daily.sh` + plist **written, not installed, never ran** |
| Apify | **Monthly cap exceeded**: $20.28 used of $19 (checked 12 Nov). New runs fail until raised |
| `.env` | All keys present (APIFY, ANTHROPIC, BETTERCONTACT, FULLENRICH, TWILIO SID/TOKEN, SHEET_SECRET, SHEET_WEBAPP_URL). Values not checked against the services since 3 Nov. `MIN_INTENT_POINTS`, `AGENCY_LEADS`, `PREFILTER` are not in `.env` (defaults 5 / on / on apply) |
| Enrichment | Off for all runs since 2 Nov (`--no-enrich`); no email/phone on current leads |
| Current task | Machine migration: documentation done (`docs/KNOWLEDGE_BASE.md`, `CLAUDE.md`, `docs/handover/`) |

## 2. Data on disk (`output/`, git-ignored, contains personal data)

| File | What |
|---|---|
| `looking-for-a-meta-ads-freelan_any_91a557c2.xlsx` | **Current** search (`inputs/meta-ads-buyers.json`): 1,045 posts, 17 leads, 3 runs (verdicts 25 Nov: excluded_location 612, off_topic 274, self_promo 67, job_board 36, keep 17, not_english 17, hiring_off 8, not_buyer 7, pre_job 3, others 4) |
| `looking-for-a-meta-ads-freelan_any_7289949f.xlsx` | 2 Nov global v1 (`inputs/archive/meta-ads-global.json`): 445 posts, 15 keep |
| `looking-for-a-digital-marketin_usa_06700b88.xlsx` | 31 Oct US run: 588 posts, 1 lead |
| `jobs-leads.json` (~6 MB) | Jobs judged (with raw job JSON): 93 keep |
| `jobs-leads.v1.json` | First looser jobs run (used to mark weak rows) |
| `jobs-probe.json` | Probe output (raw jobs) |
| `run-*.log` | Logs of 2–3 Nov runs |
| `sheet-webapp.gs` | **Old copy with the sheet secret inside** — obsolete; delete only with Harish's OK |

Missing from `output/` (cause unknown; no delete command was run by Claude):
- `looking-for-a-marketing-agency_dubai_7f12fb83.xlsx` (Dubai, ~10 leads; from an earlier version of `inputs/archive/marketing-agency-uae.json`) — noticed 2 Nov.
- `looking-for-a-marketing-agency_dubai_2f40aeda.xlsx` (the signature of today's `inputs/archive/marketing-agency-uae.json`; 1 lead) — a Google-Sheet copy with that name exists in Harish's Drive (created 31 Oct).
They were already gone when the Google Sheet sync was first run (2 Nov: only the USA workbook was synced), so their leads are **not** in the sheet's Leads tab. Only the Drive copy of `2f40aeda` remains.

## 3. Google Sheet "Bulk Contacts"
https://docs.google.com/spreadsheets/d/1f8cZXFUzwHWZr6_aFLTsH_vcHqGu_FR8w_FuINrpy8Y/edit

| Tab | Content (last known) |
|---|---|
| Leads | Post leads (incl. old UAE/US rows); new ones rows 19–28; Status + Tier… appended after "Lead Key" |
| Agency Partnership | Agency-partner post leads (Badr Tahin, Maruf Hossain…) |
| Posts | ~2,050 judged posts with Verdict, Dropped Because, Status |
| Jobs - Freelance & Contract | 113 rows = 93 current keeps + 15 marked "Weak - skip (…)" + **5 rows from the first, looser run (3 Nov) that the stricter judge never re-checked** (their ids are keeps in `output/jobs-leads.v1.json` but absent from `jobs-leads.json`; Fit column empty). Treat those 5 as unreviewed |
| Jobs - Filtered Out | 520 dropped jobs |
| Review - Wrong Location (USA) | 35 rows from 2 Nov |
| Sync Log | One line per sync |

## 4. Completed work (summary — details in FEATURE_STATUS.md)
- Discovery with planner, quoted phrases, location voting, exclusions, prefilter, AI gate,
  9-point checklist, tiers, lead types, First DM, "Looking For".
- Enrichment engine (built, tested, used live 31 Oct).
- Excel store + Google Sheet mirror with team Status columns.
- LinkedIn Jobs pipeline with Filtered-Out tab.
- Measurement scripts; daily script; team playbook page
  (https://claude.ai/artifact/JQBRGg6do2Pxdvs7pLKWey).

### Results so far (measured)
- 17 post leads: 3 hot (Kate Kavtaradze UAE 15, Karen Azatyan AM 15, Muzammal Shaikh AE 12), the rest strong/review.
- 93 job leads (56 Strong) from one week + UAE/Saudi.
- Forecast ≈12 leads/day, ≈7 Hot/Strong, ≈$2/day (estimate).

## 4b. Update 26 Nov 2026 (new Mac, code fixes)
- Tests 60/60, `tsc` clean, now including `scripts/`.
- B2 fixed for new jobs (`repeat_company` verdict, `src/jobs/rules.ts`); the 10 duplicate rows already in the sheet are untouched.
- B3 + B8 fixed: re-check marks are sent once (`marks` in `jobs-leads.json`); the 5 first-run rows get "Unreviewed - check by hand" on the next `jobs-run` (no raw job was saved for them, so they cannot be re-judged).
- B5 fixed (`MIN_BUYER_SCORE` removed; the line left in `.env` is ignored).
- B6 is not a real cost: the plan is saved in the workbook, so Sonnet runs once per new workbook only.
- B1 measured: 1 of 17 keeps had no location (Nimbica, company page). Monik Puri (NP) and Subhashree Das (US profile) have real profile locations: keep/drop is Harish's call, not a code bug.
- `daily.sh` finds its folder and Node, skips paid steps when Apify is capped, notifies on failure. `install-daily.sh` installs launchd and refuses Desktop/Documents/Downloads. Verified 26 Nov: daily.sh ran, saw the cap ($20.29/$19), skipped posts + jobs.

## 4c. Restructure 26 Nov 2026 (no behaviour change)
- Folders: `src/{discovery,jobs,storage,sheet,enrichment,shared}`, `scripts/{ops,analysis}`,
  `inputs/{examples,archive}`, `docs/{handover,reference}` (+ `docs/KNOWLEDGE_BASE.md`).
  `Project-Handover/` is now `docs/handover/`; `lib/sheet-webapp.gs` is `src/sheet/sheet-webapp.gs`;
  `scripts/jobs-run.ts` is `src/jobs/run.ts`; `src/jobs.ts` is `src/jobs/rules.ts`.
- `.env.example` created (it was referenced but missing). `.gitignore` adds `*.lock`, `.DS_Store`.
- npm shortcuts: `search`, `jobs`, `sync`, `usage`, `daily`, `scorecard`.
- The root `MIGRATION_CHECKLIST.md` was a byte-identical copy of the one here; moved to a backup, not deleted.
- Verified: 60/60 tests, `tsc` clean, both shell scripts parse, filled plist lints, `cli list` and `scorecard` work.
- Paths in older docs (history, decisions) were updated by a script; the team-playbook HTML is a snapshot and was left as it was.

## 4d. Free contact finding, 27 Nov 2026
- Measured first: every run since 2 Nov used `--no-enrich`, so the 32 post leads had 0 contact attempts.
  Free sources alone on the 17 current leads: 4 emails (one a Calendly address), 0 phones; 15 of 17 had a company name but no website.
- Built: link-in-bio/booking/social hosts never count as a company site (`isLinkService`, `src/shared/extract.ts`);
  the `website` source finds a site from the company name (`domainGuesses`/`findCompanySite`, `src/enrichment/sources/website.ts`,
  homepage must show the name, not parked) and saves it as `company_domain`; an `empty` free source runs once more when its input
  changes; `ENRICH_PAID=off` (free only) and `ENRICH_PAID_TIERS` (default hot,strong); jobs rows get "Email (in job post)".
  `daily.sh` now runs free enrichment (`ENRICH_PAID=off`) instead of `--no-enrich`.
- Measured after (copy of the workbook, $0): emails for 7 of 17 leads, phones for 3; domains for 10 leads. Caveats: a guessed
  domain is unverified (White Bridge → whitebridge.com may be another company); Transline Technologies (US on LinkedIn) shows
  only Indian phone numbers on its site.
- Tests 67/67 (new `test/contacts.test.ts`), `tsc` clean.

## 4f. Discovery changes, 29 Nov 2026 (code only; no live run yet: Apify $4.08 of $5)
- `PROFILE_FETCH=after_gate` (default): posts fetched in "short" mode, AI first, then one batch of
  profile/company lookups for the posts that pass (`apifyProfiles`, `src/discovery/apify.ts`); location decided after.
  Failed lookups → `needs_profile`, retried every run. Verified on Apify for $0.02: short mode gives headline and website
  but no location; the profile actor gives `location.countryCode`, about, experience; the company actor gives locations,
  website, phone, employee count. Rollback: `PROFILE_FETCH=with_post`.
- `GATE_SECOND_OPINION=on`: second reading for deciding posts, third on disagreement, majority wins.
- `other_platform` verdict (gate field `other_platform_only`); "Meta ads match" check worded strictly.
- `ClaudeLlm.json` asks once more when the answer does not parse against the schema.
- `QUERY_YIELD` (default off, product owner to decide): posts per phrase follow results.
- Jobs search settings (keywords, markets, per keyword) and the excluded countries now come from the input file
  (`jobs` block, `--input=`), same values as before; workbook signature unchanged (91a557c2).
- Tests 74/74 (new `test/discovery-cost.test.ts`), `tsc` clean.
- Not in the code any more: the 29 Nov jobs changes (stricter judge, free pre-check, save after fetch) and section 4e of
  this file. `src/jobs/rules.ts`, `src/jobs/run.ts`, `test/jobs.test.ts` and this file were restored to their 27 Nov
  state at 12:04:05 on 29 Nov. Waiting for Harish to say whether to re-apply them.

## 4g. Owner's rules, 3 Dec 2026 (code; no live run yet)
- Requirements: leads at most 1 week old; tips/influencer posts and big companies' salaried (incl. contract) hires are not
  leads; no excluded countries; "Keep" first, then "Job_board"; Apify at most $2 per complete run.
- Found in the data: all 17 leads were 30–58 days old; job_board posts skipped the location check (2 IN, 1 PK kept as
  job_board); "agency in India" from a Nepal profile was kept.
- Built: `LEAD_MAX_AGE_DAYS=7` (`too_old` before the AI; Excel "Leads" = last 7 days, older in new tab "Older Leads");
  gate fields `post_kind`, `large_company`, `employment_contract` → verdicts `tips_post`, `mnc_salaried`; job boards are
  secondary leads (`JOB_BOARD_LEADS=on`, verdict `job_board` only after the location check, Priority "2 - Job board",
  sheet tab "Job Board Leads"); `post_country` in an excluded country → `excluded_location`; columns "Priority" and
  "Post Age (days)"; `RunBudget` (`src/shared/budget.ts`, `APIFY_RUN_BUDGET_USD=2`, shared by daily.sh steps through
  `APIFY_RUN_BUDGET_FILE`; jobs per keyword shrink to fit; run cost from Apify's `usageTotalUsd`).
- The current workbook was re-saved ($0, no sync): Leads 0 rows, Older Leads 17. Old Posts rows keep their old verdicts
  (re-judging them would only mark them too_old).
- Tests 77/77, `tsc` clean.

## 4h. Owner's lead rules, round 2 (3 Dec 2026)
- First full run on the new rules: 13 buyer + 7 job board + 38 job leads (`output/leads-2026-12-03.xlsx`); Apify ≈$3.78
  against a $2 budget because finished jobs runs were never read or counted. Fixed: `src/shared/apify-run.ts` (start once,
  poll and page with retries, real `usageTotalUsd` even on failure), profile lookups in batches of 10 (free plan),
  `FETCH_CONCURRENCY` 3, `--from-datasets=` to read paid job datasets, `--no-fetch` to finish `needs_profile` posts.
- Provider must be in a place or speak another language than English/Hindi → `local_only` / `language_required`
  (posts: gate `local_provider_required`, `languages_required`; jobs: `local_only`, `languages_required`, job language;
  `OK_LANGUAGES=en,hi`). Measured on the 3 Dec leads: posts 20 → 13; jobs 38 → 11.
- Gambling or illegal business → `restricted_business` (gate/jobs `restricted_business`; jobs word rule `pre_restricted`
  on title/company; agencies listing gambling among clients dropped unless `GAMBLING_MIXED=keep`). Measured: all 3 gambling
  post leads and 6 gambling job leads caught; 10 clean job leads not touched.
- Legal high-risk sectors (forex/CFD/crypto/futures, nutra/COD) are `high_risk`, kept unless `HIGH_RISK=drop` (the AI first
  called a forex broker "gambling-adjacent").
- Time window 24 h: `DISCOVERY_POSTED_LIMIT=24h` (config default and `.env`), `LEAD_MAX_AGE_DAYS=1` (+6 h grace), full-run.sh
  defaults 24h / r86400.
- Freelance only, no jobs: gate/jobs `hire_type` (freelance_or_project, agency_or_partner, employee_permanent,
  employee_contract, unclear). Posts: employee hiring → `permanent_job` (with `HIRING_LEADS=off`); recruiter/job page posts
  kept only when clearly freelance or agency. Jobs: only freelance/contractor/agency jobs are kept. 10 freelance phrases
  added to `inputs/meta-ads-buyers.json` (79 phrases; signature unchanged).
- All rules on the 3 Dec leads (AI re-read, read-only): posts 20 → 9; jobs 38 → 13.
- Tests 86/86. The Excel/Sheet of 3 Dec still show the leads these rules drop (not re-applied yet).

## 5. Known bugs

| # | Bug | Where | Severity |
|---|---|---|---|
| B1 | Authors with **no location** are kept when only exclusions are set; AI mis-placement. Seen: Monik Puri (Nepal, wants an agency in India), Subhashree Das (Indian company placed as US) | `src/discovery/discover.ts` verdict chain (`plan.targets.length === 0 && author.match === null ? 'keep'`) | Medium |
| B2 | Same company appears several times in jobs (bwise Media ×3, MM Coaching ×2) | `src/jobs/run.ts` | Low |
| B3 | `jobs-run` re-sends the same 15 "Weak - skip" rows every run | `src/jobs/run.ts` `dropped` block | Cosmetic |
| B4 | Sheet Leads tab: Status and new columns sit after "Lead Key" | Apps Script appends unknown headers | Cosmetic |
| B5 | `MIN_BUYER_SCORE` is read but unused | `src/config.ts` | Cosmetic |
| B6 | Planner (Sonnet) runs even when `queries` are given | `discover.ts` | Small cost |
| B7 | Prefilter regexes English-only | `src/discovery/intent.ts` | Medium for non-English jobs |
| B8 | 5 jobs rows from the first looser judge (3 Nov) were never re-judged, so they sit in the leads tab without a Fit value | `src/jobs/run.ts` (`before` only marks ids the new state judged) | Low — fix: rejudge those 5 ids or mark them |

### Not verified (state could not be confirmed from this machine)
- That the Apps Script deployed in the Google Sheet is identical to `src/sheet/sheet-webapp.gs` (it was the trust-on-first-use version pasted on 2 Nov; Google side not re-read).
- That the API keys in `.env` are still valid (last successful calls: Apify/Anthropic 12 Nov sheet + 3 Nov runs; BetterContact/FullEnrich/Twilio last used 31 Oct).
- The current Apify monthly limit (last check 12 Nov: $20.28 / $19).
- Comments on the playbook page (never read).

## 6. Outstanding issues (not bugs, but blocking or risky)
1. Apify cap reached → nothing runs. (Harish)
2. launchd job not installed. (Harish)
3. No git / backup.
4. Jobs pipeline outside the engine: no Spend tab, no cap, no enrichment, no tests, not type-checked.
5. Whole-workbook rewrite on every save, and full re-sync of all posts each time: both slow down as data grows (Apps Script has a 6-minute limit).
6. Hard-coded paths: plist `/Users/hari/leadengine`, `$HOME/.local/node`.
7. README does not document the jobs pipeline, `daily.sh`, Filtered-Out tabs, Agency Partnership, `apify-usage.ts`.
8. No alerting on failed runs; no AI-quality evaluation set ("Oct .docx" never found).
9. "Last LinkedIn Post Link" meaning undecided since 31 Oct.
10. Open questions for Harish: see NEXT_STEPS.md §4.
