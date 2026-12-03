# Technical decisions

Related: [PROJECT_OVERVIEW.md](PROJECT_OVERVIEW.md) · [CONVERSATION_HISTORY.md](CONVERSATION_HISTORY.md) ·
[FEATURE_STATUS.md](FEATURE_STATUS.md)

Each decision gives what, why, when (session `270cad18`, date, UTC) and status. Decisions
marked **(user)** were Harish's call: do not reopen without him.

## 1. Platform and language
| Decision | Why | When | Status |
|---|---|---|---|
| TypeScript on Node 24, not bash like `~/leadmachine` | "Bring to production"; typed, testable. No Homebrew/Xcode CLT on the Mac, so Node was installed from the official tarball at `~/.local/node` (9 Oct 2026, for another project) | 31 Oct | Active |
| No build; Node runs `.ts` directly (`erasableSyntaxOnly`, `allowImportingTsExtensions`, `noEmit`) | No compile step to break; `tsc` only type-checks | 31 Oct | Active |
| Few dependencies: `@anthropic-ai/sdk`, `exceljs`, `libphonenumber-js`, `zod` | Small surface | 31 Oct | Active |

## 2. Enrichment design (31 Oct 08:33–08:36)
| Decision | Why |
|---|---|
| Track state per **field** (email, phone), not per stage | The old tool's `s_profile='failed'` blocked posts and website for the whole record |
| Each source independent; a missing input → `no_input`, rerun when another source supplies it (e.g. a domain) | No chain of failure |
| Free sources in parallel; **paid sources one at a time** (BetterContact → FullEnrich) | Paid in parallel = paying twice for the same contact; BetterContact already waterfalls 15–20 providers |
| "Found something" ≠ stop. Stop only on verified + own (not company inbox) + score ≥ 75 (`doneScore`) | An info@ inbox or switchboard is not the person |
| Every candidate stored; best chosen by `score.ts` `score()` (owner self +40 / unknown +25 / company +10, verified +35, 2+ sources agree +20; phone: same country as lead +15, mobile +10, landline −15; email: company inbox −15; value shared by ≥3 leads −35; clamped 0–99) | Best of all sources, auditable |
| Retry (user: "optimal retry, not infinite"): max 3 attempts per source; timeout/network 1 → 10 min; 429 Retry-After or 5 min; 5xx 5 → 30 min; 4xx/auth never; async polls at +2, +15, +60 min; no requeue | Bounded time and money |
| Uncertain failures of billable submits are **never** retried (`idempotent: false` → `uncertain`) | BetterContact says resubmits bill again |
| Caps: $0.60 per lead, $35 per day (UTC), 3 h per lead; circuit breaker 5 errors/10 min → 30 min | One bad lead or provider can't eat the budget |
| Checkpoint save right after each paid submit/poll | A crash must not resubmit (re-bill) or lose paid results |

## 3. Plan A / Plan B (user, 31 Oct)
- `PHONE_POLICY=all` = Plan A (phone lookups for every lead); `PHONE_POLICY=high_score`
  = **Plan B** (phone only for `score ≥ HIGH_SCORE`, 70). `.env` uses Plan B.
- Live pricing (31 Oct): Apify ~$1.5–2 per 1k posts (code assumes $0.004/post); BetterContact
  **Pro** $49/1,000 credits = $0.049 (email 1 credit, mobile 10; Starter lacks catch-all
  and phone verification); FullEnrich ~$0.048–0.058/credit; Twilio $0.008/lookup; Haiku
  $0.10/$0.50 per M tokens, Sonnet $2/$10.
- Budget for 100 leads/day: A ≈ $32/day, B ≈ $17/day, Hybrid ≈ $11/day, Ultra-low ≈ $4/day.
  Hybrid (Reacher, Google Places, Serper, Hetzner) was never built.

## 4. Storage (user)
| Decision | Why | When |
|---|---|---|
| **No database.** A Supabase/PGlite design was drafted and removed | Harish: "I will not be using any database" | 31 Oct 10:05 |
| **Local Excel** in `output/`, one workbook per search; same criteria append, new criteria → new file; identity = sha256 of normalised service + keywords + locations (+ exclude). `queries`/`leads` excluded so phrases can change | Harish: local, appending, per-input files | 31 Oct 10:19–10:29; exclude added 2 Nov; queries 3 Nov |
| Columns matched by header name; user columns/rows survive; atomic temp+rename save; refuse save while open in Excel | People edit these files | 31 Oct |
| Leads tab = 8 business columns, newest post first; engine state in hidden-ish tabs | Harish's column list | 31 Oct 12:09 |
| Later: **Google Sheet as a mirror**, Excel stays the store | Harish wants to read/share in his sheet | 2 Nov |

## 5. Discovery
| Decision | Why | When |
|---|---|---|
| Qualify posts first, enrich only kept leads | First live run bought posts but made no leads | 31 Oct 12:09 |
| Industry synonyms via an LLM planner, both freelancer and agency terms, interleaved | Buyers say "media buyer", "paid social specialist", "Meta ads agency"… | 31 Oct 12:50–13:19 |
| Unquoted short keyword sets (+ place group) for planner queries | Measured: quoted phrase + place → 0; OR-groups → 0 | 31 Oct |
| Balanced mix: 12 place-bound + 6 location-free + sandhive index **(user)** | Most target-country leads per dollar | 31 Oct |
| Location from the **author** (weighted signals), work place as fallback; "our Dubai clients" from Lahore is not Dubai | Harish: profile location, not words | 31 Oct |
| Hiring and pain signals, switchable | US run had no "ask" posts | 31 Oct 13:50 |
| Global = **exclusion list** (IN, PK, BD, LK) **(user)** | Anywhere else is fine | 2 Nov 12:33 |
| `HIRING_LEADS=off` **(user)** | No hiring companies/recruiters | 2 Nov 12:36 |
| Exact **quoted** single phrases for the global search (`queries` in input) | Test: 10/10 contained the phrase; unquoted was noisy | 2–3 Nov |
| No broad word seller filter (31 Oct) → narrow `prefilter()` with a buyer-ask escape (3 Nov) | Broad filter killed "we offer a competitive salary" jobs; narrow one: 0 false drops on 1,026 | 31 Oct / 3 Nov |
| AI answers yes/no checklist; **code** adds points (from ChatGPT research PDF) | Deterministic, explainable scores | 3 Nov |
| Tiers hot 12+ / strong 8–11 / review 5–7 / drop < `MIN_INTENT_POINTS` (5) | Same model as the research | 3 Nov |
| Agency-partnership leads kept in their own tab (`AGENCY_LEADS=on`) | Different sale: white-label | 3 Nov |
| Situation phrases ("launching our new brand", "clicks but no sales") removed | Measured: pure noise | 3 Nov |
| Bare "media buyer" de-emphasised | Pulls affiliate-network posts (Nutra, ACA) | 3 Nov |
| **LinkedIn only; no Upwork** **(user)** | They don't bid; DM works | 3 Nov |

## 6. Google Sheet sync
| Decision | Why | When |
|---|---|---|
| Apps Script web app (`doPost`, `LockService`, upsert by key, yellow `#fff2cc` new rows, Sync Log) | No Google API credentials on the Mac; Harish deploys once | 2 Nov |
| Deployment: Web app, Execute as Me, Access **Anyone**, `/exec` URL; redeploy via Manage deployments → Edit → New version (URL stays) | Learned in the deploy loop | 2 Nov |
| Shared secret, **trust on first use** (`checkSecret()` pins the first ≥32-char secret in Script Properties) | Pasting a secret-filled script failed repeatedly, and printing the secret was blocked; TOFU lets him paste a secret-free script | 2 Nov |
| `keepIfSet` for Added On, Search, Status | Team-owned values must never be overwritten | 2 / 3 Nov |
| Oldest first, so the newest rows land lowest; posts in chunks of 250; text capped at 2,000 chars | Readable; request-size limits | 2 Nov |
| Rows that stricter rules no longer keep are **marked**, not deleted | No data deletion without consent | 3 Nov |
| Dropped items shown with plain reasons ("Dropped Because", "Jobs - Filtered Out") **(user)** | He judges the filter himself | 12 Nov |

## 7. LinkedIn Jobs
| Decision | Why | When |
|---|---|---|
| Second source: contract / part-time / freelance jobs | Posts cap at ≈0.5 qualified lead/day; jobs gave ≈13/day | 3 Nov |
| `curious_coder~linkedin-jobs-scraper`, not `harvestapi~linkedin-job-search` | harvestapi needs "full permission" approval only Harish can grant | 3 Nov |
| Async run + poll, one market at a time | run-sync stops at 300 s (an orphan run still billed $2.49); parallel runs were ABORTED | 3 Nov |
| Separate store `output/jobs-leads.json` and script | Pilot speed; not merged into the engine (tech debt) | 3 Nov |
| `primary_role` must be media_buying or mixed_marketing; Fit Strong/Possible | Loose judge kept creative, copy, maintenance roles | 3 Nov |

## 8. Process decisions
| Decision | Why |
|---|---|
| Enrichment paused (`--no-enrich`) | Quality of discovery first; spend needs Harish's yes |
| Daily job via launchd, installed by Harish | Claude is blocked from installing persistence |
| Keep the project out of `~/Desktop`/`~/Documents`/`~/Downloads` | macOS TCC kills launchd jobs there (exit 78) — learned on leadmachine |
| Slack dropped | They don't use Slack (12 Nov) |
