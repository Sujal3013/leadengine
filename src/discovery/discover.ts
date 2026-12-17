// Discovery: search -> LinkedIn posts -> real buyers in the target locations -> leads.
//
// Stage 1, qualify posts (nothing is enriched yet):
//   1. plan      one query per buyer phrase (the user's own + paraphrases), place-bound
//                first. Made once per workbook (Claude Sonnet), saved in the Inputs tab.
//   2. fetch     posts per query, newest first (Apify), a few queries at a time; new
//                posts only; saved as soon as they arrive (they are paid for)
//   3. gate      buyer or seller? which phrase does it match in meaning? where is the
//                author, and where is the need? (Claude Haiku), newest post first
//   4. location  author signals (profile, company offices, website domain, phones, the
//                AI's "based in") and, by default, the place the post says the work is for
// Stage 2, only for the posts that passed:
//   5. leads     one per author, holding their NEWEST qualifying post
//   6. last post each new person's most recent LinkedIn post (Apify)
// The enrichment engine then finds emails and phones for these leads.
//
// Every post is recorded in the Posts tab with its verdict and reason, kept or not.
import type { Config } from '../config.ts';
import { addLead, normalizeUrl, type NewLead } from '../enrichment/engine.ts';
import { ApifyRunError } from '../shared/apify-run.ts';
import type { RunBudget } from '../shared/budget.ts';
import { isLinkService } from '../shared/extract.ts';
import type { LeadRec, PostRec, Store } from '../storage/store.ts';
import type { InputSpec } from '../storage/workbook.ts';
import { activityId, authorPage, dedupeKey, normUrl, type FetchIndexPosts, type FetchLatestPosts, type FetchPosts, type FetchProfiles, type Post } from './apify.ts';
import { classify, type GateResult } from './gate.ts';
import { prefilter, score } from './intent.ts';
import { AiUnavailableError, type Llm } from './llm.ts';
import { abroadQuery, activeLearned, answeredByShorter, deeper, forgetHome, learnAbroad, learnNarrowing, promise, recordKey, recordOf, rememberRun, suggestPhrases, UNREAD, valueOf, weighHome, type MemoryFile } from './memory.ts';
import { countryCodes, mentionedTarget, resolve, structuredSignals, targetPlaces, type Place } from './location.ts';
import { askKey, isHomeLead, mixLeads } from './mix.ts';
import { isPlaceBound, keywordSetsOf, makePlan, type Plan } from './planner.ts';

export interface PlanHolder { plan: Plan | null }

export interface DiscoverDeps {
  store: Store & PlanHolder;
  spec: InputSpec;
  cfg: Config;
  llm: Llm;
  fetchPosts: FetchPosts;
  fetchLatestPosts?: FetchLatestPosts;
  fetchIndexPosts?: FetchIndexPosts;
  /** PROFILE_FETCH=after_gate: author details for the posts that passed the AI. */
  fetchProfiles?: FetchProfiles;
  /** The Apify money this run may spend (APIFY_RUN_BUDGET_USD); none = no limit. */
  budget?: RunBudget;
  /** What earlier searches brought (memory.ts): steers this run and learns from it. None = every phrase alike. */
  memory?: MemoryFile;
  now: () => Date;
  log?: (msg: string) => void;
  replan?: boolean;
  /** Judge again the stored posts that were dropped, with today's rules (AI cost only). */
  rejudge?: boolean;
  /** false = search nothing new (with rejudge: only re-judge what is stored). */
  fetch?: boolean;
}

export interface DiscoverReport {
  queries: number;
  fetched: number;
  fresh: number;
  kept: number;
  verdicts: Record<string, number>;
  usd: number;
  note: string;
  /** What the search learned from this run, in plain words (no names). */
  learned: string[];
}

export async function discover(d: DiscoverDeps): Promise<DiscoverReport> {
  const dc = d.cfg.discovery;
  const log = d.log ?? (() => {});
  const t = await d.store.load();
  const report: DiscoverReport = { queries: 0, fetched: 0, fresh: 0, kept: 0, verdicts: {}, usd: 0, note: '', learned: [] };
  const spend = (source: string, usd: number) => {
    if (usd <= 0) return;
    t.spend.push({ at: d.now().toISOString(), lead_id: 0, source, usd });
    report.usd += usd;
    if (/^(apify|sandhive)/.test(source)) d.budget?.add(usd);
  };
  // Apify spend of this run is capped (APIFY_RUN_BUDGET_USD): a call starts only when its
  // worst case fits next to the calls already running. What does not fit waits for the next run.
  let inFlight = 0;
  let overBudget = 0;
  const reserve = async <T>(worstUsd: number, call: () => Promise<T>): Promise<T | null> => {
    if (d.budget && !d.budget.fits(worstUsd, inFlight)) { overBudget++; return null; }
    inFlight += worstUsd;
    try { return await call(); } finally { inFlight -= worstUsd; }
  };
  // Saves happen one at a time even when fetches run side by side.
  let saving = Promise.resolve();
  const checkpoint = () => (saving = saving.then(() => d.store.save(t)));

  // 1. plan
  let plan = d.replan ? null : d.store.plan;
  const planMadeNow = !plan;
  if (!plan) {
    const r = await makePlan(d.llm, d.spec, dc.plannerModel, { placeBound: dc.queryLimit, locationFree: dc.globalQueryLimit }, d.now());
    plan = r.plan;
    d.store.plan = plan;
    spend('claude-planner', r.usd);
    log(`plan: ${plan.queries.length} queries, targets ${plan.targets.map((x) => x.city ? `${x.country}/${x.city}` : x.country).join(', ') || 'anywhere'}`);
  }

  // Claude must work before any post is bought: with no credits the posts would be paid for and
  // then left unjudged (14 Dec 2026). A plan made just now proved it already.
  if (d.fetch !== false && !planMadeNow) await d.llm.ready?.(dc.gateModel);

  // Discovery may use at most half of what is left of today's budget: enrichment needs the rest.
  const dayStart = new Date(d.now());
  dayStart.setUTCHours(0, 0, 0, 0);
  const dayLeft = d.cfg.dailySpendCapUsd - t.spend.filter((s) => Date.parse(s.at) >= dayStart.getTime()).reduce((a, s) => a + s.usd, 0);
  // HOME_MAX_SHARE=0 (owner, 17 Dec 2026): no lead from India at all; the team finds those by hand.
  const homeOff = dc.homeMaxShare <= 0;
  const history = queryHistory(t.posts, dc.noJobsFrom, dc.homeCountry, homeOff);
  // The input's own cap for a phrase (query_max_posts) wins when lower. Owner's option C, 14 Dec
  // 2026: "looking for a freelance" and "hiring a freelance" filled their 50 posts with developers
  // and designers (81 of 95 off topic, 2 leads, on 13 Dec). Since 15 Dec they
  // are narrowed instead (query_with_any, below), and the cap (25) only limits a search gone wrong.
  const capOf = new Map(Object.entries(d.spec.query_max_posts ?? {}).map(([q, n]) => [phraseKey(q), n]));
  // query_with_any (owner, 15 Dec 2026): LinkedIn reads "marketer", "marketing" and "market" as one
  // word and drops the "a", so broad phrases bring every trade. On 15 Dec five of them took 165 of
  // the 312 posts bought and made no buyer. With a topic word required, only posts about ads are
  // bought: on the posts of 3-15 Dec the seven narrowed phrases would have bought 100 of 451 and
  // kept 11 of their 12 leads.
  const mem = dc.learn ? d.memory?.data : undefined;
  const ownWords = Object.entries(d.spec.query_with_any ?? {}).map(([q, w]): [string, string[]] => [phraseKey(q), w]);
  const wordsOf = new Map([...Object.entries(mem?.narrowed ?? {}).map(([q, n]): [string, string[]] => [q, n.words]), ...ownWords]);
  if (mem) weighHome(mem, history);
  if (mem && homeOff) forgetHome(mem, homeYield(t.posts, dc.homeCountry));
  const narrowed = (q: string) => withAny(q, wordsOf.get(phraseKey(q)));
  // A phrase that fills up with posts from India is searched without India words (memory.ts); with
  // HOME_MAX_SHARE=0 every phrase is. Each such post was bought and then dropped: 993 of the 2,983
  // posts of 31 Oct - 13 Dec were from India, and the five words are in about 29% of them.
  const firstPhrase = phraseKey(searchQueries(d.spec, plan, dc.hiringLeads)[0] ?? '');
  const sentAs = (q: string) => abroadQuery(narrowed(q), mem, dc.homeCountry, homeOff, firstPhrase);
  const postsFor = (q: string) => {
    const base = Math.min(isPlaceBound(q) ? dc.maxPostsPerQuery : dc.globalMaxPostsPerQuery, capOf.get(phraseKey(q)) ?? Infinity);
    // The history of the search as it is sent: a phrase narrowed today starts with a clean record.
    const sent = sentAs(q), h = history.get(recordKey(sent)), known = recordOf(sent, history, mem);
    // With the memory, a lead counts for every phrase that found it, not only for the first.
    if (dc.queryYield && h && isProvenDry({ ...h, leads: known.leads })) return Math.min(base, dc.queryYieldMinPosts);
    if (trials.has(phraseKey(q))) return Math.min(base, dc.learnTrialPosts);
    // The owner's own cap for a phrase (query_max_posts) is never raised.
    return capOf.has(phraseKey(q)) ? base : deeper(base, known, mem?.searches[recordKey(sent)]);
  };
  // The memory adds its learned phrases and puts the most promising searches first, so whatever
  // limit cuts a run short (daily or run budget, Apify's month) cuts the weakest ones.
  const trials = new Set((mem ? activeLearned(mem) : []).filter((l) => l.state === 'trial').map((l) => l.phrase));
  const wantedQueries = d.fetch === false ? [] : searchQueries(d.spec, plan, dc.hiringLeads);
  if (mem && d.fetch !== false) {
    const have = new Set(wantedQueries.map(phraseKey));
    wantedQueries.push(...activeLearned(mem).filter((l) => !have.has(l.phrase)).map((l) => `"${l.phrase}"`));
    const twice = answeredByShorter(wantedQueries, mem, sentAs, (q) => wordsOf.get(phraseKey(q)));
    for (let i = wantedQueries.length - 1; i >= 0; i--) if (twice.has(wantedQueries[i]) && !trials.has(phraseKey(wantedQueries[i]))) wantedQueries.splice(i, 1);
    if (twice.size) log(`memory: ${twice.size} phrases not searched, a shorter one returns the same posts`);
    const worth = new Map(wantedQueries.map((q) => [q, promise(recordOf(sentAs(q), history, mem))]));
    wantedQueries.sort((a, b) => worth.get(b)! - worth.get(a)!);
    const learnedNow = activeLearned(mem).length;
    log(`memory: ${mem.runs} runs remembered, ${learnedNow} learned phrases in use (${trials.size} on trial), ${wantedQueries.filter((q) => postsFor(q) <= dc.queryYieldMinPosts && !trials.has(phraseKey(q))).length} dry phrases held back`);
  }
  const queries: string[] = [];
  let planned = 0;
  for (const q of wantedQueries) {
    const cost = postsFor(q) * dc.apifyUsdPerPost;
    if (planned + cost > dayLeft * 0.5) break;
    planned += cost;
    queries.push(q);
  }
  const wanted = wantedQueries.length;
  if (d.fetch !== false && queries.length < wanted) {
    report.note = `daily budget: ran ${queries.length} of ${wanted} queries`;
    log(report.note);
  }

  // 2. fetch, a few queries at a time. The same post can come from two queries or two
  // sources, so posts are told apart by their activity number.
  const seen = new Set(t.posts.flatMap((p) => [p.post_id, activityId(p.post_url) ?? p.post_id]));
  const fresh: { post: Post; rec: PostRec }[] = [];
  const byKey = new Map<string, Post>();
  const take = (posts: Post[]) => {
    for (const post of posts) {
      const k = dedupeKey(post);
      if (seen.has(k) || seen.has(post.id)) {
        // Found again by another source: keep what it knows about the author's country.
        const first = byKey.get(k);
        if (first && post.author.indexCountry) first.author.indexCountry ??= post.author.indexCountry;
        continue;
      }
      seen.add(k);
      seen.add(post.id);
      byKey.set(k, post);
      const rec = newPostRec(post, d.now());
      t.posts.push(rec);
      fresh.push({ post, rec });
    }
  };
  let stop = false;
  const narrow = { searches: 0, posts: 0, onTopic: 0 };
  /** For the memory: which posts each search returned, also those another search found first. */
  const returned: { sent: string; keys: string[]; full: boolean; texts: string[] }[] = [];
  const search = (q: string, sent: string, label: string) => async () => {
    if (stop) return;
    let posts: Post[];
    try {
      const got = await reserve(postsFor(q) * dc.apifyUsdPerPost, () => d.fetchPosts(sent, postsFor(q)));
      if (!got) return;
      posts = got;
    } catch (e: any) {
      log(`apify failed for ${sent}: ${e?.message ?? e}`);
      // A run that started still costs money: its own cost when known, the worst case when the
      // start itself is in doubt (3 Dec 2026: $2.56 spent that the run budget never saw).
      spend('apify', e instanceof ApifyRunError ? e.usd : e?.kind === 'uncertain' ? postsFor(q) * dc.apifyUsdPerPost : 0);
      if (e?.kind === 'auth' || /free plan|monthly usage|limit exceeded|concurrent/i.test(String(e?.message))) stop = true; // every query would fail the same way
      return;
    }
    report.queries++;
    report.fetched += posts.length;
    // The run's real cost when the fetcher reports it (empty searches are billed too), else the estimate.
    spend('apify', Math.max(Number((posts as Post[] & { usd?: number }).usd) || 0, posts.length * dc.apifyUsdPerPost));
    take(posts);
    // LinkedIn gives a few posts less than asked for when there are more (46-49 of 50, 13 Dec 2026).
    returned.push({ sent, keys: posts.map(dedupeKey), full: posts.length >= postsFor(q) * 0.9, texts: posts.map((p) => p.text) });
    const topic = wordsOf.get(phraseKey(q));
    if (topic?.length && sent !== q) {
      const words = topic.map((w) => w.toLowerCase());
      narrow.searches++;
      narrow.posts += posts.length;
      narrow.onTopic += posts.filter((p) => words.some((w) => p.text.toLowerCase().includes(w))).length;
    }
    log(`${label}: ${posts.length} posts  ${sent}`);
    await checkpoint(); // these posts are paid for
  };
  const jobs = queries.map((q, i) => search(q, sentAs(q), `query ${i + 1}/${queries.length}`));

  // The country-filtered index: every keyword set, only posts from the target countries.
  const countries = [...new Set(plan.targets.map((x) => x.country))];
  if (d.fetch !== false && dc.indexSource && d.fetchIndexPosts && countries.length) {
    const sets = keywordSetsOf(plan.queries).slice(0, dc.indexQueryLimit);
    sets.forEach((q, i) => jobs.push(async () => {
      let posts: Post[];
      try {
        const got = await reserve(dc.indexMaxPosts * dc.indexUsdPerPost, () => d.fetchIndexPosts!(q, countries));
        if (!got) return;
        posts = got;
      } catch (e: any) {
        return void log(`index failed for ${q}: ${e?.message ?? e}`);
      }
      report.queries++;
      report.fetched += posts.length;
      spend('sandhive', posts.length * dc.indexUsdPerPost);
      take(posts);
      log(`index ${i + 1}/${sets.length}: ${posts.length} posts  ${q}`);
      await checkpoint();
    }));
  }
  await pool(jobs, dc.fetchConcurrency);
  // The safety net of query_with_any. LinkedIn took an AND (...) group on the place searches of
  // Nov 2026, but OR-groups of other words once returned nothing (31 Oct). When every narrowed
  // search comes back empty, the form itself is refused: the phrases are searched as they were
  // before, so narrowing can never cost leads. One or two empty ones are just a quiet day.
  if (narrow.searches) {
    log(`narrowed searches: ${narrow.searches}, ${narrow.posts} posts, ${narrow.onTopic} with a topic word`);
    if (narrow.searches >= 3 && narrow.posts === 0) {
      log('every narrowed search came back empty: searching those phrases without the extra words');
      const plain = queries.filter((q) => sentAs(q) !== q);
      await pool(plain.map((q, i) => search(q, q, `plain ${i + 1}/${plain.length}`)), dc.fetchConcurrency);
    }
  }
  // The same net for NOT (...): those phrases were full last time, so nothing at all means the form
  // is refused. They are searched as before in this run, and the memory drops the form.
  const abroad = returned.filter((r) => r.sent.includes(' NOT ('));
  if (abroad.length) {
    log(`without India words: ${abroad.length} searches, ${abroad.reduce((a, r) => a + r.keys.length, 0)} posts`);
    if (mem && !mem.abroad_works && abroad.every((r) => r.keys.length === 0)) {
      log('the search without India words came back empty: searching as before');
      const again = queries.filter((q) => sentAs(q) !== narrowed(q));
      mem.abroad_works = false;
      await pool(again.map((q, i) => search(q, narrowed(q), `again ${i + 1}/${again.length}`)), dc.fetchConcurrency);
      // Empty both ways was a quiet hour, not a refusal: the next run tries the form again.
      if (!returned.some((r) => r.keys.length && again.some((q) => narrowed(q) === r.sent))) delete mem.abroad_works;
    }
  }
  report.fresh = fresh.length;
  if (overBudget) {
    report.note = [report.note, `Apify run budget ($${d.budget!.limit}): ${overBudget} searches left for the next run`].filter(Boolean).join('; ');
    log(report.note);
  }

  // --rejudge: posts dropped by an earlier version of the rules get another look. Their
  // author signals are rebuilt from the Location Evidence column; no new Apify call.
  if (d.rejudge) {
    const again = t.posts.filter((p) => !p.lead_id && !fresh.some((f) => f.rec === p) &&
      (REJUDGE.has(p.verdict) || (p.verdict === 'wrong_location' && /index_geo:WWW/.test(p.location_evidence ?? ''))));
    for (const rec of again) fresh.push({ post: postFromRec(rec), rec });
    log(`rejudge: ${again.length} stored posts`);
  }
  // Posts whose profile lookup failed last time get it now, with every run; so do posts the AI
  // could not read because Claude was unavailable (needs_ai: no Apify call, AI cost only).
  // Before needs_ai existed such posts were left "unclassified" for good: 106 of the 216 posts of
  // the 14 Dec 20:05 run, which made 1 lead. They get their reading too.
  const stuck = t.posts.filter((p) => (p.verdict === 'needs_profile' || p.verdict === 'needs_ai' || (p.verdict === 'unclassified' && AI_DOWN.test(p.reason ?? ''))) && !fresh.some((f) => f.rec === p));
  for (const rec of stuck) fresh.push({ post: postFromRec(rec), rec });
  if (stuck.length) log(`${stuck.length} posts from earlier runs still waiting for their author's profile or the AI`);

  // 3 + 4. gate and location, newest post first
  fresh.sort((a, b) => b.post.postedAt.localeCompare(a.post.postedAt));
  const phrases = d.spec.keywords ?? [];
  const places = targetPlaces(d.spec.locations ?? [], plan.targets);
  const waiting: Waiting = new Map();
  // Claude unavailable mid-run: the posts not judged yet wait (needs_ai) instead of each being
  // marked "AI could not judge" for good; the run then fails, so it alerts and is caught up.
  let aiDown: AiUnavailableError | null = null;
  await pool(fresh.map(({ post, rec }) => async () => {
    if (aiDown) return void Object.assign(rec, { verdict: 'needs_ai', reason: aiDown.message });
    try {
      await judge(d, plan!, phrases, places, post, rec, spend, d.fetchProfiles ? waiting : undefined);
    } catch (e) {
      if (!(e instanceof AiUnavailableError)) throw e;
      aiDown ??= e;
      Object.assign(rec, { verdict: 'needs_ai', reason: e.message });
    }
  }), dc.gateConcurrency);
  await checkpoint();
  if (aiDown) {
    const n = fresh.filter((f) => f.rec.verdict === 'needs_ai').length;
    log(`${n} posts wait for the AI (next run): ${(aiDown as AiUnavailableError).message}`);
    await saving;
    throw aiDown;
  }

  // 4b. PROFILE_FETCH=after_gate: the authors of the posts that passed, looked up in one batch,
  // then only the location part of the verdict is decided again (no new AI call).
  if (waiting.size && d.fetchProfiles) {
    const byUrl = new Map<string, Post['author']>();
    // Newest posts first, so a budget that cannot cover every author covers the freshest leads.
    const queue = [...waiting].sort((a, b) => b[1].post.postedAt.localeCompare(a[1].post.postedAt));
    for (const [, { post }] of queue) byUrl.set(normUrl(post.author.url), post.author);
    const affordable = d.budget ? Math.floor((d.budget.left() + 1e-9) / dc.profileUsd) : Infinity;
    const asked = new Set([...byUrl.keys()].slice(0, affordable));
    const authors = [...byUrl].filter(([k]) => asked.has(k)).map(([, a]) => a);
    // The page itself, not ".../posts": stored posts from before 12 Dec still carry the sub-page.
    const people = authors.filter((a) => a.type === 'profile').map((a) => authorPage(a.url));
    const companies = authors.filter((a) => a.type === 'company').map((a) => authorPage(a.url));
    if (asked.size < byUrl.size) log(`Apify run budget: ${byUrl.size - asked.size} author lookups left for the next run`);
    try {
      const got = authors.length ? await d.fetchProfiles(people, companies) : new Map();
      spend('apify-profiles', got.size * dc.profileUsd);
      for (const [rec, { post, g, kind }] of waiting) {
        const more = got.get(normUrl(post.author.url));
        // No details came back: the post keeps waiting. Deciding it on "no location" would keep
        // an author who may be in an excluded country.
        if (!more) continue;
        for (const [k, v] of Object.entries(more)) if (v !== null && v !== undefined && !(Array.isArray(v) && v.length === 0)) (post.author as any)[k] = v;
        rec.headline ??= post.author.headline;
        rec.company ??= post.author.companyName;
        post.author.profiled = true;
        rec.verdict = located(dc, kind, place(d, plan, places, post, rec, g), post, rec, g);
      }
      log(`profiles: ${got.size} of ${byUrl.size} authors looked up after the AI`);
    } catch (e: any) {
      // They stay "needs_profile" and are tried again on the next run (AI cost only).
      log(`profile lookup failed: ${e?.message ?? e}. ${waiting.size} posts wait for the next run.`);
    }
    await checkpoint(); // these profiles are paid for
  }

  // 5. leads: one per author, holding their newest qualifying post
  const byUrl = new Map(t.leads.map((l) => [normalizeUrl(l.linkedin_url), l]));
  const newPeople: LeadRec[] = [];
  // Indian leads an earlier run put aside for the mix get their chance while they are fresh enough.
  const inBatch = new Set(fresh.map((f) => f.rec));
  const waited = t.posts.filter((p) => p.verdict === 'over_share' && !p.lead_id && !inBatch.has(p) &&
    (dc.leadMaxAgeDays <= 0 || d.now().getTime() - Date.parse(p.posted_at) <= (dc.leadMaxAgeDays + 0.25) * 86_400_000));
  for (const rec of waited) rec.verdict = rec.author_role === 'job_board_or_recruiter' ? 'job_board' : 'keep';
  const candidates = [...fresh, ...waited.map((rec) => ({ post: postFromRec(rec), rec }))];
  const isLead = (v: string) => v === 'keep' || (v === 'job_board' && dc.jobBoardLeads);
  // One ask, one lead: the same text from a second author is the same client. Buyers' own posts first,
  // so a recruiter's copy never takes the place of the buyer.
  const asks = new Set(t.leads.map((l) => askKey(l.post_text)).filter(Boolean));
  for (const kind of ['keep', 'job_board']) for (const c of candidates) {
    const k = c.rec.verdict === kind && isLead(kind) && !byUrl.has(normalizeUrl(c.post.author.url)) ? askKey(c.rec.text) : null;
    if (k && asks.has(k)) c.rec.verdict = 'same_ask';
    else if (k) asks.add(k);
  }
  const mix = mixLeads(candidates.filter((c) => isLead(c.rec.verdict) && !byUrl.has(normalizeUrl(c.post.author.url))).map((c) => c.rec),
    { home: dc.homeCountry, maxShare: dc.homeMaxShare, minLeads: dc.leadsMinPerRun });
  for (const rec of mix.hold) rec.verdict = 'over_share';
  // The profile said elsewhere, but the post shows the business is in India (city, ₹, +91, LPA).
  for (const rec of mix.drop) Object.assign(rec, { verdict: 'excluded_location', reason: `the post shows the business is in ${dc.homeCountry}: ${HOME_OFF}` });
  const dropped = new Set([...mix.drop].map((r) => r.author_url.toLowerCase())).size;
  if (mix.abroad + mix.unknown + mix.home + dropped) log(`country mix: ${mix.abroad} abroad, ${mix.home} ${dc.homeCountry}, ${mix.unknown} unknown${mix.waiting ? `; ${mix.waiting} more from ${dc.homeCountry} wait for the next run` : ''}${dropped ? `; ${dropped} dropped, their post shows ${dc.homeCountry}` : ''}`);
  const leadPost = new Map(t.posts.filter((p) => p.lead_id && p.verdict in KIND_RANK).map((p) => [p.post_url, p.verdict]));
  for (const { post, rec } of candidates) {
    // Still waiting from an earlier run: counted there.
    if (rec.verdict === 'over_share' && !inBatch.has(rec)) continue;
    // Buyers' posts are leads; job board posts (owner, 3 Dec 2026) and in-house hires
    // (HIRING_LEADS=secondary, 14 Dec 2026) are secondary leads.
    if (rec.verdict === 'keep' || (rec.verdict === 'job_board' && dc.jobBoardLeads) || rec.verdict === 'hiring_lead') {
      const url = normalizeUrl(post.author.url);
      const existing = byUrl.get(url);
      if (existing) {
        // A buyer's own ask is never replaced by the same person's job board post or in-house hire.
        const kind = rec.verdict;
        const was = KIND_RANK[leadPost.get(existing.post_url ?? '') ?? ''] ?? 0;
        const downgrade = (KIND_RANK[kind] ?? 0) < was;
        const upgrade = (KIND_RANK[kind] ?? 0) > was;
        rec.verdict = 'repeat_author';
        rec.lead_id = existing.id;
        // A newer qualifying post replaces the older one on the lead, and a stronger kind (a buyer's
        // ask over a job board post or an in-house hire) replaces a weaker one even when older.
        if (upgrade || (!downgrade && post.postedAt && post.postedAt > (existing.posted_at ?? ''))) {
          Object.assign(existing, { post_url: post.url, post_text: post.text, posted_at: post.postedAt, score: Math.max(existing.score, rec.buyer_score) });
          leadPost.set(post.url, kind);
        }
      } else {
        // Known at once, so a later post of the same author in this batch is ranked against it
        // (before 14 Dec 2026 only leads of earlier runs were: a buyer's ask and the same
        // person's job board post found together could end with the job board post on the lead).
        leadPost.set(post.url, rec.verdict);
        rec.lead_id = addLead(t, leadFromPost(post, rec), d.now());
        const lead = t.leads.find((l) => l.id === rec.lead_id)!;
        byUrl.set(url, lead);
        if (post.author.type === 'profile') newPeople.push(lead);
        report.kept++;
      }
    }
    report.verdicts[rec.verdict] = (report.verdicts[rec.verdict] ?? 0) + 1;
  }
  await checkpoint();

  // 6. each new person's most recent LinkedIn post
  if (dc.lastPostLookup && d.fetchLatestPosts && newPeople.length && (!d.budget || d.budget.fits(newPeople.length * 2 * 0.002))) {
    try {
      const latest = await d.fetchLatestPosts(newPeople.map((l) => l.linkedin_url));
      spend('apify-last-post', latest.size * 2 * 0.002);
      for (const l of newPeople) {
        const p = latest.get(l.linkedin_url);
        l.last_post_url = p && (!l.posted_at || p.postedAt >= l.posted_at) ? p.url : l.post_url;
      }
      log(`last posts: ${latest.size} of ${newPeople.length} people`);
    } catch (e: any) {
      log(`last post lookup failed: ${e?.message ?? e}. The qualifying post is used instead.`);
      for (const l of newPeople) l.last_post_url ??= l.post_url;
    }
  } else {
    for (const l of newPeople) l.last_post_url ??= l.post_url;
  }
  await checkpoint();
  await saving;

  // 7. learn. Everything above is saved; a problem here never costs the run.
  if (mem && d.fetch !== false && returned.length) {
    try {
      const worth = (r: PostRec) => (r.verdict === 'keep' && isHomeLead(dc.homeCountry, r) ? 'home_lead' : r.verdict);
      const verdictOf = new Map(fresh.map((f) => [dedupeKey(f.post), worth(f.rec)]));
      report.learned.push(...rememberRun(mem, returned.map((r) => ({
        sent: r.sent, returned: r.keys.length, full: r.full, verdicts: [...new Set(r.keys)].flatMap((k) => verdictOf.get(k) ?? []),
      })), d.now()));
      // Five posts are enough to see whether LinkedIn honours the extra words or ignores them.
      if (narrow.posts >= 5) mem.narrowing_works = narrow.onTopic >= narrow.posts * 0.7;
      const words = [...new Set([...Object.values(d.spec.query_with_any ?? {}).flat(), 'ads', 'marketing', 'media', 'performance', 'paid'].map((w) => w.toLowerCase()))];
      report.learned.push(...learnNarrowing(mem, t.posts, words, new Set(ownWords.map(([q]) => q)), d.now()));
      report.learned.push(...learnAbroad(mem, returned, dc.homeCountry, d.now()));
      await d.memory!.save();
      const room = Math.min(dc.learnPerDay, dc.learnMaxTrials - activeLearned(mem).filter((l) => l.state === 'trial').length);
      const due = !mem.suggested_at || d.now().getTime() - Date.parse(mem.suggested_at) >= 20 * 3_600_000;
      if (room > 0 && due) {
        const s = await suggestPhrases(d.llm, dc.plannerModel, mem, {
          service: d.spec.service ?? phrases.join(', '), phrases: wantedQueries.map(phraseKey), posts: t.posts, history: queryHistory(t.posts, dc.noJobsFrom, dc.homeCountry, homeOff), max: room, home: dc.homeCountry, homeOff,
        }, d.now());
        spend('claude-learn', s.usd);
        report.learned.push(...s.news);
        for (const r of s.refused) log(`not tried: ${r}`);
        await d.memory!.save();
        await checkpoint();
        await saving;
      }
      for (const n of report.learned) log(`learned: ${n}`);
    } catch (e: any) {
      log(`learning skipped this run: ${e?.message ?? e}`);
    }
  }
  return report;
}

/** The verdicts that make a lead: a buyer's own ask, then the secondary kinds. */
type LeadKind = 'keep' | 'job_board' | 'hiring_lead';
/** When one author has several qualifying posts, the lead holds the strongest kind. */
const KIND_RANK: Record<string, number> = { keep: 3, job_board: 2, hiring_lead: 1 };

type Waiting = Map<PostRec, { post: Post; g: GateResult; kind: LeadKind }>;

async function judge(d: DiscoverDeps, plan: Plan, phrases: string[], places: Place[], post: Post, rec: PostRec, spend: (s: string, usd: number) => void, waiting?: Waiting): Promise<void> {
  const dc = d.cfg.discovery;
  const signals = structuredSignals(post);
  const setLoc = (r: { country: string | null; city: string | null; confidence: number; evidence: string }) =>
    Object.assign(rec, { country: r.country, city: r.city, location_confidence: r.confidence, location_evidence: r.evidence });
  const pre = resolve(signals, plan.targets);
  const mention = mentionedTarget(post.text, places);

  // exclude_locations: an author clearly in an excluded country is dropped before the AI call.
  const excluded = excludedOf(d);
  if (pre.country && excluded.includes(pre.country) && pre.confidence >= 0.8) {
    setLoc(pre);
    return void Object.assign(rec, { verdict: 'excluded_location', reason: excludedWhy(d, pre.country) });
  }

  // The author is clearly elsewhere and the post names no target place: no AI call needed.
  // Most posts from location-free queries end here, which keeps those queries cheap.
  if (pre.match === false && pre.confidence >= 0.8 && (dc.locationMatch === 'author' || !mention)) {
    setLoc(pre);
    return void Object.assign(rec, { verdict: 'wrong_location', reason: `based in ${pre.country}; the post names no target place` });
  }
  if (!post.text.trim()) return void Object.assign(rec, { verdict: 'empty', reason: 'post has no text' });
  // Leads are worth a DM while the ask is fresh: the owner wants at most a week (3 Dec 2026).
  // Older posts are recorded but never read by the AI.
  const ageDays = post.postedAt ? (d.now().getTime() - Date.parse(post.postedAt)) / 86_400_000 : 0;
  // 6 hours of grace: a post found by a 24-hour search may be judged an hour or two later.
  if (dc.leadMaxAgeDays > 0 && ageDays > dc.leadMaxAgeDays + 0.25) {
    setLoc(pre);
    return void Object.assign(rec, { verdict: 'too_old', reason: `posted ${Math.floor(ageDays)} days ago; leads are kept up to ${dc.leadMaxAgeDays} days` });
  }
  // Free word rules for the clear cases only (job seekers, CV requests, sellers pitching,
  // courses). Any buyer's ask in the post ("hiring a freelance media buyer") skips them
  // and goes to the AI, which reads the whole post.
  const pf = dc.prefilter ? prefilter(post.text) : null;
  if (pf) {
    setLoc(pre);
    return void Object.assign(rec, { verdict: pf.verdict, reason: pf.reason });
  }

  const ask = () => classify(d.llm, post, d.spec.service ?? phrases.join(', '), phrases, plan.terms, dc.gateModel, plan.negatives, plan.roles ?? [], plan.pains ?? []);
  let g: GateResult;
  try {
    const r = await ask();
    spend('claude-gate', r.usd);
    g = r.data;
    // A second reading (a third on disagreement, majority wins) for the posts whose verdict
    // decides a lead: those that pass the content checks, and strong asks that are dropped.
    const first = contentVerdict(dc, g);
    if (dc.secondOpinion && (first === null || (SECOND_LOOK.has(first) && g.buyer_score >= 60))) {
      const r2 = await ask();
      spend('claude-gate', r2.usd);
      if ((contentVerdict(dc, r2.data) === null) !== (first === null)) {
        const r3 = await ask();
        spend('claude-gate', r3.usd);
        // r3 breaks the tie; the reading on r3's side is the one kept.
        if ((contentVerdict(dc, r3.data) === null) !== (first === null)) g = r2.data;
      }
    }
  } catch (e: any) {
    setLoc(pre);
    // Claude down for every post (no credits, key rejected): the caller stops and the post waits.
    if (e instanceof AiUnavailableError) throw e;
    return void Object.assign(rec, { verdict: 'unclassified', reason: String(e?.message ?? e).slice(0, 200) });
  }
  Object.assign(rec, {
    buyer_score: g.buyer_score, relevance_score: g.relevance_score, author_role: g.author_role, signal: g.signal, provider_sought: g.provider_sought,
    matched_phrase: g.matched_phrase, need: g.need, engagement: g.engagement, urgency: g.urgency,
    company: g.company ?? post.author.companyName ?? (post.author.type === 'company' ? post.author.name : null), reason: g.reason,
  });
  const s = score(g.checks, g.lead_type);
  Object.assign(rec, { intent_points: s.points, tier: s.tier, lead_type: g.lead_type ?? null, signals: s.signals || null, evidence: g.evidence || null, first_dm: g.first_dm || null });

  const content = contentVerdict(dc, g);
  // A buyer's post (content null) or a job board post (a secondary lead) is decided by where
  // the author and the work are: job boards from excluded countries are dropped like any post.
  // HIRING_LEADS=secondary: a company's own in-house hire is a third kind, checked the same way.
  const kind: LeadKind | null = content === null ? 'keep' : content === 'job_board' && dc.jobBoardLeads ? 'job_board' : content === 'hiring_lead' ? 'hiring_lead' : null;
  // PROFILE_FETCH=after_gate: the post came without its author's profile. A post that passed
  // every content check needs it to decide the location; it waits for the batch lookup.
  // Already known to be a job in India: dropped before its author's profile is paid for.
  if (kind && isJobFrom(dc.noJobsFrom, kind, g, post.text, null)) {
    place(d, plan, places, post, rec, g);
    rec.verdict = 'no_jobs_country';
    return;
  }
  if (kind && waiting && dc.profileFetch === 'after_gate' && !post.author.profiled) {
    place(d, plan, places, post, rec, g);
    rec.verdict = 'needs_profile';
    waiting.set(rec, { post, g, kind });
    return;
  }
  const where = place(d, plan, places, post, rec, g);
  rec.verdict = kind ? located(dc, kind, where, post, rec, g) : content!;
}

/** The final verdict of a post that passed the content checks, once its location is known. */
const located = (dc: Config['discovery'], kind: LeadKind, where: string, post: Post, rec: PostRec, g: GateResult) =>
  (where !== 'keep' ? where : isJobFrom(dc.noJobsFrom, kind, g, post.text, rec.country) ? 'no_jobs_country' : kind);

/** Words only a post about India carries: for a job whose country nobody stated. */
const INDIA_WORDS = /\bLPA\b|₹|\bINR\b|\blakhs?\b|\bindia\b/i;

/**
 * NO_JOBS_FROM: a job (someone would join as an employee) whose author or work is in one of these
 * countries. Freelance, project and agency asks from there stay leads, also from recruiters.
 */
export function isJobFrom(countries: string[], kind: string, g: Pick<GateResult, 'hire_type' | 'provider_sought' | 'fulltime_job' | 'author_country' | 'post_country' | 'required_country'>, text: string, located: string | null): boolean {
  const job = kind === 'hiring_lead' || employeeHire(g) || (kind === 'job_board' && !FREELANCE.has(g.hire_type));
  if (!job || !countries.length) return false;
  const where = [located, g.author_country, g.post_country, g.required_country].map((c) => c?.trim().toUpperCase()).filter(Boolean);
  return where.some((c) => countries.includes(c!)) || (!where.length && countries.includes('IN') && INDIA_WORDS.test(text));
}

/** Said where a lead from the home country is dropped (HOME_MAX_SHARE=0). */
const HOME_OFF = 'the team finds those leads by hand (HOME_MAX_SHARE=0)';

/** exclude_locations, and the home country when no lead from there is wanted (HOME_MAX_SHARE=0). */
// Not written into the input file: exclude_locations is part of the workbook's signature, and a new
// signature starts a new workbook, without the posts already bought or the search memory.
const excludedOf = (d: DiscoverDeps) => {
  const dc = d.cfg.discovery, list = countryCodes(d.spec.exclude_locations ?? []);
  return dc.homeMaxShare <= 0 && !list.includes(dc.homeCountry) ? [...list, dc.homeCountry] : list;
};
const excludedWhy = (d: DiscoverDeps, country: string) =>
  country === d.cfg.discovery.homeCountry && d.cfg.discovery.homeMaxShare <= 0 && !countryCodes(d.spec.exclude_locations ?? []).includes(country)
    ? `based in ${country}: ${HOME_OFF}` : `based in ${country}, an excluded country`;

/** Per record: the leads from the home country in it, as the stored posts show them (for forgetHome). */
export function homeYield(posts: PostRec[], home: string): Map<string, { leads: number; value: number }> {
  const out = new Map<string, { leads: number; value: number }>();
  for (const p of posts) {
    if (!(p.lead_id || p.verdict === 'over_share') || !isHomeLead(home, p)) continue;
    const h = out.get(recordKey(p.query)) ?? { leads: 0, value: 0 };
    h.leads++;
    h.value += valueOf(p.verdict === 'keep' ? 'home_lead' : p.verdict);
    out.set(recordKey(p.query), h);
  }
  return out;
}

export interface QueryHistory { posts: number; leads: number; days: number; value: number }

/** Per search phrase: posts bought, leads made, and on how many different days it was searched. */
export function queryHistory(posts: PostRec[], noJobsFrom: string[] = [], home = '', homeOff = false): Map<string, QueryHistory> {
  const out = new Map<string, QueryHistory & { dayset: Set<string> }>();
  for (const p of posts) {
    // A post nobody read says nothing about its phrase (119 of them on 14 Dec 2026).
    if (UNREAD.has(p.verdict)) continue;
    // A search with and without the home words is one record (memory.ts recordKey).
    const key = recordKey(p.query);
    const h = out.get(key) ?? { posts: 0, leads: 0, days: 0, value: 0, dayset: new Set<string>() };
    h.posts++;
    // An in-house hire from a country whose jobs are no longer taken is no credit to its phrase,
    // nor, with HOME_MAX_SHARE=0, any lead from the home country.
    // A lead put aside for the country mix was still found by its phrase.
    if ((p.lead_id || p.verdict === 'over_share') && !(p.verdict === 'hiring_lead' && noJobsFrom.includes(p.country ?? '')) && !(homeOff && home && isHomeLead(home, p))) {
      h.leads++;
      h.value += valueOf(home && p.verdict === 'keep' && isHomeLead(home, p) ? 'home_lead' : p.verdict);
    }
    h.dayset.add(String(p.fetched_at).slice(0, 10));
    h.days = h.dayset.size;
    out.set(key, h);
  }
  return out;
}

/** A phrase as written in the input or as searched ("\"looking for a freelance\""): unquoted, lower case, single spaces. */
const phraseKey = (q: string) => q.replace(/"/g, '').replace(/\s+/g, ' ').trim().toLowerCase();

/** "phrase" AND ("ads" OR "marketing"): the phrase, in posts that also carry one of the words. */
export const withAny = (q: string, words: string[] | undefined) => {
  const w = (words ?? []).map((x) => x.replace(/["()]/g, '').replace(/\s+/g, ' ').trim()).filter(Boolean);
  return w.length ? `${q} AND (${w.map((x) => `"${x}"`).join(' OR ')})` : q;
};

/** Reasons that mean Claude was down, not that this one post could not be read (llm.ts). */
const AI_DOWN = /^Claude API (has no credits|key rejected|refused this key)/;

/** A phrase searched on 2+ days, 40+ posts, never a lead (QUERY_YIELD=on gives it fewer posts). */
export const isProvenDry = (h: QueryHistory | undefined) => !!h && h.days >= 2 && h.posts >= 40 && h.leads === 0;

const FREELANCE = new Set(['freelance_or_project', 'agency_or_partner']);

/** Someone would join as an employee (permanent or salaried contract), not as a freelancer or agency. */
export const employeeHire = (g: Pick<GateResult, 'hire_type' | 'provider_sought' | 'fulltime_job'>) =>
  !FREELANCE.has(g.hire_type) && (g.hire_type === 'employee_permanent' || g.hire_type === 'employee_contract' || g.provider_sought === 'employee' || g.fulltime_job);

/** Gambling or illegal work; an agency with gambling among other sectors unless that is allowed. */
export const isRestricted = (r: string | null | undefined, allowMixed: boolean, dropHighRisk = false) =>
  r === 'gambling' || r === 'illegal' || (r === 'mixed_includes_gambling' && !allowMixed) || (r === 'high_risk' && dropHighRisk);

/** A required language the team does not work in ("ar" when only "en,hi" are fine). */
export function otherLanguage(required: string[] | null | undefined, ok: string[]): string | null {
  return (required ?? []).map((l) => l.trim().toLowerCase().slice(0, 2)).find((l) => l && !ok.includes(l)) ?? null;
}

/**
 * Content verdicts where a strong ask (buyer score 60+) gets a second AI reading. The two about place
 * and language since 17 Dec 2026: a freelance ask for a UAE project (score 85) was dropped as
 * local_only on one reading and passed on the next.
 */
const SECOND_LOOK = new Set(['off_topic', 'not_buyer', 'low_score', 'other_platform', 'local_only', 'language_required']);

/** The provider must be somewhere. "UAE market experience" is a skill, not a place. */
const mustBeLocal = (g: GateResult) => g.local_provider_required && !/\b(experience|market|knowledge)\b/i.test(g.required_place ?? '');

/** An agency looking for freelancers for its clients' ads: it names itself like a seller, but it is asking. */
const agencyAsks = (g: GateResult) =>
  g.lead_type === 'agency_partnership' && !g.self_promo && g.provider_sought === 'freelancer' && g.hire_type === 'freelance_or_project';

/**
 * Outside help is wanted. The AI's one yes/no check for it said no where its other answers said yes: of
 * the team's 205 hand-picked requests (Nov-Dec 2026) it lost "looking for a Performance Marketer for my
 * brand" and a paid freelance role for the US market. A score of 55+ keeps out learners and trainers
 * (25-35 on the stored posts).
 */
const wantsOutside = (g: GateResult) => g.checks?.wants_outside_help === true || agencyAsks(g) ||
  ((g.author_role === 'buyer' || g.author_role === 'hiring_company') && ['agency', 'freelancer', 'either'].includes(g.provider_sought) &&
    !g.fulltime_job && !employeeHire(g) && !g.self_promo && g.buyer_score >= 55);

/**
 * "Looking for a marketing agency" with no word about ads: relevance 35, yet the client an agency wants
 * (a UK maintenance company on the team's list, 12 points). Affiliate, influencer and revenue-share asks
 * score under 45 as buyers and stay off topic.
 */
const wantsMarketingAgency = (g: GateResult) => g.relevance_score >= 30 && g.author_role === 'buyer' && g.buyer_score >= 45 &&
  g.hire_type === 'agency_or_partner' && g.checks?.wants_outside_help === true && !g.other_platform_only;

/**
 * What the post says, before location: a drop verdict, or null when it is a buyer's post that
 * passes every content check. Same rules as always; the AI answers, the code decides.
 */
export function contentVerdict(dc: Config['discovery'], g: GateResult): string | null {
  const v = baseVerdict(dc, g);
  return dc.hiringSecondary ? asHiringLead(dc, g, v) : v;
}

/**
 * HIRING_LEADS=secondary (owner, 14 Dec 2026): the author's own company hiring an employee for
 * this work becomes a secondary lead (hiring_lead), to be pitched a freelancer or agency instead.
 * A recruiter's or jobs page's role stays a job (the DM would reach the recruiter, not the
 * company), and a hire the team could not take on (on-site elsewhere, another language, another
 * ad platform only) is dropped as it would be for a buyer. A big company's salaried hire
 * (mnc_salaried) never gets here: the owner ruled those out on 3 Dec 2026.
 */
function asHiringLead(dc: Config['discovery'], g: GateResult, v: string | null): string | null {
  if (v !== 'permanent_job' && v !== 'hiring_off') return v;
  if (g.author_role === 'job_board_or_recruiter') return v;
  if (mustBeLocal(g) && (g.required_country ?? '').trim().toUpperCase() !== servedHome(dc)) return 'local_only';
  if (otherLanguage(g.languages_required, dc.okLanguages)) return 'language_required';
  if (g.other_platform_only) return 'other_platform';
  if (g.author_role === 'seller' || g.self_promo || g.lead_type === 'seller') return 'self_promo';
  if (g.author_role === 'job_seeker') return 'not_buyer';
  return 'hiring_lead';
}

/** The country whose local asks the team serves: its own, unless no lead from there is wanted. */
const servedHome = (dc: Config['discovery']) => (dc.homeMaxShare > 0 ? dc.homeCountry : '');

function baseVerdict(dc: Config['discovery'], g: GateResult): string | null {
  const s = score(g.checks, g.lead_type);
  const outside = wantsOutside(g);
  // A big company hiring an employee (full-time, or salaried on contract / fixed-term) is not a
  // client for an outside freelancer, whoever posts it (the owner, 3 Dec 2026: "MNCs hiring
  // employees for contractual roles do not count"; e.g. a Dentsu team hire).
  const mncHire = g.large_company && (g.fulltime_job || g.employment_contract) && !outside;
  return !g.is_english ? 'not_english'
    : g.relevance_score < dc.minRelevance && !wantsMarketingAgency(g) ? 'off_topic'
    // Influencers and marketers sharing tips: written for an audience, nobody is buying.
    : g.post_kind === 'tips_or_opinion' ? 'tips_post'
    // No gambling or illegal work, ever (owner, 3 Dec 2026). An agency that lists gambling among
    // its client sectors is dropped too unless GAMBLING_MIXED=keep.
    : isRestricted(g.restricted_business, dc.allowMixedGambling, dc.dropHighRisk) ? 'restricted_business'
    : mncHire ? 'mnc_salaried'
    // Freelance and project work only, no jobs (owner, 3 Dec 2026: "less to none job posts").
    // A recruiter's or jobs page's post counts only when it is clearly freelance or agency work:
    // 6 of the 7 job board leads of 3 Dec were salaried full-time roles.
    : !dc.hiringLeads && g.author_role === 'job_board_or_recruiter' && !FREELANCE.has(g.hire_type) ? 'permanent_job'
    // The team works remotely from India, in English and Hindi (owner, 3 Dec 2026): "an agency
    // BASED IN CAIRO", on-site roles and "Arabic-speaking" asks cannot be served.
    // A provider required in the team's own country (India) can be served, while leads from there are wanted.
    : mustBeLocal(g) && (g.required_country ?? '').trim().toUpperCase() !== servedHome(dc) ? 'local_only'
    : otherLanguage(g.languages_required, dc.okLanguages) ? 'language_required'
    // Recruiters and job pages: secondary leads (a company needs the work), still checked for
    // location below; a plain drop when JOB_BOARD_LEADS=off.
    : g.author_role === 'job_board_or_recruiter' ? 'job_board'
    : (g.author_role === 'seller' && !agencyAsks(g)) || g.self_promo || g.lead_type === 'seller' ? 'self_promo'
    : g.author_role === 'job_seeker' ? 'not_buyer'
    // The ads work is on another platform only (a headhunter's LinkedIn Ads job scored
    // "hot 12" on a re-judge, 26 Nov): not the Meta ads service.
    : g.other_platform_only ? 'other_platform'
    // The three buying signals; hiring and pain can each be turned off in .env.
    // In-house hiring is off with HIRING_LEADS=off; "hiring a freelance media buyer" is a
    // buyer of the service, not a job, and stays.
    : g.signal === 'hiring' && !dc.hiringLeads && !outside && (g.fulltime_job || !['agency', 'freelancer', 'either'].includes(g.provider_sought)) ? 'hiring_off'
    : (g.author_role === 'hiring_company' || g.lead_type === 'recruitment') && !dc.hiringLeads && g.fulltime_job ? 'hiring_off'
    : g.lead_type === 'agency_partnership' && !dc.agencyLeads ? 'agency_off'
    : g.signal === 'pain' && !dc.painLeads ? 'pain_off'
    // Anyone else hiring an employee (permanent or salaried contract) is a job, not a client.
    : !dc.hiringLeads && employeeHire(g) ? 'permanent_job'
    // A lead wants outside help, or is a buying signal the .env allows (hiring, pain).
    : !outside && !(g.signal === 'hiring' && dc.hiringLeads) && !(g.signal === 'pain' && dc.painLeads) ? 'not_buyer'
    : s.points < dc.minIntentPoints ? 'low_score'
    : null;
}

/**
 * Where the author is, and the location verdict. The author's PROFILE location decides
 * first. A post whose author is elsewhere is kept only when the work or business is in a
 * target place NOW (the AI's post_country): a place merely named ("future expansion into
 * Dubai", a jobs page listing) does not count.
 */
function place(d: DiscoverDeps, plan: Plan, places: Place[], post: Post, rec: PostRec, g: GateResult): string {
  const dc = d.cfg.discovery;
  const signals = structuredSignals(post);
  const mention = mentionedTarget(post.text, places);
  const excluded = excludedOf(d);
  const author = resolve(g.author_country ? [...signals, { country: g.author_country, weight: 0.5, source: 'post_text' }] : signals, plan.targets);
  const authorHere = author.match === true && author.confidence >= dc.minLocationConfidence;
  const postCountry = g.post_country && plan.targets.some((x) => x.country === g.post_country) ? g.post_country : null;
  const postHere = dc.locationMatch === 'author_or_post' && !!postCountry;
  const loc = authorHere || !postHere ? author
    : { country: postCountry, city: mention?.country === postCountry ? mention.city : null, confidence: 1, evidence: `${author.evidence} · post:${postCountry}` };
  Object.assign(rec, { country: loc.country, city: loc.city, location_confidence: loc.confidence, location_evidence: loc.evidence });
  return author.country && excluded.includes(author.country) && author.confidence >= dc.minLocationConfidence ? 'excluded_location'
    // The work is in an excluded country even when the author is not ("looking for an ads
    // agency in India", from a profile in Nepal, was kept until 3 Dec 2026).
    : g.post_country && excluded.includes(g.post_country) ? 'excluded_location'
    // "Anywhere except ...": an author with no location signal at all is kept, country blank.
    : plan.targets.length === 0 && author.match === null ? 'keep'
    : authorHere || postHere ? 'keep'
    : author.match === null ? (dc.keepUnknownLocation ? 'keep' : 'unknown_location')
    : author.match ? 'weak_location'
    : 'wrong_location';
}

function newPostRec(p: Post, now: Date): PostRec {
  return {
    post_id: p.id, post_url: p.url, posted_at: p.postedAt, query: p.query,
    author_name: p.author.name, author_url: p.author.url, author_type: p.author.type, headline: p.author.headline,
    text: p.text, verdict: 'unclassified', buyer_score: 0, relevance_score: 0, author_role: null, signal: null, provider_sought: null, matched_phrase: null, need: null, engagement: null, urgency: null,
    company: null, country: null, city: null, location_confidence: 0, location_evidence: null, reason: null,
    intent_points: 0, tier: null, lead_type: null, signals: null, evidence: null, first_dm: null,
    lead_id: 0, fetched_at: now.toISOString(),
  };
}

function domainOf(website: string | null): string | null {
  if (!website) return null;
  try {
    const host = new URL(/^https?:\/\//i.test(website) ? website : `https://${website}`).hostname.replace(/^www\./, '');
    return isLinkService(host) ? null : host; // a Calendly or Linktree link is not the company's domain
  } catch { return null; }
}

export function leadFromPost(p: Post, rec: PostRec): NewLead {
  const a = p.author;
  const post = { post_url: p.url || null, posted_at: p.postedAt || null, post_text: p.text, country: rec.country, score: rec.buyer_score };
  if (a.type === 'company') {
    // A company page has no "latest post" lookup: its qualifying post stands in.
    return { linkedin_url: a.url, full_name: a.name, company: a.name, website: a.website, company_domain: domainOf(a.website), last_post_url: p.url || null, ...post };
  }
  const parts = a.name.split(/\s+/).filter(Boolean);
  return {
    linkedin_url: a.url,
    full_name: a.name,
    first_name: a.firstName ?? parts[0] ?? null,
    last_name: a.lastName ?? (parts.slice(1).join(' ') || null),
    company: rec.company,
    // A person's own website is often their company's; the crawl decides what it holds.
    website: a.website,
    about: a.about,
    ...post,
  };
}

async function pool(jobs: (() => Promise<void>)[], n: number): Promise<void> {
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(Math.max(1, n), jobs.length) }, async () => {
    while (i < jobs.length) await jobs[i++]();
  }));
}

/**
 * What to search. The input's own "queries" are searched exactly as written, each as one
 * quoted phrase: a live test (2 Nov 2026) returned posts that all contained the phrase.
 * Otherwise the planner's keyword sets, minus its in-house "hiring <job title>" sets
 * when HIRING_LEADS=off (they only ever bring job adverts).
 */
export function searchQueries(spec: InputSpec, plan: Plan, hiringLeads: boolean): string[] {
  const own = (spec.queries ?? []).map((q) => q.replace(/"/g, '').replace(/\s+/g, ' ').trim()).filter(Boolean);
  if (own.length) return [...new Set(own.map((q) => `"${q}"`))];
  if (hiringLeads) return plan.queries;
  const jobs = new Set((plan.roles ?? []).map((r) => `hiring ${r}`.toLowerCase()));
  return plan.queries.filter((q) => !jobs.has(keywordSetsOf([q])[0].toLowerCase()));
}

// Verdicts an earlier version of the rules may have got wrong. A clear wrong_location stays.
const REJUDGE = new Set(['self_promo', 'off_topic', 'not_buyer', 'low_score', 'unknown_location', 'weak_location', 'unclassified', 'job_board', 'pre_job', 'pre_seller', 'pre_training']);

/** A stored post turned back into a Post, its author's location rebuilt from the evidence. */
export function postFromRec(r: PostRec): Post {
  const ev = r.location_evidence ?? '';
  const vote = (source: string) => ev.match(new RegExp(`${source}:([A-Z]{2})\\(`))?.[1] ?? null;
  // Posts stored before indexGeo existed carry "index_geo:WWW", which is the United States.
  const indexVote = vote('index_geo') ?? (/index_geo:WWW/.test(ev) ? 'US' : null);
  const hq = vote('company_hq');
  const parts = r.author_name.split(/\s+/).filter(Boolean);
  return {
    id: r.post_id,
    url: r.post_url,
    postedAt: r.posted_at,
    text: r.text,
    query: r.query,
    author: {
      type: r.author_type === 'company' ? 'company' : 'profile',
      name: r.author_name,
      url: r.author_url,
      headline: r.headline,
      firstName: parts[0] ?? null,
      lastName: parts.slice(1).join(' ') || null,
      about: null,
      website: null,
      countryCode: vote('profile'),
      city: null,
      locationText: null,
      companyName: r.company,
      offices: hq ? [{ country: hq, city: null, hq: true }] : [],
      indexCountry: indexVote,
      // Its profile was bought before when the evidence shows a profile or company location.
      profiled: /(^|\s)(profile|company_hq|company_office):/.test(ev),
    },
  };
}
