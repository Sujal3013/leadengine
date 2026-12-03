# leadengine: results, analysis and open problems (brief for an outside reviewer)

You are reviewing a working lead-generation tool. Read the context, the constraints and the
measured results, then propose concrete enhancements. Every number below comes from real runs
unless it is marked "estimate". Do not re-open the constraints in section 2.

## 1. Business context

- The owner runs a Meta ads (Facebook/Instagram ads) agency. His team wins clients by LinkedIn DM.
- The tool finds LinkedIn posts and LinkedIn job listings in which a business, or another agency,
  wants an OUTSIDE Meta ads freelancer, media buyer or agency. It scores each lead, writes it to a
  local Excel workbook and mirrors it to a Google Sheet that the team works from.
- Target: 10–15 qualified leads per day now (50/day discussed). Today: about 0.5 per day from posts.
- Current scope: phrases + parameters in, LinkedIn leads (with contact details) out to Excel/Sheet.
  Outreach (DM sending, follow-ups, email sending) is out of scope for now.

## 2. Constraints (decided by the owner, not open for change)

- LinkedIn only (Upwork rejected; no Slack). No database: Excel workbooks plus the Google Sheet.
- Any country EXCEPT India, Pakistan, Bangladesh and Sri Lanka.
- Only buyers of outside help. No sellers, no recruiters or staffing firms, no full-time in-house hiring.
- The owner must be able to see everything the filter dropped, with a plain-words reason.
- No LinkedIn account or cookies are used (no account risk): data comes from Apify actors.
- Money is not the main criterion for contact finding (coverage and correctness are), but every
  paid call is logged and capped, and paid calls that bill are never retried on an uncertain failure.
- Stack: TypeScript on Node 24+, no build step; AI via the Claude API (Haiku for judging, Sonnet for
  planning) with zod schemas. The AI answers facts and yes/no questions; code computes the scores.

## 3. How the pipeline works

Posts (`src/discovery/`):
1. Input file: a service description, ~70 exact buyer phrases ("looking for a meta ads freelancer",
   "recommend a facebook ads agency", "our roas dropped"...), excluded countries.
2. Fetch: each phrase is searched in quotes with the Apify actor harvestapi/linkedin-post-search,
   newest first, last 24 h (daily run) or a week/month, up to 50 posts per phrase, with the author's
   profile (location, headline, company).
3. Free filters: author country by weighted signals (profile 0.6, company HQ 0.5, phone code 0.4,
   website ccTLD 0.3); an excluded country is dropped before any AI call. Word rules drop clear job
   seekers, CV requests, sellers and courses; any buyer's ask in the text skips them.
4. AI gate (Haiku): relevance 0–100, author role (buyer / hiring company / recruiter / seller / job
   seeker), signal (ask / hiring / pain), who they want (freelancer / agency / either / employee), and a
   9-item yes/no checklist. Code adds points: wants outside help +4, decision-maker +3, own business +2,
   paid engagement +2, specific problem +2, budget/timing +2, invites contact +2, asks for proof +1,
   Meta-specific +1. Tiers: hot 12+, strong 8–11, review 5–7, dropped below 5.
5. One lead per author (a newer qualifying post updates it). The AI also writes a first DM.

Jobs (`src/jobs/`): Apify curious_coder/linkedin-jobs-scraper, 8 keywords × 7 markets (Worldwide, USA,
UK, Canada, UAE, Australia, Saudi Arabia), contract/part-time/temporary URL filter, last 24 h, up to 100
per keyword. A free pre-check, then a Haiku judge (employer type, engagement, role, whether it is a
salaried fixed-term job, how much of the job is paid ads), then one lead per company.

Contacts (`src/enrichment/`): per lead and field (email, phone): free sources first (About/post text;
the company website's home/contact/about pages; if no website, a domain guessed from the company name
and accepted only when the homepage shows that name), then paid waterfalls one at a time
(BetterContact, then FullEnrich; both take LinkedIn URL + name + company), then Twilio line type.
Each value is scored: own (+40), provider-verified (+35), two sources agree (+20), lead's country
(+15), mobile (+10); landline (−15), company inbox like info@ (−15), number shared by 3+ leads (−35).
Paid lookups run only for Hot/Strong leads; the daily run is set to free sources only.

Prices (Apify free tier, read from the API): post $0.002 + author profile $0.002 (so $0.004 per post),
job $0.002, empty query $0.001. AI: about $0.0007 per judged post, $0.00035 per judged job.
BetterContact (Pro, Oct price): email ~$0.049, mobile ~$0.49.

## 4. Measured results

Posts, one-month backfill (3 Oct – 3 Nov), 70 phrases:
| Metric | Value |
|---|---|
| Posts bought → leads | 1,045 → 17 (3 hot, rest strong/review) |
| Spend | $5.31 total: Apify $4.93 (93%), AI $0.30 → $0.31 per lead |
| Dropped for excluded country (paid, dropped before AI) | 612 (59%): IN 396, PK 113, BD 103 |
| Phrases with zero leads | 43 of 70, holding 631 posts (60%); all 17 leads came from 14 phrases |
| Posts containing the exact quoted phrase | 513 of 1,045 (49%); the other half still gave 8 of the 17 leads |
| Same post paid twice via two phrases | ~15% (estimate from spend vs unique posts) |
| Other verdicts | off_topic 274, seller 67, job board 36, not English 17, in-house hiring 8 |

Daily run, 24 h, 27 Nov: 69 phrases → 55 posts → 0 leads ($0.23); 33 of 55 excluded country.

AI consistency: re-judging 390 stored dropped posts with the same rules changed 36 verdicts (9%);
3 became keeps (1 clearly good, 2 doubtful: a headhunter's LinkedIn Ads job scored "hot 12"; an in-house
style job description). One post failed because the model returned an enum value outside the schema.

Jobs, 24 h, 27 Nov:
| Metric | Value |
|---|---|
| Fetched / new | 1,844 / 1,709, Apify ≈ $3.7, AI $0.60 |
| Full-time despite the contract/part-time filter | 958 (56%) |
| Kept by the first rules | 45 (8 Strong); many were 12-month fixed-term or maternity-cover jobs at large companies, an intern, generalist marketing roles; 14 of 45 not in English |
| Kept by the stricter rules (29 Nov, re-judged) | 12 |

Jobs per keyword (27 Nov):
| Keyword | Jobs | Kept (first rules) | Strong | Full-time |
|---|---|---|---|---|
| media buyer | 382 | 11 | 5 | 278 |
| paid social | 379 | 3 | 0 | 111 |
| performance marketing | 270 | 7 | 0 | 202 |
| facebook ads | 254 | 13 | 2 | 155 |
| meta ads | 180 | 7 | 0 | 55 |
| meta ads specialist | 102 | 3 | 1 | 77 |
| paid media | 96 | 1 | 0 | 47 |
| freelance media buyer | 37 | 0 | 0 | 33 |

Contacts (17 post leads; 12 of them Hot/Strong; all are personal profiles):
| | Before (free sources) | After website-from-name (free) |
|---|---|---|
| Leads with an email | 4 (one was a Calendly address) | 7 |
| Leads with a phone | 0 | 3 |
| Company domain known | 2 | 10 |
| Hot/Strong with an email | — | 3 of 12 (1 personal) |
| Hot/Strong with a phone | — | 1 of 12 (a company number) |
Paid providers have been measured on one lead only (31 Oct: verified email + phone). Job leads: 16 of
93 name the poster; 13 of 93 job descriptions contain an email.

## 5. Already changed (26–29 Nov)

- Company-level dedupe for jobs; sheet marks sent once; dead settings removed; project restructured.
- Link-in-bio/booking/social links never count as a company website; company website guessed from
  the name; a free source runs again when its input changes; paid lookups only for chosen tiers;
  free-only switch for the daily run; job-post emails extracted.
- Jobs: free pre-check (internship labels/titles; "Full-time" label with no freelance/part-time words),
  stops ~1,070 of 2,313 stored jobs before the AI; stricter judge (fixed-term employee contracts out,
  paid ads must be a main or named duty); fetched jobs saved immediately, checkpoints while judging.

## 6. Open problems (ranked by business impact)

1. **Volume.** Posts give about 0.5 lead/day; jobs about 12 per run with the stricter rules (one run).
   How to reach 10–15 qualified leads/day inside the constraints?
2. **Paying for posts we throw away.** 59% of bought posts are from excluded countries. The post actor
   has no location filter; half of the per-post price is the author profile. Options considered: fetch
   without profiles, judge, then fetch profiles only for survivors; a country-filtered index source
   (sandhive, ~$0.25/1,000 posts, small volume); query wording.
3. **Phrase portfolio.** 60% of posts came from phrases that never produced a lead, after one month
   and only 17 leads. How should budget move between phrases without killing exploration?
4. **AI verdict stability (9% flips)** and loose checklist items (LinkedIn Ads counted as Meta).
5. **Jobs noise.** Broad keywords bring mostly full-time and off-topic jobs; non-English jobs; whether
   to keep agencies hiring for their clients; how to rank "Possible" jobs.
6. **Contact coverage for the best leads.** Free sources mostly yield company inboxes. Personal email and
   mobile need paid providers, never measured at scale. Job leads usually lack a named person (a
   decision-maker lookup is not built). Company-page leads have no person at all.
7. **Contact correctness.** Free-found emails are not verified; a guessed domain can belong to a
   same-name company; no feedback from real outreach (bounces, replies) flows back yet.
8. **Operations.** The Apify account is on a $5/month free plan and one full run used $4.06. Workbook is
   rewritten whole on every save; the sheet sync resends every post (Apps Script has a 6-minute limit).

## 7. What I want from you

For each open problem: (a) the change you recommend, specific enough to implement; (b) the expected
effect, labelled as an estimate, and how to measure it with the data the tool already stores (Posts tab
with verdicts per query; jobs state with raw job JSON; Candidates/Attempts tabs); (c) cost per day;
(d) risks, especially anything that could drop real buyers silently. Then give one ordered plan for the
next two weeks. Prefer changes that keep the "what was dropped and why" view intact. If a constraint in
section 2 blocks the best answer, say so and give the best answer inside it.
