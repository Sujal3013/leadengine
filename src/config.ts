// Every number that decides cost or how long a lead stays open lives here, so the
// pilot can tune it from .env without touching engine code.

export type PhonePolicy = 'all' | 'high_score';

function num(key: string, fallback: number): number {
  const v = process.env[key];
  if (v === undefined || v === '') return fallback;
  const n = Number(v);
  if (!Number.isFinite(n)) throw new Error(`${key} must be a number, got "${v}"`);
  return n;
}

function phonePolicy(): PhonePolicy {
  const v = process.env.PHONE_POLICY ?? 'high_score';
  if (v !== 'all' && v !== 'high_score') throw new Error(`PHONE_POLICY must be all | high_score, got "${v}"`);
  return v;
}

export function loadConfig() {
  return {
    // Plan A = 'all', Plan B = 'high_score'
    phonePolicy: phonePolicy(),
    highScore: num('HIGH_SCORE', 70),

    // One original call + 2 retries per source. Never more.
    maxTries: num('MAX_TRIES', 3),
    // Delay before retry n (index 0 = first retry). Retry-After from the provider wins.
    backoffMs: {
      timeout: [60_000, 600_000],
      network: [60_000, 600_000],
      rate_limit: [300_000, 300_000],
      server: [300_000, 1_800_000],
    } as Record<string, number[]>,
    // Async providers: when to look for results after submitting. After the last
    // poll the attempt is failed and the next provider gets the lead.
    pollScheduleMs: [120_000, 900_000, 3_600_000],

    leadTimeBudgetMs: num('LEAD_TIME_BUDGET_MIN', 180) * 60_000,
    leadSpendCapUsd: num('LEAD_SPEND_CAP_USD', 0.6),
    dailySpendCapUsd: num('DAILY_SPEND_CAP_USD', 35),
    creditUsd: num('CREDIT_USD', 0.049),
    // ENRICH_PAID=off: free sources only (post/About text, company website, guessed from the
    // company name when there is none). No BetterContact, FullEnrich or Twilio call is made.
    enrichPaid: (process.env.ENRICH_PAID ?? 'on') !== 'off',
    // Paid lookups only for leads of these tiers (from the posts' points). A lead pasted in by
    // hand has no tier and is always allowed.
    enrichPaidTiers: (process.env.ENRICH_PAID_TIERS ?? 'hot,strong').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean),

    // 5 errors inside 10 min pauses a provider for 30 min; other sources keep going.
    breaker: { errors: 5, windowMs: 600_000, openMs: 1_800_000 },

    // A field closes early only when its best candidate is verified, not a
    // company line/inbox, and scores at least this.
    doneScore: 75,
    concurrency: 8,

    // ---- discovery: search -> LinkedIn posts -> buyers in the target locations
    discovery: {
      plannerModel: process.env.PLANNER_MODEL ?? 'claude-sonnet-5-5',
      gateModel: process.env.GATE_MODEL ?? 'claude-haiku-5-5',
      // Apify bills per post returned, so these four are the discovery budget dial.
      // Place-bound queries: keyword set AND ("Dubai" OR "UAE"). The most UAE leads per dollar
      // on live runs, so they run first.
      queryLimit: num('DISCOVERY_QUERY_LIMIT', 12),
      maxPostsPerQuery: num('DISCOVERY_MAX_POSTS_PER_QUERY', 10),
      // Location-free queries: posts found by meaning from anywhere, kept when the author's
      // profile is in a target place. Only ~3% of these were UAE authors on a live run.
      globalQueryLimit: num('DISCOVERY_GLOBAL_QUERY_LIMIT', 6),
      globalMaxPostsPerQuery: num('DISCOVERY_GLOBAL_MAX_POSTS', 20),
      // How well the WHOLE post's topic matches the service and phrases (0-100), separate from
      // buying intent. Below this the post is off_topic.
      minRelevance: num('MIN_RELEVANCE', 40),
      // Buyer signals that make a lead. ask = asks for an agency / freelancer (always on);
      // hiring = a company hiring in-house for this work; pain = an owner describing the problem.
      // HIRING_LEADS=on | off | secondary. secondary (owner, 14 Dec 2026): a company hiring an
      // employee for this work in-house is not a buyer, but is worth a pitch ("a freelancer /
      // agency instead of a hire"): verdict hiring_lead, Priority "3 - Hiring", its own Sheet tab.
      // The first GitHub run that day made 1 lead from ~257 posts; one 12 h phrase alone
      // ("hiring a performance marketer") brought 42 such posts.
      hiringLeads: !['off', 'secondary'].includes(process.env.HIRING_LEADS ?? 'on'),
      hiringSecondary: (process.env.HIRING_LEADS ?? 'on') === 'secondary',
      painLeads: (process.env.PAIN_LEADS ?? 'on') !== 'off',
      postedLimit: process.env.DISCOVERY_POSTED_LIMIT ?? '48h',   // how far back to search: 24h | 48h (any Nh) | week | month (owner, 12 Dec 2026: 24-48 h)
      // When the author's profile (location, company) is bought. with_post: with every post
      // ($0.002 post + $0.002 profile). after_gate: posts come without it ($0.002), the AI judges
      // them, and only authors whose post passed are looked up ($0.004 each, profile or company).
      // On the Oct-Nov month 59% of bought posts were from excluded countries and ~4% passed the
      // AI, so after_gate is estimated ~40% cheaper. Prices read from Apify on 29 Nov 2026.
      profileFetch: (process.env.PROFILE_FETCH ?? 'after_gate') === 'with_post' ? 'with_post' as const : 'after_gate' as const,
      profileMode: (process.env.PROFILE_FETCH ?? 'after_gate') === 'with_post' ? process.env.APIFY_PROFILE_MODE ?? 'main' : 'short',
      apifyUsdPerPost: (process.env.PROFILE_FETCH ?? 'after_gate') === 'with_post' ? num('APIFY_USD_PER_POST', 0.004) : num('APIFY_USD_PER_SHORT_POST', 0.002),
      profileUsd: num('APIFY_USD_PER_PROFILE', 0.004),
      // A second (and if needed third) AI reading for posts whose verdict decides a lead: the
      // ones that pass, and strong-intent ones that are dropped. Same posts judged twice
      // flipped 9% of verdicts (390 posts, 26 Nov). The majority wins.
      secondOpinion: (process.env.GATE_SECOND_OPINION ?? 'on') !== 'off',
      // Posts per phrase follow results: a phrase searched on 2+ days with 40+ posts and no lead
      // gets QUERY_YIELD_MIN_POSTS. It is never removed, so it can still prove itself.
      // On since 15 Dec 2026: the owner asked that the money follow the phrases that bring leads
      // (60% of the posts of a month came from phrases that never made one).
      queryYield: (process.env.QUERY_YIELD ?? 'on') !== 'off',
      queryYieldMinPosts: num('QUERY_YIELD_MIN_POSTS', 10),
      // The search learns from its runs (memory.ts; owner, 15 Dec 2026). New phrases come at most
      // LEARN_PER_DAY a day and are searched for LEARN_TRIAL_POSTS posts until they make a lead or
      // are dropped: at most 8 x 10 posts = $0.16 a run, plus one Claude Sonnet call a day.
      learn: (process.env.LEARN ?? 'on') !== 'off',
      learnTrialPosts: num('LEARN_TRIAL_POSTS', 10),
      learnMaxTrials: num('LEARN_MAX_TRIALS', 8),
      learnPerDay: num('LEARN_PER_DAY', 3),
      // The owner's rules (3 Dec 2026): a lead is a post at most this many days old (older posts
      // are recorded as too_old, without an AI call, and older leads leave the Leads tab), and
      // recruiters' / job pages' posts are secondary leads after the buyers' own asks.
      // 7 on 3 Dec, then 1 the same day, then 2 on 12 Dec: the owner wants posts 24-48 hours old at most.
      leadMaxAgeDays: num('LEAD_MAX_AGE_DAYS', 2),
      // The team works remotely from India in English and Hindi (owner, 3 Dec 2026): a post that
      // wants a provider in a given place (based there, local, on-site) or one that speaks another
      // language is not a lead. OK_LANGUAGES = the languages a post may require.
      // No gambling or illegal work (owner, 3 Dec 2026: "strictly"). GAMBLING_MIXED=keep would let
      // through agencies that only list gambling among many client sectors.
      allowMixedGambling: (process.env.GAMBLING_MIXED ?? 'drop') === 'keep',
      // Legal but high-risk sectors (forex / CFD / crypto / futures trading, nutra / COD supplements):
      // kept unless HIGH_RISK=drop. The AI first called a forex broker "gambling-adjacent" (3 Dec 2026).
      dropHighRisk: (process.env.HIGH_RISK ?? 'keep') === 'drop',
      // Where the team is: a post that wants its provider in this country can be served
      // (India became a target market on 12 Dec 2026, and the team works from India).
      homeCountry: (process.env.HOME_COUNTRY ?? 'IN').trim().toUpperCase(),
      // No job postings from these countries, only freelance, project and agency work (owner, 15 Dec
      // 2026, about India: 15 of the 16 in-house hiring leads of that day's run were Indian jobs).
      noJobsFrom: (process.env.NO_JOBS_FROM ?? 'IN').split(',').map((s) => s.trim().toUpperCase()).filter((s) => s && s !== 'NONE'),
      // The mix of a run's leads (mix.ts; owner, 16 Dec 2026: "40% India and 60% foreign, count above
      // 10"): the home country's share at most, unless the run would end below LEADS_MIN_PER_RUN.
      // 0 = no leads from the home country at all (owner, 17 Dec 2026: "my manual lead generation team
      // is already able to find India based leads"): its posts and jobs are dropped like an excluded
      // country's, its leads are worth nothing to a phrase, and every search leaves out its words.
      homeMaxShare: Math.min(1, Math.max(0, num('HOME_MAX_SHARE', 0))),
      leadsMinPerRun: num('LEADS_MIN_PER_RUN', 11),
      okLanguages: (process.env.OK_LANGUAGES ?? 'en,hi').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean),
      jobBoardLeads: (process.env.JOB_BOARD_LEADS ?? 'on') !== 'off',
      // Buyer-intent points (discovery/intent.ts, 0-19): 12+ hot, 8-11 strong, 5-7 review.
      // Below this the post is low_score.
      minIntentPoints: num('MIN_INTENT_POINTS', 5),
      // Agencies asking for a freelance media buyer for THEIR clients: kept, typed
      // agency_partnership, and shown in their own sheet tab. AGENCY_LEADS=off drops them.
      agencyLeads: (process.env.AGENCY_LEADS ?? 'on') !== 'off',
      // Free word rules that drop clear job seekers, CV requests, sellers and courses
      // before the AI call. PREFILTER=off sends every post to the AI.
      prefilter: (process.env.PREFILTER ?? 'on') !== 'off',
      // A lead is kept only when its location is proven: country in the targets with at
      // least this confidence. With LOCATION_UNKNOWN=keep, leads with no location signal pass too.
      minLocationConfidence: num('LOCATION_MIN_CONFIDENCE', 0.5),
      keepUnknownLocation: (process.env.LOCATION_UNKNOWN ?? 'reject') === 'keep',
      // author_or_post: keep when the author is based in a target place OR the post is about one
      // (names it, or the AI places the work/business there). author: only where the author is based.
      locationMatch: (process.env.LOCATION_MATCH ?? 'author_or_post') === 'author' ? 'author' as const : 'author_or_post' as const,
      // Each kept person's most recent LinkedIn post (Apify, ~$0.002 a post, 2 per person).
      lastPostLookup: (process.env.LAST_POST_LOOKUP ?? 'on') !== 'off',
      gateConcurrency: num('GATE_CONCURRENCY', 5),
      // Apify's free plan allows 5 runs at once; 4 searches plus a slow or stuck run hit the
      // limit on 3 Dec 2026 ("concurrent-runs-limit-exceeded", 5 phrases lost).
      fetchConcurrency: num('FETCH_CONCURRENCY', 3),
      // The sandhive LinkedIn index, filtered to the target countries at search time.
      indexSource: (process.env.INDEX_SOURCE ?? 'on') !== 'off',
      indexQueryLimit: num('INDEX_QUERY_LIMIT', 20),
      indexMaxPosts: num('INDEX_MAX_POSTS', 25),
      indexUsdPerPost: num('INDEX_USD_PER_POST', 0.00025),
    },
  };
}

export type Config = ReturnType<typeof loadConfig>;
