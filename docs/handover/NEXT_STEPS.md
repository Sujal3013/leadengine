# Next steps

Related: [CURRENT_STATUS.md](CURRENT_STATUS.md) · [MIGRATION_CHECKLIST.md](MIGRATION_CHECKLIST.md) ·
[SETUP_GUIDE.md](SETUP_GUIDE.md) · [FEATURE_STATUS.md](FEATURE_STATUS.md)

Priorities: **P0** = nothing works without it · **P1** = agreed with Harish (12 Nov) ·
**P2** = recommended engineering · **P3** = needs Harish's decision first.

## 1. P0 — get the daily run working (after migration)
| # | Task | Owner | How |
|---|---|---|---|
| 1 | Finish the move | Claude + Harish | [MIGRATION_CHECKLIST.md](MIGRATION_CHECKLIST.md) |
| 2 | Raise the Apify monthly limit (to ≈$80) | **Harish** | console.apify.com → Settings → Billing → Usage limits. Verify: `node scripts/ops/apify-usage.ts` |
| 3 | ~~Fix plist paths~~ Done 26 Nov: the plist is a `__DIR__` template filled by the installer | Claude | `scripts/ops/com.harish.leadengine.daily.plist` |
| 4 | Move the project out of `~/Desktop`, then install the 9:30 job | **Harish** (Claude is blocked) | `bash scripts/ops/install-daily.sh` (refuses Desktop/Documents/Downloads) |
| 5 | First manual run, read the log | Claude | `bash scripts/ops/daily.sh` → `output/daily-<date>.log`; check new rows in the sheet's Sync Log |
| 6 | After 3 days: report leads/day per source (posts vs jobs), Freelancer vs Agency, cost/day | Claude | `node scripts/analysis/scorecard.ts output/looking-for-a-meta-ads-freelan_any_91a557c2.xlsx` + `jq` on `output/jobs-leads.json` + `apify-usage` |

## 2. P1 — roadmap agreed / proposed on 12 Nov (order as proposed)
1. **"Today" tab** — one list of the day's new leads (posts + jobs), deduped by person/company, Hot first.
2. **Funnel stages in Status**: Found → Connection sent → Accepted → DM sent → Replied → Call → Proposal → Client (+ Not interested, No reply, Good). Already documented on the playbook page.
3. **Weekly report** from Status counts per source / phrase / country / tier.
4. **WhatsApp alerts** via CallMeBot: Hot lead instantly + 9:45 summary. Needs Harish to put `WHATSAPP_PHONE` and `CALLMEBOT_APIKEY` in `.env` (get the current CallMeBot number from callmebot.com; never take the key in chat).
5. **Quality**: company size (2–200 staff; `curious_coder` `scrapeCompany`), Meta Ad Library check (Meta Ads MCP `ads_library_search`) for points and the day-3 message, decision-maker lookup for jobs without a poster (~85%), freshness ranking, staffing-firm blocklist, company-level dedupe.
6. **3-message sequence** per lead (day 0 connection note, day 1 First DM, day 3 value follow-up).
7. **Learning loop** after ~100 Status values (2–3 weeks): add a `read` action to `src/sheet/sheet-webapp.gs` (Harish redeploys), read Status/"Good", tune phrases/countries/thresholds, use "Good" filtered-out rows as AI examples; weekly change report, big changes only with his OK.

## 3. P2 — engineering clean-up (recommended)
| Task | Where |
|---|---|
| `git init` + private remote (ask first); keep `output/`, `.env` ignored | repo |
| Fold jobs into the engine/store: spend rows, daily cap, dedupe vs post leads, optional enrichment | `src/jobs/run.ts` → `src/` |
| Type-check and test `scripts/` | `tsconfig.json` include, `test/` |
| Skip the planner when `queries` are given | `src/discovery/discover.ts` |
| Drop unknown-location authors when only exclusions are set (or flag them for review); fix B1 | `discover.ts` |
| Incremental sheet sync (only new/changed rows) | `src/sheet/gsheet.ts` |
| Remove `MIN_BUYER_SCORE`; update README (jobs, daily, tabs, apify-usage) | `src/config.ts`, `README.md`, `.env.example` |
| Alert on failed daily runs (WhatsApp or Mac notification) | `scripts/ops/daily.sh` |
| Non-English prefilter phrases | `src/discovery/intent.ts` |
| Delete the obsolete secret-filled `output/sheet-webapp.gs` (ask first) | `output/` |

## 4. P3 — waiting for Harish's decision
| Question | Default if no answer |
|---|---|
| Remove Monik Puri and Subhashree Das (India-related)? | Keep, don't contact |
| For 50/day: add Google Ads / TikTok / PPC services? | Meta only |
| For 50/day: hiring-signal small companies (≤50 staff) as an opt-in lead type? | Off |
| Non-English leads (pt/fr/de/es/ar) — can the team DM in those? | Keep, filter by Language column |
| Daily DM capacity (LinkedIn accounts, Sales Navigator)? | — (≈100–200 invites/week/account limit) |
| Enrich Hot/Strong leads (~$0.3–0.6 each)? | No enrichment |
| "Last LinkedIn Post Link" meaning (option 1 = rename to "Author's Latest Post (any topic)") | Option 1 when next touched |
| Provide "Oct .docx" (real client posts) as a test set | — |
| Agency Partnership leads: keep (current) or drop? | Keep |
| Recover the missing Dubai workbook? | — |

## 5. Recommended first session on the new machine
1. Read `CLAUDE.md`, then this file and `CURRENT_STATUS.md`.
2. Walk the [SETUP_GUIDE.md](SETUP_GUIDE.md) verification block (tests, tsc, `sync`, `apify-usage`).
3. If Apify is raised: `bash scripts/ops/daily.sh`, report the numbers in Hinglish with a table.
4. Ask Harish the P3 questions he hasn't answered, one short list.
5. Start P1 #1 (Today tab) only after the daily run is confirmed.
