# leadengine

Finds people on LinkedIn who are **asking for a service right now**, keeps only the real
buyers in the chosen locations, and finds their **email and phone number from several
sources**, so one source failing never leaves a record empty.

**All data is kept in local Excel files in the `output/` folder.** There is no database and
no cloud storage.

It replaces `~/leadmachine` (the old bash tool), which stays as it was, as a reference.

- **Plan:** A/B. Apify + Claude + BetterContact → FullEnrich + Twilio. Results in local `.xlsx` files.
- **Language:** TypeScript on Node 24, run directly with no build step.
- **Status:** the whole pipeline is built and tested: query planner, LinkedIn post fetch, AI
  buyer gate, location resolver, enrichment and Excel output. See [Build status](#build-status).

---

## Contents

1. [Quick start](#quick-start)
2. [The input file](#the-input-file)
3. [Which Excel file a run writes to](#which-excel-file-a-run-writes-to)
4. [The workbook: tabs and headers](#the-workbook-tabs-and-headers)
   - [Google Sheet copy](#google-sheet-copy)
5. [API keys](#api-keys)
6. [End-to-end flow](#end-to-end-flow)
7. [Build status](#build-status)
8. [Discovery: finding buyers on LinkedIn](#discovery-finding-buyers-on-linkedin)
9. [The enrichment engine](#the-enrichment-engine)
10. [How the workbook is read and written](#how-the-workbook-is-read-and-written)
11. [Components (file by file)](#components-file-by-file)
12. [Retry policy](#retry-policy)
13. [Choosing the best value](#choosing-the-best-value)
14. [Plan A vs Plan B, and money guards](#plan-a-vs-plan-b-and-money-guards)
15. [CLI](#cli)
16. [LinkedIn Jobs](#linkedin-jobs)
17. [Server run (production)](#server-run-production-13-dec-2026)
18. [Daily run (Mac)](#daily-run)
19. [Tests](#tests)
20. [Adding a new source](#adding-a-new-source)

---

## Quick start

```bash
cd ~/leadengine
export PATH="$HOME/.local/node/bin:$PATH"   # Node 24 lives here on this Mac
npm install                                  # once

# 1. put your keys in .env                   (see "API keys")
# 2. write an input file: a search          (see inputs/examples/search-example.json)
node src/cli.ts run inputs/examples/search-example.json
#    → finds buyers on LinkedIn, keeps those in the target locations, enriches them
#    → output/<keyword>_<location>_<id>.xlsx

node src/cli.ts list                                 # every workbook and the search it belongs to
node src/cli.ts status inputs/examples/search-example.json    # counts per field and state, spend
node src/cli.ts show inputs/examples/search-example.json 1    # best email + phone for lead 1, and what was tried

npm test                                     # 60 tests, no network, no money
npm run typecheck
```

Run every command from the project folder: the CLI reads `.env` from the current directory.

**Close the workbook in Excel before a run.** The run checks for Excel's `~$…xlsx` marker and
stops instead of overwriting a file you have open.

---

## The input file

A small JSON file per search. The usual input is **just the search**
(`inputs/examples/search-example.json`):

```json
{
  "service": "Meta ads management",
  "keywords": ["looking for a meta ads agency", "need a media buyer", "recommend a facebook ads expert"],
  "locations": ["Dubai", "UAE"]
}
```

The run searches LinkedIn for it and adds the buyers it finds. Leads you already have can be
added to the same file (`inputs/examples/example.json`), and they are enriched alongside:

```json
{
  "service": "Meta ads management",
  "keywords": ["looking for a meta ads agency", "need a media buyer"],
  "locations": ["Dubai", "UAE"],
  "leads": [
    {
      "linkedin_url": "https://www.linkedin.com/in/example-founder",
      "first_name": "Example", "last_name": "Founder",
      "company": "ExampleCo", "company_domain": "exampleco.ae",
      "country": "AE", "score": 82,
      "about": "…", "post_text": "…"
    }
  ]
}
```

| Field | Required | Meaning |
|---|---|---|
| `service` | recommended | what you sell. The AI judges every post against it ("is this author a buyer of *this*?") |
| `keywords` | recommended | what buyers would write. The planner turns them into LinkedIn queries, and they also run as given |
| `locations` | recommended | cities, countries or regions (`Dubai`, `UAE`, `GCC`). Only authors based there become leads |
| `exclude_locations` | no | countries to leave out, anywhere else counts (`["India", "Pakistan"]`) |
| `queries` | no | exact phrases to search, each as one quoted phrase, instead of the planner's queries (`inputs/meta-ads-buyers.json`). Not part of the workbook's identity, so phrases can be added or dropped run to run. See `node scripts/analysis/scorecard.ts` for what each one brought |
| `query_max_posts` | no | phrase -> most posts it may bring, when lower than `DISCOVERY_GLOBAL_MAX_POSTS` (e.g. `{"looking for a freelance": 20}`): for broad openings that fill up with other trades. Matched without quotes, case or extra spaces. Not part of the workbook's identity |
| `query_with_any` | no | phrase -> words of which a post must carry at least one (e.g. `{"hiring a freelance": ["ads", "marketing"]}`), searched as `"hiring a freelance" AND ("ads" OR "marketing")`. For broad phrases: LinkedIn reads "marketer", "marketing" and "market" as one word, so they bring every trade, and every post is paid for. If all narrowed searches of a run (3 or more) come back empty, the phrases are searched plain in the same run. The log line `narrowed searches: 7, 43 posts, 41 with a topic word` shows whether it works |
| `leads[]` | no | people you already have. Only `linkedin_url` is required per lead |
| `leads[].first_name`, `last_name`, `company` / `company_domain` | recommended | BetterContact needs name + company. FullEnrich can work from the LinkedIn URL alone |
| `leads[].country` | recommended | ISO code (`AE`, `US`, `GB`…). Lets bare phone numbers be read correctly |
| `leads[].score` | for Plan B | 0–100. Plan B asks for a phone only at `HIGH_SCORE` or above |
| `leads[].about`, `post_text` | no | the lead's own words. Scanned for contacts for free |

At least one of `service`, `keywords` or `locations` is required: together they are the
search, which decides the Excel file. Leads can also be pasted straight into the workbook's
**Leads** tab.

---

## Which Excel file a run writes to

The **search** (service + keywords + locations) decides the file:

| The run's input | What happens |
|---|---|
| **same** service, keywords and locations as an earlier run | **same workbook.** New leads are appended at the bottom, existing rows get updated results, and a row is added to the **Runs** tab |
| **any** service, keyword or location different | **a new workbook** |

- Order, capital letters and extra spaces do not matter: `["Dubai","UAE"]` = `[" uae ","dubai"]`.
- The leads are not part of the search's identity. Adding new leads to the same search
  appends them, and a LinkedIn URL already in the workbook is skipped as a duplicate.
- File name: `output/<first keyword>_<first location>_<8-char id>.xlsx`, e.g.
  `looking-for-a-meta-ads-agency_dubai_03225839.xlsx`. The 8-character id is a fingerprint
  of the search, and that is what the lookup uses. Renaming the front part of the file is
  fine, as long as the `_<id>.xlsx` ending stays.

---

## The workbook: tabs and headers

| Tab | Who uses it | One row per |
|---|---|---|
| **Leads** | you: the 8 business columns, newest post first | lead |
| **Posts** | you: every LinkedIn post found, kept or not, and why | post |
| **Runs** | you: history | run |
| **Inputs** | you: which search this workbook is, and its query plan | Service / Keywords / Locations, then one row per Plan Query / Plan Target / Plan Negative |
| **Lead Data** | the engine: every lead with its full record and enrichment state. New leads can be pasted here | lead |
| **Attempts** | the engine (read-only for you) | lead × field × source |
| **Candidates** | the engine (read-only for you) | email / phone a source returned |
| **Spend** | the engine (read-only for you) | money actually spent |

Every tab has a bold, frozen header row with filters. LinkedIn post links are clickable.

### Leads (the business view)

Exactly these columns, in this order, one row per lead, **newest post first**:

| Header | Meaning |
|---|---|
| LinkedIn Post Link | the post that qualified the lead (their newest qualifying post) |
| Content | what the post says |
| Country | where the lead is based, or where the post says the work is needed |
| Email(s) | the best three emails found, best first: `sara@glowlab.ae (verified), info@glowlab.ae`. Placeholders such as `you@company.com` are never shown |
| Phone Number(s) | the best three phones found, best first, with line type: `+971501234567 (mobile, verified)`. Every value is in the Candidates tab |
| Name | the person (or company page) who posted |
| Company Name | their company |
| Last LinkedIn Post Link | the person's most recent post on LinkedIn, for a personal opener |

The tab is rebuilt on every save from **Lead Data**, so edit leads there, not here. Columns
you add yourself (`Result`, `Notes`, `Called on`) are kept, matched by the post link.
Email(s) and Phone Number(s) fill in as enrichment finishes. A lead whose contacts could not
be found still appears, with those two cells empty.

### Posts

| Header | Meaning |
|---|---|
| Post ID, Post URL, Posted At | the LinkedIn post |
| Query | the search query that found it |
| Author Name, Author URL, Author Type, Headline | who wrote it (`profile` = a person, `company` = a company page) |
| Post Text | what they wrote |
| Verdict | `keep` · `repeat_author` · `not_buyer` · `self_promo` · `low_score` · `wrong_location` · `weak_location` · `unknown_location` · `not_english` · `empty` · `unclassified` |
| Buyer Score | 0–100 from the AI: how strong and current the buying intent is |
| Matched Phrase | which of your input phrases the post matches **in meaning** |
| Need, Engagement, Urgency | what they need; `agency` / `freelance` / `fulltime` / `advice`; `high` / `medium` / `low` |
| Company | their company, from the post, headline or profile |
| Country, City, Location Confidence, Location Evidence | where they are, how sure (0–1), and the signals, e.g. `profile:AE(0.6) · website:.ae(0.3)`, or `… · need:AE` when the match is on where the work is needed |
| Reason | one line: why this verdict |
| Lead ID | the lead it became (kept posts only) |
| Fetched At | when it was found |

Use it to tune the search: a query whose posts are mostly `self_promo` or `wrong_location`
is wasting money.

### Lead Data

The engine's full record of every lead. New leads can be pasted here (only `LinkedIn URL`
is required); the engine gives them a Lead ID on the next run.

| Header | Meaning |
|---|---|
| Lead ID | set by the engine. Leave it empty on new rows |
| LinkedIn URL | the person's (or company page's) profile URL |
| Full Name, First Name, Last Name | first + last name are needed for BetterContact |
| Company, Company Domain, Website | the domain unlocks the website crawl. A company email found for free fills Company Domain |
| Country, Score | where (ISO code), and the AI's buyer score |
| About, Post Text, Post URL, Posted At, Last Post URL | the lead's own words and posts |
| Added At | set by the engine |
| Email / Phone Status | `pending` · `found_verified` · `found_partial` · `exhausted` · `duplicate` |
| Email / Phone Closed Reason | `verified` · `all_sources_tried` · `time_budget` |
| Opened At, Closed At, Best ID | bookkeeping that lets the engine resume. Leave alone |

`node src/cli.ts show <file> <lead_id>` prints what every source did for one lead.

### Runs

| Header | Meaning |
|---|---|
| Started At, Finished At | the run's time window |
| Leads Added | new leads this run (duplicates not counted) |
| Fields Closed, Still Open | email/phone fields finished this run, and those still waiting |
| Spend USD | money spent this run |
| Note | `single pass` for `--once` runs |

### Attempts · Candidates · Spend

These hold the engine's working state. Read them to see why a lead ended up the way it did.

| Tab | Headers |
|---|---|
| Attempts | Lead ID, Field, Source, Status, Tries, Polls, Next Try At, External ID, Input Key, Cost USD, Last Error, Updated At |
| Candidates | Candidate ID, Lead ID, Field, Value, Normalized, Source, Owner, Verified, Provider Status, Line Type, Lib Type, Country, Validated By, Validate Tries, Next Validate At, Note, Created At |
| Spend | At, Lead ID, Source, USD |

### Google Sheet copy

Every workbook can also be mirrored into one Google Sheet, for reading and sharing. The Excel
files stay the engine's store; the Google Sheet is a copy that `run` refreshes at the end.

| Tab | What | Key |
|---|---|---|
| Leads | every lead from every search: Added On, Search, then the 8 business columns | LinkedIn post link |
| Posts | every post judged: verdict, signal, scores, reason, text (first 2,000 characters) | Post URL |
| Sync Log | one line per workbook per sync: time, search, new lead rows, new post rows | — |

**Where the latest data is:** new rows are always appended at the **bottom** of Leads and Posts
and highlighted **yellow**; the previous sync's yellow is cleared. The last line of **Sync Log**
gives the exact row numbers (e.g. "New Lead Rows 14-17"). A lead already in the sheet is updated
in place (new email or phone) and keeps its first "Added On". Columns you add yourself
(e.g. "Called?", "Notes") are never touched.

Setup (once):

1. `node src/cli.ts sheet-setup` puts `SHEET_SECRET` in `.env` and writes `output/sheet-webapp.gs`
   (the script with that secret in it; kept out of git like all of `output/`).
2. Open the Google Sheet → **Extensions → Apps Script** → replace everything with that file → Save.
3. **Deploy → New deployment →** type **Web app**, Execute as **Me**, Who has access **Anyone** →
   Deploy → allow access → copy the URL ending in `/exec`.
4. Put it in `.env` as `SHEET_WEBAPP_URL=...`, then `node src/cli.ts sync` pushes everything so far.

"Anyone" is needed because the script is called from this Mac without a Google login; every
request must carry `SHEET_SECRET`, so the URL alone cannot write. After changing the script,
redeploy it as a new version (Deploy → Manage deployments → Edit → Version: New version).

---

## API keys

All keys live in **one file: `.env`** in the project root. It is in `.gitignore` and set to
`chmod 600` (only your user can read it). Every key in it has a comment saying where to get
it. `.env.example` is the empty template. Do not put real keys in it.

| Key | Service | What it powers | Needed |
|---|---|---|---|
| `BETTERCONTACT_API_KEY` | BetterContact (**Pro**) | email + phone, primary | now |
| `FULLENRICH_API_KEY` | FullEnrich | email + phone, fallback | now |
| `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN` | Twilio Lookup | mobile vs landline | now |
| `APIFY_TOKEN` | Apify (Starter plan for more than 10 posts per query) | LinkedIn post search | now |
| `ANTHROPIC_API_KEY` | Claude API (needs **credits** in Billing) | query planner + buyer gate | now |
| `OUTPUT_DIR` | — | where the Excel files go (default `output`) | — |

**A missing key switches that part off instead of crashing the run:**

| Missing | What happens |
|---|---|
| `APIFY_TOKEN` or `ANTHROPIC_API_KEY` | no LinkedIn search; leads from the input file / Leads tab are still enriched |
| Claude credits run out mid-run | the run prints `discovery failed: Claude API has no credits…` and carries on with enrichment |
| `BETTERCONTACT_API_KEY` | the waterfall starts at FullEnrich |
| both paid keys | free sources only (About/post text, website) |
| Twilio keys | phone type comes from `libphonenumber` (offline). It cannot tell mobile from landline for US/Canada numbers |

| Where to get it | Website |
|---|---|
| BetterContact | https://bettercontact.rocks |
| FullEnrich | https://fullenrich.com |
| Twilio | https://console.twilio.com |
| Apify | https://console.apify.com |
| Anthropic | https://platform.claude.com |

---

## End-to-end flow

```
  INPUT FILE: service + keywords + locations (+ leads)
     │
     ▼
 ┌──────────────────────┐   Claude Sonnet: buyer-side LinkedIn queries + seller phrases to
 │ 1. Query planner     │   drop + target countries. Once per workbook (Inputs tab) [BUILT]
 └──────────┬───────────┘
            ▼
 ┌──────────────────────┐   Apify harvestapi/linkedin-post-search, with each author's
 │ 2. Post fetch        │   profile location. New posts only → Posts tab          [BUILT]
 └──────────┬───────────┘
            ▼
 ┌──────────────────────┐   Claude Haiku, schema-checked JSON: buyer or seller? need?
 │ 3. Buyer gate        │   company? where is the author based?                   [BUILT]
 └──────────┬───────────┘
            ▼
 ┌──────────────────────┐   profile + company offices + website domain + phone codes +
 │ 4. Location resolver │   the AI's answer → country, confidence, evidence        [BUILT]
 └──────────┬───────────┘
            ▼   qualified leads (from steps 1-4, the input file, or pasted into Leads)
 ┌──────────────────────┐
 │ 5. ENRICHMENT ENGINE │   free sources ∥ → phone validation → paid waterfall
 │    (src/enrichment/engine.ts)   │   → best value per field                          [BUILT]
 └──────────┬───────────┘
            ▼
 ┌──────────────────────┐   output/<search>.xlsx: same search = same file (appended),
 │ 6. Excel workbook    │   new search = new file. Leads, Runs, Inputs + engine tabs [BUILT]
 └──────────────────────┘
```

Steps 1–4 decide **who** is worth contacting. Steps 5–6 decide **how** to contact them.
Step 4 comes before step 5 on purpose: enrichment is the expensive part, so a lead in the
wrong location never reaches it.

---

## Build status

| Step | Status | Where |
|---|---|---|
| 1. Query planner | built, tested | `src/discovery/planner.ts` |
| 2. Post fetch (Apify) | built, tested, **checked live** (31 Oct 2026) | `src/discovery/apify.ts` |
| 3. Buyer gate (Claude) | built, tested | `src/discovery/gate.ts`, `src/discovery/llm.ts` |
| 4. Location resolver | built, tested | `src/discovery/location.ts` |
| 5. Enrichment engine | built, tested | `src/enrichment/engine.ts` + `src/enrichment/sources/` |
| 6. Excel output (append / new workbook) | built, tested | `src/storage/xlsx.ts`, `src/storage/workbook.ts`, `src/storage/layout.ts` |

The Claude steps have not run live yet: the Anthropic account had no credits on 31 Oct 2026.

---

## Discovery: finding buyers on LinkedIn

`src/discovery/discover.ts` runs at the start of every `run` whose input has a search
(skip it with `--no-discover`). It works in two stages:

- **Stage 1, qualify posts:** find the newest posts that match your phrases **in meaning**
  and your locations. Nothing is enriched yet, and every post lands in the **Posts** tab
  with its verdict.
- **Stage 2, build leads:** only the posts that passed become leads. Each lead gets its
  newest qualifying post and the person's latest LinkedIn post. The enrichment engine then
  finds emails and phones.

### Why the search works this way (measured on live runs, 31 Oct 2026, Dubai/UAE, one month)

| Query shape | Posts per query |
|---|---|
| exact quoted phrase + place: `"we need a digital marketing agency" AND ("Dubai" OR "UAE")` | **0** (18 of 20 queries) |
| 4 quoted phrases OR-ed + 3 places | **0** |
| unquoted keywords + place: `looking for marketing agency AND ("Dubai" OR "UAE")` | **10**, about 40% from UAE authors, real buyers among them, all from the last few days |
| OR-groups of terms: `(looking OR need) AND ("meta ads" OR "paid social")`, with or without place | **0** |

Quotes make LinkedIn demand the exact word order, which almost nobody writes, and OR-groups
of terms return nothing. Without quotes LinkedIn finds the words anywhere in a post. So:
- **every query is one short unquoted keyword set** (2–5 words), which keeps recall high
- **every industry alternative gets its own query**, because they cannot be OR-ed together
- **meaning is judged by the AI gate** on what comes back, at ~$0.0003 a post (Apify costs ~$0.004)

LinkedIn's own post search cannot filter by the **author's** location (none of the Apify
post-search actors built on it can; checked 31 Oct 2026). So posts come from three sources,
and **every post's author location is checked** whichever source found it:

| Source | Query | What it brings | Measured (31 Oct 2026, Dubai/UAE) |
|---|---|---|---|
| **place-bound** (runs first) | `need freelance media buyer AND ("Dubai" OR "UAE")` | posts that name a target place | 4–5 UAE leads per run of 12 queries (~$0.48) |
| **location-free** | `need freelance media buyer` | posts found by meaning from anywhere; the **author's profile** decides | only ~3% UAE authors (7 of 273 posts) |
| **UAE index** (`sandhive`) | the same keyword sets, `country: ["ae"]` | posts from the LinkedIn index of the target countries, whoever wrote them, whether or not they name the place | 1–4 posts per query, all `geo=ae`, ~$0.25 per 1,000 posts |

Authors clearly elsewhere whose post names no target place are dropped **before** the AI call,
so the location-free queries stay as cheap as they can be.

### 1. Query planner (`planner.ts`, Claude Sonnet 5.5)

The planner lists:
- **service_terms**: the names the industry uses for whoever delivers the service, in **both
  provider kinds**, because buyers ask for either:
  - company: `meta ads agency`, `digital marketing agency`, `performance marketing agency`
  - freelancer: `freelance media buyer`, `facebook ads expert`, `paid social specialist`,
    `ppc consultant`, `performance marketer`, `meta ads freelancer` (12–16 terms, about half each)
- **intents**: how buyers ask: `need`, `looking for`, `recommend`, `hiring`, `anyone know`
- **hiring_roles** (hiring signal): job titles companies hire in-house for this work, such as
  `paid media specialist`, `seo specialist`, `social media manager`. Each becomes `hiring <role>`
- **pain_phrases** (pain signal): what an owner writes about their own problem, such as
  `our ads not converting`, `cost per lead too high`, `website not getting leads`
- **phrases**: extra keyword sets in a buyer's words, from an individual
  (`need help with facebook ads`) and from a company (`looking for agency partner`)

The keyword sets are, in order: your own `keywords` as given; then **one set per industry
term**, freelancer and company terms alternating, each paired with a different way of asking
(`need freelance media buyer`, `looking for meta ads agency`, `recommend ppc consultant`…),
so every term of both kinds is searched; then the extra phrases. The three signals are mixed so any query
limit keeps all three: two ask sets, then a hiring set, then a pain set, and so on.

Queries are built from those sets:
1. the first `DISCOVERY_QUERY_LIMIT` sets + your first two locations: `need a media buyer AND ("Dubai" OR "UAE")`
2. the first `DISCOVERY_GLOBAL_QUERY_LIMIT` sets on their own (the author's profile decides)
3. the first `INDEX_QUERY_LIMIT` sets in the UAE index (`country` = the target countries)

The industry terms also go to the AI gate, so "PPC consultant wanted" counts as a match for
"need a media buyer". They are saved as `Plan Term` rows in the **Inputs** tab.

It also writes **negatives** (phrases sellers often use, such as `i help brands` and `dm me
for`). They are handed to the AI as hints, never used to drop a post by itself: on a live run
a word filter dropped a real job post ("…we offer a competitive salary") as a seller. And
**targets** (ISO countries: a city maps to its country, a region such as `GCC` expands).

The plan is made **once per workbook** and saved in the **Inputs** tab, so every run of the
same search uses the same queries. `--replan` makes a new one. You can edit the
`Plan Query` and `Plan Term` rows in Excel by hand.

### 2. Post fetch (`apify.ts`)

`harvestapi/linkedin-post-search`, **sorted by date (newest first)**, with
`profileScraperMode: "main"` so each post carries its author's profile location. 4 queries
run at a time (`FETCH_CONCURRENCY`). No LinkedIn cookies are used, so no LinkedIn account is
at risk.

- Billed **per post returned**. Per run: (`DISCOVERY_GLOBAL_QUERY_LIMIT` × `DISCOVERY_GLOBAL_MAX_POSTS` +
  `DISCOVERY_QUERY_LIMIT` × `DISCOVERY_MAX_POSTS_PER_QUERY`) × ~$0.004. Defaults:
  (12 × 10 + 6 × 20) × $0.004 = about $0.96, plus the UAE index at ~$0.01.
- Posts already in the **Posts** tab are never judged again.
- Posts are saved as soon as they arrive (they are paid for).
- A failed fetch is not retried (the posts may already be billed). An auth error or the plan
  limit stops the remaining queries.
- Discovery uses at most **half of what is left of `DAILY_SPEND_CAP_USD`**. The rest is kept
  for enrichment.

### 3a. Free word rules (`intent.ts`, before the AI)

Clear cases are dropped without an AI call, with the matched words as the reason:

| Verdict | Example |
|---|---|
| `pre_job` | "#OpenToWork", "share your CV", "CTC", "immediate joiners" (unless the post says freelance / agency / retainer / project basis) |
| `pre_seller` | "I help D2C brands…", "book a free audit", "looking for new clients"; or a hook to the reader ("Are you getting clicks but no sales?") + a call to action ("DM me") |
| `pre_training` | "Meta ads masterclass", "enrolment open", "join our webinar" |

**A buyer's ask anywhere in the post always goes to the AI**, whatever else it says:
"hiring a freelance Meta ads expert, send your CV" is not dropped. Checked on 1,026 posts
the AI had already judged: 8% dropped, none the AI had called a buyer
(`node scripts/analysis/eval-prefilter.ts output/<workbook>.xlsx`). `PREFILTER=off` turns it off.

### 3. Buyer gate (`gate.ts`, Claude Haiku 5.5)

Posts are judged **newest first**. The AI reads the **whole post** and is given your
`service`, **all your phrases** and **all the industry terms**. It returns schema-checked JSON:

| Field | Meaning |
|---|---|
| `relevance_score` | 0–100: how closely the **whole post** is about the service (or one of its names) and your phrases, whoever wrote it. Below `MIN_RELEVANCE` the post is `off_topic` |
| `author_role` | `buyer` (wants it for themselves or their business) · `hiring_company` (hires for its **own** company) · `job_board_or_recruiter` (a jobs page or recruiter posting **another** company's role) · `seller` · `job_seeker` · `other` |
| `provider_sought` | `agency` · `freelancer` · `either` · `employee` · `none`. Freelancer and agency asks count equally |
| `signal` | the kind of buying signal: `ask` (wants an agency / freelancer / recommendation) · `hiring` (the author's **own** company hires in-house for this work) · `pain` (a business owner describes a **current problem in their own business** that the service fixes) · `none` |
| `is_buyer`, `self_promo` | wants the service / advertises their own |
| `matched_phrase` | which of your phrases the post matches **in meaning** (an industry term counts) |
| `buyer_score` | 0–100: 80+ explicit current ask for an agency or freelancer · 60–79 softer ask, or the author's own company hiring · 40–59 indirect |
| `need`, `engagement`, `urgency`, `company` | what they need, agency / freelance / fulltime / advice, how urgent, their company |
| `author_country` | where the author is **based**, only if the text says so |
| `post_country` | where the work, business or job is **now**. "Future expansion into Dubai" and "clients across the GCC" do not count |

Meaning, not words: "our ROAS dropped, any advice?" is a buyer; "I help brands scale their
Meta ads" is not; "We're looking for a marketing agency that's tired of…" (a seller's pitch
in a buyer's words) was caught as `self_promo` on a live run; "XYZ is hiring a media buyer,
apply here" from a jobs page is `job_board`, not a buyer.

**Buyer-intent checklist.** The AI also answers nine yes/no questions; the points are added
in code (`intent.ts`), so the same answers always give the same score:

| Check | Points |
|---|---|
| wants an **outside** freelancer / agency / consultant (not an employee) | 4 |
| founder, owner, CEO, director | 3 |
| describes their own brand / store / company | 2 |
| freelance, project, retainer, contract, monthly fee | 2 |
| a concrete problem or goal in their own ads or growth | 2 |
| budget, ad spend, fee, start or launch date, urgency | 2 |
| invites a DM, call, meeting or proposal | 2 |
| asks for case studies, results, rates, commercials | 1 |
| specifically Meta / Facebook / Instagram ads or media buying | 1 |

**Tier:** 12+ `hot` · 8–11 `strong` · 5–7 `review` · under `MIN_INTENT_POINTS` (5) the post is
`low_score`. A `referral` (asking for someone else) is never above `review`.

**Lead type:** `brand_buyer` · `problem_advertiser` (already advertising, unhappy) · `new_launch`
· `agency_partnership` (an agency wants a media buyer for its clients: own sheet tab;
`AGENCY_LEADS=off` drops them) · `referral` · `recruitment` · `seller` · `other`.

**Evidence** quotes the phrases behind the ticks; **First DM** is a 1–2 sentence opener that
names a detail of the post.

About $0.0003 per post. 5 posts are judged at a time (`GATE_CONCURRENCY`).

### 4. Location

**Where the author is (decides first).** Every signal votes for a country with a weight:

| Signal | Weight |
|---|---|
| profile location | 0.6 |
| company page headquarters (other offices 0.15) | 0.5 |
| the AI's `author_country` | 0.5 |
| a `+country` phone number in the post | 0.4 |
| website country domain (`.ae`, `.co.uk`). Generic ones such as `.io` and `.ai` do not count | 0.3 |

Confidence = the winner's share of the vote, discounted when it rests on a single weak signal
(a `.ae` domain alone gives 0.6).

**Where the work is (second).** With `LOCATION_MATCH=author_or_post` (the default), a post
whose author is based elsewhere is still kept when the AI's `post_country` (where the work,
business or job is **now**) is a target: a London founder writing "need an agency for our
Dubai store" is a Dubai lead. A place that is only **named** ("future expansion into Dubai")
does not count. With `LOCATION_MATCH=author`, only the author's profile counts.

**No AI call** for a post whose author is clearly elsewhere (profile confidence ≥ 0.8) and
which does not name a target place as a whole word ("Dubai", "UAE", "United Arab Emirates";
not "Dubaiwalla"): it is `wrong_location` straight away.

The **Location Evidence** column shows every vote, plus `post:AE` when the work's place decided it.

### 5. Verdicts → leads

| Verdict | Meaning |
|---|---|
| `keep` | a buyer, in or for a target country → **becomes a lead** |
| `repeat_author` | a buyer already in the workbook (one lead per person; a newer qualifying post replaces the older one on the lead) |
| `off_topic` | the whole post is about something else (relevance below `MIN_RELEVANCE`) |
| `hiring_off` · `pain_off` | a hiring or pain signal while `HIRING_LEADS` / `PAIN_LEADS` is `off` |
| `hiring_lead` | `HIRING_LEADS=secondary`: the author's own company hires an employee for the work. A secondary lead (Priority `3 - Hiring`, Sheet tab "Leads" since 18 Dec 2026, "Hiring Leads (in-house)" before, database category `hiring`), to be pitched a freelancer or agency instead of a hire. Recruiters' and jobs pages' roles stay `permanent_job`; on-site elsewhere, another language or another ad platform are dropped as for buyers; big companies' salaried hires stay `mnc_salaried` |
| `no_jobs_country` | a job posting (someone would join as an employee) from a `NO_JOBS_FROM` country; freelance and agency asks from there stay leads |
| `over_share` | a good lead from India beyond its share of the run (`HOME_MAX_SHARE`): waits in the Posts tab and is considered again by the next run while it is fresh enough |
| `same_ask` | the same request as another lead, posted by a second author (the person and the company page): one client, one lead |
| `job_board` | a jobs page or recruiter posting another company's role |
| `not_buyer` · `self_promo` | not someone who will buy the service (job seekers, sellers) |
| `low_score` | a buyer, but under `MIN_INTENT_POINTS` |
| `not_buyer` | no outside help wanted, and not a hiring / pain signal the `.env` allows |
| `agency_off` | an agency partnership while `AGENCY_LEADS=off` |
| `pre_job` · `pre_seller` · `pre_training` | dropped by the free word rules (3a) |
| `wrong_location` | based outside the target countries, and the work is not in one now |
| `weak_location` | in a target country, but less sure than `LOCATION_MIN_CONFIDENCE` |
| `unknown_location` | no location signal at all (`LOCATION_UNKNOWN=keep` lets these through) |
| `not_english` · `empty` · `unclassified` | not English · no text · the AI call failed |

A kept post becomes a lead with its post link, post text, posted date, country, name,
first/last name, company (from the AI, or the profile's current employer; "Self-employed"
does not count), website and buyer score (used by Plan B's phone policy).

### 6. Last LinkedIn post (`apify.ts`, `harvestapi/linkedin-profile-posts`)

For every new person, their two most recent posts are fetched and their **own** newest one
(not a repost) goes to **Last LinkedIn Post Link**. About $0.004 per person. For a company
page, or if the lookup fails, the qualifying post is used. `LAST_POST_LOOKUP=off` turns it off.

### Discovery settings (`.env`)

| Setting | Default | Meaning |
|---|---|---|
| `DISCOVERY_QUERY_LIMIT` | 12 | place-bound queries per run (run first) |
| `DISCOVERY_MAX_POSTS_PER_QUERY` | 10 | newest posts per query |
| `DISCOVERY_POSTED_LIMIT` | 24h | how far back: `24h`, `week`, `month`. The owner works from the last 24 hours (3 Dec 2026) |
| `MIN_INTENT_POINTS` | 5 | minimum buyer-intent points for a lead (0–19) |
| `AGENCY_LEADS` | on | agencies asking for a media buyer for their clients count as leads (own sheet tab) |
| `PREFILTER` | on | the free word rules before the AI |
| `DISCOVERY_GLOBAL_QUERY_LIMIT` | 6 | location-free queries per run (the author's profile decides) |
| `DISCOVERY_GLOBAL_MAX_POSTS` | 20 | posts per location-free query (most authors are elsewhere, so more are needed) |
| `MIN_RELEVANCE` | 40 | minimum relevance of the whole post to the service and phrases (in-house hiring for exactly this work scores 80+) |
| `INDEX_SOURCE`, `INDEX_QUERY_LIMIT` | on, 20 | the UAE (target-country) index and how many keyword sets it searches |
| `HIRING_LEADS`, `PAIN_LEADS` | on, on | whether a company hiring in-house for this work, and an owner describing the problem, count as leads. `HIRING_LEADS=secondary` (owner, 14 Dec 2026; the GitHub run uses it): in-house hires become secondary leads in their own tab (`hiring_lead`) |
| `LOCATION_MATCH` | author_or_post | `author` = only where the author is based |
| `LOCATION_MIN_CONFIDENCE` | 0.5 | minimum confidence in the author's location |
| `LOCATION_UNKNOWN` | reject | `keep` = also take buyers whose location cannot be found |
| `LAST_POST_LOOKUP` | on | fetch each person's latest post |
| `FETCH_CONCURRENCY`, `GATE_CONCURRENCY` | 4, 5 | queries / AI calls in parallel |
| `PLANNER_MODEL`, `GATE_MODEL` | `claude-sonnet-5-5`, `claude-haiku-5-5` | which Claude models |
| `PROFILE_FETCH` | after_gate | `after_gate`: posts are bought without the author's profile ($0.002), the AI judges them, and only the authors of posts that pass are looked up (`harvestapi/linkedin-profile-scraper` or `harvestapi/linkedin-company`, $0.004 each); the location then decides. `with_post`: the profile comes with every post ($0.004) |
| `APIFY_USD_PER_SHORT_POST`, `APIFY_USD_PER_PROFILE` | 0.002, 0.004 | prices used for the budget and the Spend tab in `after_gate` mode |
| `GATE_SECOND_OPINION` | on | posts that pass every content check, and strong asks (buyer score 60+) that are dropped, are read a second time; on disagreement a third reading decides |
| `QUERY_YIELD`, `QUERY_YIELD_MIN_POSTS` | on, 10 | `on` (since 15 Dec 2026): a phrase searched on 2+ days with 40+ posts and no lead gets only this many posts per run. It is never removed |
| `LEARN`, `LEARN_TRIAL_POSTS`, `LEARN_MAX_TRIALS`, `LEARN_PER_DAY` | on, 10, 8, 3 | the search learns from its runs, see below |
| `LEAD_MAX_AGE_DAYS` | 1 | a post older than this (plus 6 hours of grace) is `too_old` (no AI call); a lead older than this leaves the Leads tab for "Older Leads" (nothing is deleted). 0 = no limit |
| `NO_JOBS_FROM` | `IN` | countries whose job postings are never leads, in posts and in LinkedIn Jobs (owner, 15 Dec 2026). `none` switches it off |
| `HOME_MAX_SHARE`, `LEADS_MIN_PER_RUN` | 0, 11 | leads from India (`HOME_COUNTRY`). `0` (owner, 17 Dec 2026, the team finds Indian leads by hand): none at all. Posts and jobs from India are `excluded_location`, also when only the post shows the business is there; every phrase is searched without the India words; Indian leads no longer count for a phrase. Above 0 (16-17 Dec: 0.4): India fills at most this share of a run's post leads, unless the run would end below `LEADS_MIN_PER_RUN`; the rest wait (`over_share`). `1` = no limit |
| `OK_LANGUAGES` | `en,hi` | languages a post or job may require; another required language is `language_required`. A post that needs the provider in a given place is `local_only` |
| `GAMBLING_MIXED` | drop | gambling or illegal work is always `restricted_business`; `keep` lets through agencies that only list gambling among many client sectors |
| `JOB_BOARD_LEADS` | on | a recruiter's or jobs page's post that passes the checks (not from an excluded country, not a big company's salaried hire) is a secondary lead: verdict `job_board`, Priority "2 - Job board", in the sheet's "Leads" tab since 18 Dec 2026 (own tab "Job Board Leads" before) |
| `APIFY_RUN_BUDGET_USD` | 2 | Apify money one complete run may spend: posts, author lookups, latest posts and jobs. A call starts only when its worst case fits; the rest waits for the next run. `daily.sh` shares one budget between its steps through `APIFY_RUN_BUDGET_FILE` |

**The search learns from its runs** (`src/discovery/memory.ts`, since 15 Dec 2026). Each workbook has a
`<workbook>.memory.json` with what every search brought (phrases and counts, no names). With it:

- phrases that make leads are searched first; one that makes a lead per 20 posts or better (2+ leads) and
  filled its cap gets twice the posts, up to 100. A cap set in `query_max_posts` is never raised;
- once a day Claude Sonnet reads how real buyers worded their asks and proposes new phrases. Each is checked
  against all stored posts first; at most 3 a day start on trial (10 posts a run). A lead makes a phrase
  permanent; 30 posts or 14 runs without one drop it;
- broad phrases get topic words (as `query_with_any`) when the stored posts show that no lead would be lost,
  and only after a narrowed search has worked on LinkedIn.

- a lead from India counts half, so the money moves to the phrases that buyers abroad use; with `HOME_MAX_SHARE=0`
  (17 Dec 2026) it counts nothing, and the Indian leads already in the memory are taken out of it once;
- a phrase that fills its cap with posts from India is searched with `NOT ("India" OR "Mumbai" ...)`; with
  `HOME_MAX_SHARE=0` every phrase is. One phrase tries it first; if LinkedIn refuses or ignores it, the form is
  dropped by itself (since 16 Dec 2026). A phrase keeps one record with or without the NOT part;
- with `HOME_MAX_SHARE=0` the daily new phrases are all asked for in the wording of buyers abroad.

What changed is in the log (`learned: ...`) and on the GitHub run page ("What the search learned").
`LEARN=off` switches all of it off; deleting the memory file makes it start again.

**The owner's rules (3 Dec 2026).** Leads are from the last 24 hours. Buyers' own asks come first
(Priority 1), recruiters' and job pages' posts second (Priority 2). New drop verdicts: `too_old`,
`tips_post` (tips or opinions written for an audience, nobody asking), `mnc_salaried` (a big company
hiring an employee, full-time or on a salaried fixed-term contract). A job board post goes through
the same location rules as any post, and a post whose work is in an excluded country ("an ads
agency in India") is `excluded_location` whatever the author's own country.

**Why profiles come after the AI (29 Nov 2026).** On the Oct–Nov month, 59% of the posts bought
were from excluded countries and about 4% passed the AI, while half of the per-post price was the
author's profile. Buying the profile only for the posts that pass is estimated at about 40% less per
month (posts $0.002 each, every post read by the AI, ~$0.0007 each, then $0.004 per author that
passed). A post that passed but whose lookup failed is kept as `needs_profile` and decided on the
next run, without buying it again. The cost of this order: excluded-country posts now reach the AI.

**Other ad platform only.** A post whose ads work is only on LinkedIn Ads, Google Ads, TikTok or
similar, with no Meta part, is dropped as `other_platform` (a headhunter's LinkedIn Ads job was
scored "hot 12" on 26 Nov).

---

## The enrichment engine

The core rule: **status is tracked per lead × field × source, never per stage.** The old tool
had `profile → posts → website` chained, so a failed profile scrape skipped everything after
it. Here every source has its own row in **Attempts**, and a field only closes when:

- its best value is **verified and personal** (`found_verified`), or
- **every source has been tried** (`found_partial` if anything was found, otherwise `exhausted`), or
- the lead's **time budget** is spent.

### A run

`node src/cli.ts run input.json`:

1. Finds the workbook for the input's search (or creates it), and locks it so two runs
   cannot write the same file.
2. Appends the input's new leads, skipping duplicates.
3. Calls `tick()` repeatedly. Paid providers answer asynchronously (results polled at +2,
   +15 and +60 minutes), so between passes the run **sleeps until the next result is due**.
   It ends when every lead is closed, or after `LEAD_TIME_BUDGET_MIN` + 10 minutes.
4. Adds a row to the **Runs** tab.

`Ctrl+C` is safe at any time: everything up to that point is saved, and running the same
input again continues where it stopped. `--once` does a single pass and exits.

### One `tick()`

```
tick()
 ├─ load            read the workbook into memory
 ├─ adoptPasted     rows pasted without a Lead ID get one; a duplicate URL is marked
 ├─ ensureAttempts  an Attempts row for every open lead × field × source
 ├─ save            (new rows exist in the file before any money is spent)
 ├─ runFree         all free sources, in parallel (concurrency 8)
 ├─ runValidation   Twilio line type for phones that have none
 ├─ settle          close fields that are done / fully tried / out of time
 ├─ runPaid
 │   ├─ pollPaid    collect results of batches already submitted     → save (checkpoint)
 │   └─ submitPaid  give each open field to the next paid provider    → save (checkpoint)
 ├─ runFree         again: a paid result may have supplied a missing input (a domain)
 ├─ runValidation   validate the phones the paid providers just returned
 ├─ settle
 └─ save
```

### Free vs paid

| | Free sources | Paid sources |
|---|---|---|
| Members | `text`, `website` | `bettercontact`, then `fullenrich` |
| When | first, all together | after free sources ran, **one provider at a time** |
| Why | they cost nothing, so run them all | every provider that finds something charges, so running them together would pay twice for one email |
| Calls | per lead, synchronous | batched (up to 100 leads), asynchronous: submit, then poll |

A paid provider only gets a lead when the previous one **finished without a verified,
personal value**. Finding a company inbox (`info@`) or an office landline does **not** stop
the hunt. The value is kept as an alternate and the next source still runs.

### Attempt lifecycle

```
pending ──run──► ok / empty                       (terminal)
   │
   ├──input missing──► no_input ──input arrives──► pending
   │
   ├──transient error──► error ──after backoff──► pending      (max 3 attempts total)
   │                         └──out of tries──► failed         (terminal)
   │
   └──paid submit──► submitted ──poll ready──► ok / empty
                         ├──not ready──► submitted (next poll)   (max 3 polls)
                         └──3 polls──► failed: poll_timeout    → next provider

field closed early ──► every non-terminal attempt becomes skipped (reason recorded)
```

`no_input` is how the "a domain learned later unlocks the website crawl" case works. The
website source waits, BetterContact returns `company_domain`, and the next `runFree` crawls
the site. While any paid lookup for the lead is still running, a field with a waiting source
is not closed.

### Phones

1. Every number goes through `libphonenumber` (`src/shared/phone.ts`). Invalid numbers are dropped.
   **A bare national number is only accepted when the lead's country is known.** Without it,
   `8005551234` could be an Indian mobile or a US toll-free line.
2. Numbers without a measured line type go to Twilio. The result is **reused for the same
   number on any lead**, so a number is never paid for twice.
3. FullEnrich already returns the line type, so its phones skip Twilio.
4. Only a confirmed **mobile** counts as a verified phone (WhatsApp-capable).

---

## How the workbook is read and written

`src/storage/xlsx.ts` (`XlsxStore`, using `exceljs`):

- **Load:** every tab is read. Each column is matched by its **header text**, never by
  position. Headers the engine needs but does not find are added at the end of row 1.
- **Save:** the whole workbook is rewritten, first to a hidden temp file and then renamed
  over the old one, so a crash never leaves half a file.
- **Kept as they are:** your own columns, their values, note rows without a LinkedIn URL,
  and the row order. New records go after the existing rows.
- **Crash safety:** the file is saved right after every paid submit and every paid result,
  so a crash cannot make a batch be submitted (and billed) twice, or lose a paid result.
- **Excel open?** If Excel's `~$<name>.xlsx` marker is present, the save stops with an
  error instead of overwriting the file you have open.
- **One run per workbook:** a `<name>.xlsx.lock` file is held during a run. A lock older
  than 6 hours is treated as stale (a crashed run) and taken over.
- **Text stays text:** scraped values starting with `=` are written as text, never as
  formulas. Cells are cut at 32,000 characters (Excel's limit is 32,767).

**Size:** Excel allows about 1 million rows per tab. At 100 leads/day, a month adds roughly
3,000 Leads rows and 24,000 Attempts rows. When a workbook gets slow to open, start a new
search (a new file) for the next period.

---

## Components (file by file)

```
leadengine/
├── README.md            this file (component docs)
├── CLAUDE.md            instructions for Claude sessions
├── .env                 your keys + settings (private, git-ignored)
├── .env.example         template: every key and setting, no values
├── package.json         npm scripts: test, typecheck, search, jobs, sync, usage, daily, scorecard
├── tsconfig.json        type-check only (Node runs .ts directly); covers src, test, scripts
├── inputs/              search definitions
│   ├── meta-ads-buyers.json the current search (used by the daily run)
│   ├── examples/        search-example.json (a search), example.json (a search + known leads)
│   └── archive/         earlier searches (meta-ads-global, digital-marketing-us, marketing-agency-uae)
├── output/              ALL DATA, git-ignored: workbooks, jobs-leads*.json, logs
├── docs/
│   ├── handover/        project state: CURRENT_STATUS, NEXT_STEPS, FEATURE_STATUS, decisions, history
│   │   └── team-playbook/   offline copy of the team playbook page
│   ├── KNOWLEDGE_BASE.md    25 Nov 2026 snapshot (docs/handover/ wins where they differ)
│   └── reference/       ChatGPT buyer-research PDF, project brief .docx
├── src/
│   ├── cli.ts           command line: run | status | show | list | sync | sheet-setup
│   ├── config.ts        every tunable, read from .env with a default
│   ├── discovery/       LinkedIn POSTS → buyers
│   │   ├── discover.ts      orchestrates plan → fetch → gate → location → leads
│   │   ├── planner.ts       Claude Sonnet: queries, seller phrases, target countries
│   │   ├── apify.ts         LinkedIn post search; normalises posts and authors
│   │   ├── intent.ts        free word prefilter + 9-item checklist → points → tier
│   │   ├── gate.ts          Claude Haiku: buyer or seller, need, company, based-in country
│   │   ├── location.ts      weighted location signals → country + confidence + evidence
│   │   └── llm.ts           Claude client: schema-checked JSON + cost of every call
│   ├── jobs/            LinkedIn JOBS → buyers
│   │   ├── run.ts           entry point: fetch per market, judge, write state + sheet tabs
│   │   └── rules.ts         verdicts, one lead per company, sheet marks sent once
│   ├── storage/         the Excel workbook
│   │   ├── workbook.ts      the input file format, search fingerprint, which .xlsx to use
│   │   ├── xlsx.ts          XlsxStore: read / write the workbook, Runs + Inputs tabs
│   │   ├── layout.ts        tab names, headers, record <-> row conversion
│   │   └── store.ts         the record types, Store interface, MemoryStore (tests)
│   ├── sheet/           the Google Sheet mirror
│   │   ├── gsheet.ts        sync workbooks and tabs to the Apps Script web app
│   │   └── sheet-webapp.gs  the Apps Script, pasted into the sheet by hand
│   ├── enrichment/      email + phone for leads (idle: runs use --no-enrich)
│   │   ├── engine.ts        the scheduler: tick(), addLead(s)(), nextDueAt(), triedSummary()
│   │   ├── build.ts         wires the engine from .env (drops components with no key)
│   │   ├── score.ts         owner detection, merging, scoring, done rule
│   │   ├── report.ts        best email/phone per lead, WhatsApp link (result columns + `show`)
│   │   └── sources/
│   │       ├── text.ts          FREE  About + post text
│   │       ├── website.ts       FREE  crawls /, /contact, /contact-us, /about, /about-us
│   │       ├── bettercontact.ts PAID  primary waterfall (email + phone)
│   │       ├── fullenrich.ts    PAID  fallback waterfall (email + phone with line type)
│   │       └── twilio.ts        VALIDATOR  phone line type
│   └── shared/          used by several parts
│       ├── retry.ts         SourceError, decide() retry policy, http() wrapper
│       ├── breaker.ts       circuit breaker per provider
│       ├── phone.ts         normalise + offline line type (libphonenumber)
│       ├── extract.ts       pull emails / phones out of text and HTML
│       └── types.ts         Lead, Found, FreeSource, PaidSource, PhoneValidator
├── scripts/
│   ├── ops/             daily.sh, install-daily.sh, the launchd plist template, apify-usage.ts
│   └── analysis/        scorecard.ts, eval-prefilter.ts, review-wrong-location.ts, probe-jobs.ts
└── test/
    ├── helpers.ts       memory store, fake clock, fake sources/providers
    ├── engine.test.ts   end-to-end engine scenarios
    ├── xlsx.test.ts     real .xlsx files in a temp folder
    ├── discovery.test.ts fake Apify + fake Claude
    ├── intent.test.ts   prefilter and points
    ├── jobs.test.ts     jobs verdicts, company dedupe, marks
    ├── gsheet.test.ts   sheet rows and keys
    └── units.test.ts    retry, http, phone, extract, owner
```

### What each component does

**`engine.ts` (the scheduler).** Holds the whole flow described above. Public functions:
- `addLead(tables, lead, now)` / `addLeads(store, leads)`: add leads and open their `email` and `phone` fields. A LinkedIn URL already present is skipped.
- `tick(engine)`: one pass. Returns `{ open, closed }`.
- `nextDueAt(tables)`: when the next retry / poll / validation is due, so a run knows how long to sleep.
- `triedSummary(tables, leadId, field)`: the audit trail shown in `Email Tried` / `Phone Tried`.

**`workbook.ts` (which file).** `criteria()` normalises service, keywords and locations
(lower-case, trimmed, de-duplicated, sorted). `signature()` hashes that into the 8-character
id. `resolveWorkbook()` returns the existing `*_<id>.xlsx` in `output/`, or the name for a
new one. `validateSpec()` rejects an input with no search or a lead without `linkedin_url`.

**`xlsx.ts` (the workbook).** See [How the workbook is read and written](#how-the-workbook-is-read-and-written).
It also writes the **Inputs** tab from the input file and appends to the **Runs** tab
(`logRun()`).

**`layout.ts` (columns).** Header names and types for every engine tab, and the conversion
between a lead record and its flattened Leads row (lead + both fields' states + result
columns).

**`store.ts` (records + storage interface).** `LeadRec`, `FieldRec`, `AttemptRec`,
`CandRec`, `SpendRec` and the `Store` interface (`load()` / `save()`). `MemoryStore` is for
tests.

**`report.ts` (results).** `leadViews()` turns the candidates into what a person reads: best
value, verified flag, owner, sources, all alternates and the tried trail. `whatsapp()` builds
a `wa.me` link only for a confirmed mobile.

**`retry.ts` (failures).** Every failure becomes a `SourceError` with a `kind`:
`timeout`, `network`, `rate_limit`, `server`, `client`, `auth`, `uncertain`. `decide()`
turns that kind plus the number of tries into "retry after N ms" or "give up". `http()` is
the only way sources call the network. It sets the timeout, maps HTTP codes to kinds, and
marks a failed **money-spending** request (`idempotent: false`) as `uncertain` when the
request may already have reached the provider.

**`breaker.ts` (circuit breaker).** After 5 provider errors inside 10 minutes, the provider is
paused for 30 minutes. While it is paused, leads move on to the next provider instead of
queueing behind a dead one.

**`score.ts` (best value).** `emailOwner()` decides whose address it is: `self` on a name
match, `company` for `info@`, `sales@` and similar, otherwise the source's hint. `merge()`
collapses the same value found by several sources into one entry. `score()` and `isDone()`
are covered in [Choosing the best value](#choosing-the-best-value).

**`sources/bettercontact.ts`.** `POST /api/v2/async` to submit, `GET /api/v2/async/{id}` to
poll. Header `X-API-Key`. The lead id travels in `custom_fields` so results map back.
Keeps only emails the docs call safe to send (`deliverable`, `catch_all`, `catch_all_safe`).
**Submits are not idempotent**: BetterContact bills a resubmitted batch again, which is why
an uncertain submit is never retried.

**`sources/fullenrich.ts`.** `POST /api/v2/contact/enrich/bulk`, then poll `GET …/{enrichment_id}`.
`Authorization: Bearer`. Accepts a LinkedIn URL on its own, so it can take leads that
BetterContact could not (no company name). Returns line type with each phone, and does not
bill landlines.

**`sources/twilio.ts`.** Lookup v2 `Fields=line_type_intelligence`, $0.008 per lookup. Maps
`mobile/personal` to mobile, `landline/fixedVoip/tollFree` to landline, `nonFixedVoip` to voip.

**`sources/website.ts`.** Fetches 5 pages with a 15 s timeout each. If not one page answers,
it raises a retryable error. Contacts found on a website are owned by `company`.

**`sources/text.ts`.** About-section contacts start as `self`. Post contacts start as
`unknown`, because a hiring post often carries someone else's `hr@`.

**`extract.ts`.** Strict on purpose. Explicit markup (`tel:`, `wa.me`, WhatsApp links) is
trusted even when written nationally. In running text, only a `+country` number counts.
Image file names (`logo@2x.png`) and placeholder domains are dropped.

---

## Retry policy

Retries are **bounded**: one call plus at most two retries per source, then the source is
given up and the record moves on.

| Failure | Retry? | Wait |
|---|---|---|
| empty result (source has no data) | never: next source | — |
| input missing (no domain yet) | when the input arrives | — |
| timeout / network | 2 retries | 1 min, then 10 min |
| 429 rate limit | 2 retries | provider's `Retry-After`, otherwise 5 min |
| 5xx server error | 2 retries | 5 min, then 30 min |
| 401 / 403 / other 4xx | never | — (bad key or a bug) |
| paid submit that may have been received | **never** | next provider instead (no double charge) |
| connection refused before sending | 2 retries | safe: nothing reached the provider |
| async result not ready | 3 polls | 2 min, 15 min, 60 min, then `poll_timeout` |
| phone validation error | 2 retries | then the number is kept, unverified |

**Worst case for one lead:** about 3 hours (`LEAD_TIME_BUDGET_MIN`), $0.60
(`LEAD_SPEND_CAP_USD`) and 3 attempts per source. After that the field closes with whatever
was found.

---

## Choosing the best value

All values for a lead × field are merged by normalised value, then scored:

| Signal | Points |
|---|---|
| owner = the person (`self`) / `unknown` / `company` | 40 / 25 / 10 |
| verified (deliverable email, or confirmed mobile) | +35 |
| two or more sources returned the same value | +20 |
| phone country = lead country | +15 |
| mobile | +10 |
| landline | −15 |
| company inbox (email) | −15 |
| same value on 3+ leads (switchboard / agency) | −35 |

Scores are capped to 0–99. The highest score wins, and ties go to verified, then to the
value with more sources.

**A field closes early** only when the winner is verified, is not a company line or inbox,
and scores at least 75 (`doneScore` in `config.ts`). Anything less keeps the hunt going.

---

## Plan A vs Plan B, and money guards

| Setting (`.env`) | Default | Meaning |
|---|---|---|
| `ENRICH_PAID` | on | `off` = free sources only: post/About text and the company website, never BetterContact, FullEnrich or Twilio, whatever keys are set. The daily run uses `off` |
| `ENRICH_PAID_TIERS` | `hot,strong` | paid lookups only for leads whose best post is one of these tiers (others are `skipped: tier`). A lead pasted in by hand is always allowed |
| `PHONE_POLICY` | `high_score` | `all` = **Plan A**, a phone on every lead. `high_score` = **Plan B**, a phone only when `Score >= HIGH_SCORE` |
| `HIGH_SCORE` | 70 | threshold for Plan B |

**Company website without a link (27 Nov 2026).** Most leads name their company but give no
website, so the free crawl had nothing to read. The `website` source now tries up to 4 domains
built from the company name (the lead's country domain first, then `.com`: "Natura Labs LLC",
AE → `naturalabs.ae`, `natura-labs.ae`, `naturalabs.com`, `natura-labs.com`) and accepts one only
when its homepage answers, is not a parked or link page, and shows the company name. The site
found is saved as the lead's `company_domain`, and its contact pages are read. Calendly,
Linktree, shorteners and social links never count as a company website.
| `LEAD_SPEND_CAP_USD` | 0.60 | a paid call that would push one lead past this is skipped (`lead_spend_cap`) |
| `DAILY_SPEND_CAP_USD` | 35 | over this, paid calls wait for the next day. **Counted per workbook** |
| `CREDIT_USD` | 0.049 | price of one credit (BetterContact Pro). An email costs 1 credit, a mobile 10 |
| `LEAD_TIME_BUDGET_MIN` | 180 | a lead closes with what it has after this many minutes |

Even under Plan A, the engine skips the paid phone lookup when a free source already gave a
verified personal mobile. Spend is recorded per call in the **Spend** tab and per run in **Runs**.

Retry counts, backoff, poll schedule, circuit breaker and the done score are in
`src/config.ts`.

---

## CLI

| Command | Does |
|---|---|
| `node src/cli.ts run <input.json>` | picks or creates the workbook for the input's search, **searches LinkedIn for buyers** (discovery), appends them and the input's own leads, and enriches until every lead is closed |
| `node src/cli.ts run <input.json> --no-discover` | the same without the LinkedIn search: only leads from the input / Leads tab |
| `node src/cli.ts run <input.json> --replan` | make a fresh query plan instead of reusing the one saved in the workbook |
| `node src/cli.ts run <input.json> --rejudge` | judge again, with today's rules, the stored posts that were dropped (not the clear `wrong_location` ones). AI cost only, no Apify call |
| `node src/cli.ts run <input.json> --once` | the same, but a single pass (for a scheduler such as cron) |
| `node src/cli.ts status <input.json \| file.xlsx>` | counts per field and state, total spend per source |
| `node src/cli.ts show <input.json \| file.xlsx> <lead_id>` | best email + phone, why the field closed, and everything tried |
| `node src/cli.ts list` | every workbook in `output/`: its service, keywords, locations, number of leads and runs |
| `node src/cli.ts sheet-setup` | makes `SHEET_SECRET` and `output/sheet-webapp.gs` for the Google Sheet ([setup](#google-sheet-copy)) |
| `node src/cli.ts sync [input.json \| file.xlsx]` | first fills the Google Sheet's local copy, `output/google-sheet-copy.xlsx` (same tabs and columns, every row on every sync, no network: the rows are there even when the Sheet cannot be written), then writes the leads to the database (`DATABASE_URL`, table `leads`: every workbook's leads plus the LinkedIn job leads), then pushes every workbook (or one) and the job leads to the Google Sheet and prints the new row numbers. Only new or changed Sheet rows are sent (`output/sheet-sent.json`), job rows included, so rows a failed call left out arrive on the next sync; `--full` sends every row again; `--no-db` / `--no-sheet` leave one out. Any failure (copy, database or Sheet) ends with exit 1. `run` does this by itself unless `--no-sync` |
| `node src/cli.ts db-setup` | creates or updates the database's `leads` table (new columns are added, nothing is dropped) and prints its row count |

Errors are printed as one line starting with `error:` (for example a missing input file, or
the workbook being open in Excel).

---

## LinkedIn Jobs

A second lead source, separate from the post search: companies posting a **freelance,
contract or part-time** Meta ads / paid social job are buyers of the work.

```bash
node src/jobs/run.ts r86400        # last 24 hours (r604800 = last week)
node src/jobs/run.ts --geos=UAE,USA r604800
node src/jobs/run.ts --no-fetch --backfill   # no Apify call: resend every filtered-out job to the sheet
node src/jobs/run.ts --rejudge     # judge every stored job again with today's rules (AI cost only)
```

| Step | What |
|---|---|
| Fetch | `curious_coder~linkedin-jobs-scraper`, 8 keywords × markets (`GEOS`: Worldwide, USA, UK, Canada, UAE, Australia, Saudi Arabia), contract / part-time / temporary, newest first. One Apify run per market, started and polled (run-sync stops at 5 minutes; parallel runs were aborted) |
| Judge | Claude Haiku: employer type, engagement, main role, language, country, first DM. Rules in `src/jobs/rules.ts` (tested) |
| Verdicts | `keep` · `repeat_company` (a company already kept: one company is one DM) · `recruiter` · `fulltime` · `internship` · `off_topic` · `excluded_location` · `unclassified` |
| Store | `output/jobs-leads.json`: every job judged (with the raw job), so none is paid for twice, plus `marks` (what was last written to a row's Fit cell) |
| Sheet | Job leads in **Leads** since 18 Dec 2026 (Priority "4 - LinkedIn job", Fit in "Tier", Job Link as the post link, "Poster Profile" / "Company LinkedIn" appended; `run.sh` passes `--leads-later` so the sync step sends them with the post leads). Earlier ones stay in **Jobs - Freelance & Contract** (keeps, Fit Strong / Possible). **Jobs - Filtered Out** (everything dropped, with "Dropped Because") |

Rows that a stricter re-check no longer keeps are **marked** in the Fit column ("Weak - skip
(…)"), never deleted. Rows kept by the first, looser check of 3 Nov 2026 that were never
judged again are marked "Unreviewed - check by hand". Each mark is sent once.

Jobs do not go through the engine: no Spend tab, no daily cap, no enrichment.

## Server run (production, 13 Dec 2026)

The job is `scripts/ops/run.sh`, started twice a day (09:30 and 21:30 IST), either by the
systemd timer in `deploy/` on a server or by the GitHub Actions workflow `.github/workflows/leads.yml`
(13 Dec 2026; never both). Setup, keys, moving the data and everyday commands:
[docs/handover/DEPLOY.md](docs/handover/DEPLOY.md). One run:

1. `scripts/ops/apify-usage.ts`: at the monthly limit the paid steps are skipped, the sync still runs
2. posts of the last 12 hours (`RUN_WINDOW_HOURS`; the owner's frame, 13 Dec 2026). The runs are
   12 hours apart, so every hour is searched once; a fixed 48 h window would buy most posts three or four times.
   A late run, or one after a failed run, reaches back to the last successful run (`RUN_CATCH_UP`, at most 48 h)
3. LinkedIn Jobs of the same 12 hours (`RUN_JOBS`)
4. `node src/cli.ts sync`: the Sheet's local copy `output/google-sheet-copy.xlsx` first, then the database, then the Google Sheet. A failure of any of them fails the step, so it is tried again after 15 min (free) and alerts if that fails too
5. a failed step is tried once more after 15 minutes, only that step plus the sync; the run fails only if the retry fails too.
   The retry reaches back to the same start of the window and shares the run's Apify budget
6. healthchecks.io pings (`HEALTHCHECK_URL`); one log per run in `output/logs/`

| Setting | Default | What it does |
|---|---|---|
| `DATABASE_URL` | empty | Postgres URL for the `leads` table (Supabase: add `?sslmode=require`). Empty = no database sync |
| `HEALTHCHECK_URL` | empty | healthchecks.io ping URL: start / success / fail with the log's end |
| `RUN_INPUT` | `inputs/meta-ads-buyers.json` | the search file the server runs |
| `RUN_WINDOW_HOURS` | 12 | posts and jobs of the last N hours in every run |
| `RUN_CATCH_UP` | on | posts and jobs each remember when their last successful run started (`output/.window-posts`, `.window-jobs`). A run that starts late, or follows a failed or skipped run, searches back to that moment instead (whole hours for posts; 5 min late still counts as on time). `off` = always exactly `RUN_WINDOW_HOURS` |
| `RUN_SLOTS` | 09:30,21:30 | GitHub Actions starts the workflow every hour; only the first start after each of these IST times runs (`scripts/ops/due.ts`), the others stop in about a minute. Fixed cron times were started up to 7 h late or not at all (Dec 2026). A run started by hand always runs and counts for a slot up to an hour later |
| `RUN_SKIP_SEEN` | on | a run that starts soon after the last successful one searches only the new hours (plus 1 h of overlap) instead of buying the same posts and jobs again. `off` = always the full window; hours typed into the GitHub form switch it off for that run |
| `USD_INR` | 92 | rupees per dollar, for the cost per lead in the run summary |
| `RUN_WINDOW_MAX_HOURS` | 48 | catch-up never reaches further back than this (the oldest a lead may be). The run's Apify budget still caps a long catch-up |
| `RUN_CONSOLE` | full | `steps` = only the `== ` step lines on screen; the log file keeps everything. GitHub Actions uses `steps`: a public repo's run console can be read by anyone |
| `RUN_JOBS` | on | `off` = posts only |
| `RUN_RETRIES`, `RUN_RETRY_DELAY_MIN` | 1, 15 | a failed step is tried again this many times, after this many minutes. First try + retry together stay within `APIFY_RUN_BUDGET_USD`; a retried search is billed again by Apify for the posts it returns, but saved posts are not judged by the AI again |

The database holds the leads only, one row per `lead_key` (post URL, or job id for job leads):
source, category (buyer / agency_partnership / job_board / job / manual), priority, name, headline,
company, country, profile and company links, post link, emails, phones, need, why, first DM, post
text, posted and found times. The pipeline writes only these columns and never deletes a row.

## Daily run

The Mac's launchd job (before the server). `scripts/ops/daily.sh` runs, in order: `scripts/ops/apify-usage.ts` (this month's Apify spend vs the
account's limit), the post search for the last 24 hours (`inputs/meta-ads-buyers.json --once
--no-enrich`), then the jobs for the last 24 hours. Output: `output/daily-YYYY-MM-DD.log`.

- It finds the project folder and Node by itself (`~/.local/node` or Homebrew).
- When the Apify limit is reached, the paid steps are skipped.
- A failed step is written in the log, and the Mac shows a notification.

Install it once, from Terminal (runs at 9:30, or at wake-up if the Mac was asleep):

```bash
bash scripts/ops/install-daily.sh
```

It refuses to install when the project is under Desktop, Documents or Downloads: macOS does
not let background jobs read those folders. Uninstall:
`launchctl bootout gui/$(id -u)/com.harish.leadengine.daily`.

`node scripts/analysis/scorecard.ts output/<workbook>.xlsx` shows what each search phrase brought.

---

## Tests

```bash
npm test          # node --test: memory store, fake clock, fake providers, real temp .xlsx files
npm run typecheck
```

| File | Proves |
|---|---|
| `engine.test.ts` | a broken source does not stop the record · a company inbox does not stop the hunt · retries stop at 3 · a 401 is never retried · an uncertain paid submit is sent once and FullEnrich takes over · poll timeout moves on · Plan A vs B phone policy · a free verified mobile skips the paid phone lookup · a domain from a paid provider unlocks the website crawl · the spend cap · pasted rows are adopted and duplicates flagged |
| `xlsx.test.ts` | a new workbook gets every tab and header · a full run writes results and a fresh process resumes from the file · same search (any order / case) appends to the same file, a new search makes a new file · pasted rows, reordered columns, your own columns and note rows survive · one Runs row per run · refuses to save while Excel has the file open · scraped text stays text and long text is cut |
| `discovery.test.ts` | post normalising (person + company page) · location weights and generic domains · the "our Dubai clients" trap · a full discovery: buyers kept, sellers / job ads / wrong location / unknown location dropped, one lead per author, AI skipped when free signals settle it · a second run reuses the plan and re-judges nothing · `LOCATION_UNKNOWN=keep` · the daily budget limits queries · Apify's hidden free-plan error · plan and posts saved in the workbook and read back |
| `units.test.ts` | retry decisions · http error mapping · phone parsing · extraction · email owner |
| `jobs.test.ts` | job verdicts · one lead per company (LinkedIn page or name) · re-check marks sent once |

No test calls a real API or spends money.

---

## Adding a new source

**Free source**: implement `FreeSource` from `src/shared/types.ts`:

```ts
export const mySource: FreeSource = {
  name: 'mysource',
  fields: ['email', 'phone'],
  inputKey: (lead) => lead.company_domain,   // null = input missing → no_input
  async run(lead) {
    return [{ field: 'email', value: '…', owner: 'company', note: 'where it came from' }];
  },
};
```

Then add it to `free: [...]` in `src/enrichment/build.ts`. Throw `SourceError` for failures and the
retry policy applies by itself.

**Paid source**: implement `PaidSource` (`canTake`, `estimateUsd`, `submit`, `poll`) and add
it to `paid` in `src/enrichment/build.ts`. **The position in that array is the waterfall order.** Send
money-spending calls with `http(url, { idempotent: false })`.
