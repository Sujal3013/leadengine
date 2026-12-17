// The 29 Nov changes to discovery, against fakes (no network, no money): author profiles bought
// only after the AI passes a post, a second AI reading for deciding posts, "other platform only"
// posts, posts per phrase following results, one retry on an answer outside the schema, and the
// mapping of Apify's profile and company actors.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as z from 'zod';
import { loadConfig, type Config } from '../src/config.ts';
import { apifyProfiles, normalizePost, type AuthorDetails, type Post } from '../src/discovery/apify.ts';
import { contentVerdict, discover, isProvenDry, queryHistory, type PlanHolder } from '../src/discovery/discover.ts';
import type { GateResult } from '../src/discovery/gate.ts';
import { ClaudeLlm, type JsonRequest, type Llm } from '../src/discovery/llm.ts';
import type { Plan } from '../src/discovery/planner.ts';
import { MemoryStore, type PostRec } from '../src/storage/store.ts';
import { fakeApify } from './helpers.ts';

// "Anywhere except": the search the business runs today.
const spec = { service: 'Meta ads management', keywords: ['need a media buyer'], exclude_locations: ['India', 'Pakistan'] };
const plan: Plan = { queries: ['"need a media buyer"'], terms: ['media buyer'], negatives: [], roles: [], pains: [], targets: [] } as unknown as Plan;

class PlanStore extends MemoryStore implements PlanHolder { plan: Plan | null = plan; }

function cfg(over: Partial<Config['discovery']> = {}): Config {
  const c = loadConfig();
  return { ...c, discovery: { ...c.discovery, profileFetch: 'after_gate', apifyUsdPerPost: 0.002, secondOpinion: false, queryYield: false, leadMaxAgeDays: 0, jobBoardLeads: false, ...over } };
}

/** A post as the "short" profile mode returns it: no location, no company. */
function shortPost(id: string, name: string, text: string, type: 'profile' | 'company' = 'profile') {
  const slug = name.toLowerCase().replace(/\s+/g, '-');
  return {
    id, linkedinUrl: `https://www.linkedin.com/posts/${slug}_x-activity-${id}000000000000000`, content: text,
    postedAt: { date: `2026-11-${String(10 + Number(id)).padStart(2, '0')}T10:00:00.000Z` },
    author: { type, name, info: 'Founder', linkedinUrl: type === 'company' ? `https://www.linkedin.com/company/${slug}/` : `https://www.linkedin.com/in/${slug}` },
  };
}

/** The gate as a person would answer: an ask for an agency is a buyer; "I help brands" a seller. */
function gate(text: string): GateResult {
  const seller = /i help brands/i.test(text);
  const recruiter = /we are recruiting for a client/i.test(text);
  const mnc = /dentsu/i.test(text);
  return {
    is_english: true, relevance_score: 85, author_role: seller ? 'seller' : recruiter ? 'job_board_or_recruiter' : mnc ? 'hiring_company' : 'buyer', signal: seller ? 'none' : 'ask',
    provider_sought: mnc ? 'employee' : 'agency', is_buyer: !seller, self_promo: seller, fulltime_job: mnc, other_platform_only: /linkedin ads only/i.test(text),
    post_kind: seller ? 'self_promotion' : /5 tips/i.test(text) ? 'tips_or_opinion' : recruiter || mnc ? 'job_ad' : 'request', large_company: mnc, employment_contract: false,
    local_provider_required: /based in cairo|based in gurgaon|on-site/i.test(text), required_place: /based in cairo/i.test(text) ? 'Cairo' : /based in gurgaon/i.test(text) ? 'Gurgaon' : null,
    required_country: /based in cairo/i.test(text) ? 'EG' : /based in gurgaon/i.test(text) ? 'IN' : null,
    languages_required: /arabic-speaking/i.test(text) ? ['ar'] : /fluent english/i.test(text) ? ['en'] : [],
    hire_type: mnc || /join our team|monthly salary/i.test(text) ? 'employee_permanent' : /freelance/i.test(text) ? 'freelance_or_project' : recruiter ? 'unclear' : 'agency_or_partner',
    restricted_business: /casino/i.test(text) ? 'gambling' : /fake designer/i.test(text) ? 'illegal' : /clients include .*gambling/i.test(text) ? 'mixed_includes_gambling' : 'none',
    matched_phrase: 'need a media buyer', buyer_score: 80, need: 'ads', engagement: 'agency', urgency: 'medium', company: null,
    author_country: null, post_country: /agency in india/i.test(text) ? 'IN' : null, reason: 'r',
    checks: { wants_outside_help: !seller && !mnc, decision_maker: !seller, own_business: !seller, service_match: !seller, paid_engagement: false, specific_problem: false, budget_or_timing: false, invites_contact: false, asks_for_proof: false },
    lead_type: seller ? 'seller' : 'brand_buyer', evidence: '', first_dm: '',
  };
}

class GateLlm implements Llm {
  calls = 0;
  tweak: (g: GateResult, n: number) => GateResult;
  /** Change the n-th gate answer (0-based), to stage a disagreement. */
  constructor(tweak: (g: GateResult, n: number) => GateResult = (g) => g) { this.tweak = tweak; }
  async json<T>(req: JsonRequest<T>): Promise<{ data: T; usd: number }> {
    const n = this.calls++;
    return { data: this.tweak(gate(req.user), n) as T, usd: 0.0007 };
  }
}

const fetcher = (raw: any[]) => async (q: string) => raw.map((p) => normalizePost(p, q)).filter((p): p is Post => p !== null);

test('profiles are bought only for authors whose post passed the AI, then the location decides', async () => {
  const asked: { people: string[]; companies: string[] }[] = [];
  const fetchProfiles = async (people: string[], companies: string[]) => {
    asked.push({ people, companies });
    const m = new Map<string, AuthorDetails>();
    m.set('https://www.linkedin.com/in/sara-khan', { countryCode: 'AE', city: 'Dubai', locationText: 'Dubai', companyName: 'GlowLab', offices: [] });
    m.set('https://www.linkedin.com/in/ali-raza', { countryCode: 'PK', city: 'Lahore', locationText: 'Lahore', companyName: null, offices: [] });
    m.set('https://www.linkedin.com/company/desert-dental', { countryCode: null, city: null, locationText: null, companyName: 'Desert Dental', offices: [{ country: 'AE', city: 'Dubai', hq: true }], website: 'https://desertdental.ae' });
    return m;
  };
  const store = new PlanStore();
  const llm = new GateLlm();
  await discover({
    store, spec, cfg: cfg(), llm, now: () => new Date(), fetchProfiles,
    fetchPosts: fetcher([
      shortPost('1', 'Sara Khan', 'Can anyone recommend a Meta ads agency for our skincare brand?'),
      shortPost('2', 'Ali Raza', 'Looking for a media buyer agency for our store'),
      shortPost('3', 'Fake Guru', 'I help brands scale with Meta ads. DM me for a free audit'),
      shortPost('4', 'Desert Dental', 'We need a media buyer agency for our clinic', 'company'),
    ]),
  });
  const t = await store.load();
  const v = (id: string) => t.posts.find((p) => p.post_id === id)!;
  assert.equal(v('1').verdict, 'keep');
  assert.equal(v('1').country, 'AE');
  assert.equal(v('2').verdict, 'excluded_location', 'Pakistan: known only after the profile lookup');
  assert.equal(v('3').verdict, 'pre_seller', 'the seller never costs a profile');
  assert.equal(v('4').verdict, 'keep');
  assert.equal(v('4').country, 'AE', 'company page placed by its HQ from the company lookup');
  assert.equal(asked.length, 1, 'one batch');
  assert.deepEqual(asked[0].people.sort(), ['https://www.linkedin.com/in/ali-raza', 'https://www.linkedin.com/in/sara-khan']);
  assert.deepEqual(asked[0].companies, ['https://www.linkedin.com/company/desert-dental']);
  assert.equal(llm.calls, 3, 'one AI reading per post; the location step needs none');
  const sara = t.leads.find((l) => l.full_name === 'Sara Khan')!;
  assert.equal(sara.company, 'GlowLab', 'the lookup fills in the company');
  assert.equal(t.leads.find((l) => l.full_name === 'Desert Dental')!.company_domain, 'desertdental.ae');
  const profilesUsd = t.spend.filter((s) => s.source === 'apify-profiles').reduce((a, s) => a + s.usd, 0);
  assert.equal(Math.round(profilesUsd * 1000), 12, '3 profiles x $0.004');
});

test('a failed profile lookup loses nothing: the posts wait and are decided on the next run', async () => {
  const store = new PlanStore();
  const posts = [shortPost('1', 'Sara Khan', 'Can anyone recommend a Meta ads agency?')];
  await discover({ store, spec, cfg: cfg(), llm: new GateLlm(), now: () => new Date(), fetchPosts: fetcher(posts), fetchProfiles: async () => { throw new Error('apify down'); } });
  assert.equal((await store.load()).posts[0].verdict, 'needs_profile');
  assert.equal((await store.load()).leads.length, 0);
  const ok = async () => new Map<string, AuthorDetails>([['https://www.linkedin.com/in/sara-khan', { countryCode: 'GB', city: null, locationText: 'London', companyName: null, offices: [] }]]);
  await discover({ store, spec, cfg: cfg(), llm: new GateLlm(), now: () => new Date(), fetchPosts: fetcher(posts), fetchProfiles: ok });
  const t = await store.load();
  assert.equal(t.posts.length, 1, 'the post is not bought again');
  assert.equal(t.posts[0].verdict, 'keep');
  assert.equal(t.posts[0].country, 'GB');
});

test('a second AI reading settles the posts that decide a lead; the majority wins', async () => {
  const sellerOn = (ns: number[]) => (g: GateResult, n: number) => (ns.includes(n) ? { ...g, self_promo: true } : g);
  const run = async (llm: GateLlm) => {
    const store = new PlanStore();
    await discover({ store, spec, cfg: cfg({ profileFetch: 'with_post', secondOpinion: true }), llm, now: () => new Date(), fetchPosts: fetcher([shortPost('1', 'Sara Khan', 'Can anyone recommend a Meta ads agency?')]) });
    return (await store.load()).posts[0].verdict;
  };
  const agree = new GateLlm();
  assert.equal(await run(agree), 'keep');
  assert.equal(agree.calls, 2, 'two readings agree: done');
  const outvoted = new GateLlm(sellerOn([1]));
  assert.equal(await run(outvoted), 'keep', 'second reading says seller, third says buyer');
  assert.equal(outvoted.calls, 3);
  const dropped = new GateLlm(sellerOn([1, 2]));
  assert.equal(await run(dropped), 'self_promo', 'two of three readings say seller');
});

test('ads work on another platform only is not a Meta ads lead', async () => {
  const store = new PlanStore();
  await discover({ store, spec, cfg: cfg({ profileFetch: 'with_post' }), llm: new GateLlm(), now: () => new Date(), fetchPosts: fetcher([shortPost('1', 'Ahmed Atef', 'Hiring a freelance media buyer, LinkedIn Ads only, B2B lead gen')]) });
  assert.equal((await store.load()).posts[0].verdict, 'other_platform');
});

test('posts per phrase follow results when QUERY_YIELD=on: a phrase dry on 2 days gets fewer, never none', async () => {
  const rec = (q: string, day: string, lead = 0) => ({ query: q, fetched_at: `2026-11-${day}T10:00:00.000Z`, lead_id: lead, post_id: `${q}${day}${Math.random()}` }) as PostRec;
  const old: PostRec[] = [
    ...Array.from({ length: 30 }, () => rec('"dry phrase"', '01')), ...Array.from({ length: 15 }, () => rec('"dry phrase"', '05')),
    ...Array.from({ length: 50 }, () => rec('"good phrase"', '01')), rec('"good phrase"', '05', 7),
    ...Array.from({ length: 60 }, () => rec('"new phrase"', '05')),
  ];
  const h = queryHistory(old);
  assert.deepEqual([isProvenDry(h.get('"dry phrase"')), isProvenDry(h.get('"good phrase"')), isProvenDry(h.get('"new phrase"'))], [true, false, false], 'one day is not proof');
  for (const [on, dry] of [[true, 10], [false, 50]] as const) {
    const store = new PlanStore();
    const t = await store.load();
    t.posts.push(...old);
    await store.save(t);
    const asked = new Map<string, number>();
    const fetchPosts = async (q: string, max?: number) => { asked.set(q, max ?? -1); return []; };
    await discover({ store, spec: { ...spec, queries: ['dry phrase', 'good phrase', 'new phrase'] }, cfg: cfg({ queryYield: on, globalMaxPostsPerQuery: 50 }), llm: new GateLlm(), now: () => new Date(), fetchPosts });
    assert.deepEqual([asked.get('"dry phrase"'), asked.get('"good phrase"'), asked.get('"new phrase"')], [dry, 50, 50], `QUERY_YIELD ${on}`);
  }
});

test('an AI answer outside the schema is asked once more, then given up', async () => {
  const llm = new ClaudeLlm('test');
  let calls = 0;
  const parse = async () => {
    calls++;
    if (calls === 1) throw new Error('Failed to parse structured output: invalid_value');
    return { parsed_output: { ok: true }, usage: { input_tokens: 10, output_tokens: 5 }, stop_reason: 'end_turn' };
  };
  (llm as any).client = { messages: { parse } };
  const schema = z.object({ ok: z.boolean() });
  const r = await llm.json({ model: 'claude-haiku-5-5', system: 's', user: 'u', schema, effort: 'low', maxTokens: 10 });
  assert.deepEqual(r.data, { ok: true });
  assert.equal(calls, 2);
  calls = 0;
  (llm as any).client = { messages: { parse: async () => { calls++; throw new Error('overloaded'); } } };
  await assert.rejects(llm.json({ model: 'claude-haiku-5-5', system: 's', user: 'u', schema, effort: 'low', maxTokens: 10 }), /overloaded/);
  assert.equal(calls, 1, 'other errors are not retried here');
});

test('Apify profile and company lookups are mapped onto the author, 10 per run (the free plan limit)', async () => {
  const person = (u: string) => ({ linkedinUrl: u.split('?')[0], headline: 'Founder at GlowLab', about: 'Skincare', location: { linkedinText: 'Dubai, UAE', countryCode: 'AE', parsed: { countryCode: 'AE', city: 'Dubai' } }, experience: [{ companyName: 'GlowLab', endDate: null }, { companyName: 'Old Co', endDate: { text: '2020' } }] });
  const fetchImpl = fakeApify((actor, input) => actor.includes('profile-scraper')
    ? input.urls.map(person)
    : [{ linkedinUrl: 'https://www.linkedin.com/company/desert-dental/', name: 'Desert Dental', website: 'https://desertdental.ae', locations: [{ country: 'AE', headquarter: true, parsed: { countryCode: 'AE', city: 'Dubai' } }] }]);
  const people = ['https://www.linkedin.com/in/sara-khan?trk=x', ...Array.from({ length: 11 }, (_, i) => `https://www.linkedin.com/in/p${i}`)];
  const got = await apifyProfiles({ token: 't', fetchImpl })(people, ['https://www.linkedin.com/company/desert-dental']);
  assert.deepEqual(got.get('https://www.linkedin.com/in/sara-khan'), { countryCode: 'AE', city: 'Dubai', locationText: 'Dubai, UAE', companyName: 'GlowLab', offices: [], about: 'Skincare', headline: 'Founder at GlowLab' });
  const c = got.get('https://www.linkedin.com/company/desert-dental')!;
  assert.deepEqual([c.website, c.offices[0].country, c.offices[0].hq], ['https://desertdental.ae', 'AE', true]);
  assert.deepEqual(fetchImpl.started.filter((s) => s.actor.includes('profile')).map((s) => s.input.urls.length), [10, 2], '12 people: two runs');
  assert.equal(got.size, 13);
});

// ------------------------------------------------------------------ the owner's rules, 3 Dec 2026

const days = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString();
const dated = (raw: any, ageDays: number) => ({ ...raw, postedAt: { date: days(ageDays) } });
const profiles = (where: Record<string, string>) => async (people: string[], companies: string[]) =>
  new Map<string, AuthorDetails>([...people, ...companies].map((u) => [u.split('?')[0].replace(/\/+$/, '').toLowerCase(), { countryCode: where[u.split('/').filter(Boolean).pop()!] ?? 'GB', city: null, locationText: null, companyName: null, offices: [] }]));

test('owner rules: a week at most, no tips posts, no big-company hires, job boards are secondary leads, excluded places stay out', async () => {
  const store = new PlanStore();
  const llm = new GateLlm();
  await discover({
    store, spec, cfg: cfg({ leadMaxAgeDays: 7, jobBoardLeads: true }), llm, now: () => new Date(),
    fetchProfiles: profiles({ 'pk-recruiter': 'PK' }),
    fetchPosts: fetcher([
      dated(shortPost('1', 'Fresh Buyer', 'Can anyone recommend a Meta ads agency for our brand?'), 2),
      dated(shortPost('2', 'Old Buyer', 'Can anyone recommend a Meta ads agency for our brand?'), 20),
      dated(shortPost('3', 'Guru', '5 tips to scale your Meta ads: who needs an agency anyway?'), 1),
      dated(shortPost('4', 'Big Agency', 'My team at Dentsu is hiring a media buyer, apply now'), 1),
      dated(shortPost('5', 'Uk Recruiter', 'We are recruiting for a client: a freelance Meta ads specialist'), 1),
      dated(shortPost('6', 'Pk Recruiter', 'We are recruiting for a client: a freelance Meta ads specialist'), 1),
      dated(shortPost('7', 'Nepal Founder', 'Looking for an ads agency in India for our DTC brands'), 1),
    ]),
  });
  const t = await store.load();
  const v = (id: string) => t.posts.find((p) => p.post_id === id)!.verdict;
  assert.deepEqual(['1', '2', '3', '4', '5', '6', '7'].map(v), ['keep', 'too_old', 'tips_post', 'mnc_salaried', 'job_board', 'excluded_location', 'excluded_location']);
  assert.equal(llm.calls, 6, 'the 20-day-old post never reaches the AI');
  assert.deepEqual(t.leads.map((l) => l.full_name).sort(), ['Fresh Buyer', 'Uk Recruiter'], 'the job board post is a (secondary) lead');
});

test('the Apify run budget: searches and profile lookups that do not fit wait for the next run', async () => {
  const dir = await (await import('node:fs/promises')).mkdtemp((await import('node:path')).join((await import('node:os')).tmpdir(), 'budget-'));
  const file = (await import('node:path')).join(dir, 'run.json');
  const { RunBudget } = await import('../src/shared/budget.ts');
  // Posts cost $0.002 each and every phrase returns its full 10: $0.02 per phrase. With $0.05,
  // two phrases run ($0.04); the third's worst case does not fit; $0.01 is left for 2 profiles.
  const budget = new RunBudget(0.05, file);
  const asked: string[] = [];
  let n = 10;
  const store = new PlanStore();
  await discover({
    store, spec: { ...spec, queries: ['a', 'b', 'c', 'd'] }, cfg: cfg({ globalMaxPostsPerQuery: 10, fetchConcurrency: 1 }), llm: new GateLlm(), now: () => new Date(), budget,
    fetchProfiles: profiles({}),
    fetchPosts: async (q) => {
      asked.push(q);
      return Array.from({ length: 10 }, () => { n++; return normalizePost(shortPost(String(n), `Buyer ${n}`, 'Can anyone recommend a Meta ads agency?'), q)!; });
    },
  });
  assert.deepEqual(asked, ['"a"', '"b"'], 'the third phrase would not fit');
  assert.equal(Math.round(budget.used * 1000), 48, '20 posts + 2 profiles');
  const t = await store.load();
  assert.equal(t.posts.filter((p) => p.verdict === 'keep').length, 2, 'the two newest posts got their profile');
  assert.equal(t.posts.filter((p) => p.verdict === 'needs_profile').length, 18, 'the rest wait for the next run, not bought again');
  // The next step of the same run (jobs) reads what is left from the file.
  assert.equal(Math.round(new RunBudget(0.05, file).left() * 1000), 2);
});

test('posts that need a provider in their own place, or another language than English/Hindi, are dropped', async () => {
  const store = new PlanStore();
  await discover({
    store, spec, cfg: cfg({ profileFetch: 'with_post' }), llm: new GateLlm(), now: () => new Date(),
    fetchPosts: fetcher([
      shortPost('1', 'Cairo Brand', 'Looking for a marketing agency BASED IN CAIRO for our Meta ads'),
      shortPost('2', 'Gulf Brand', 'Need an Arabic-speaking media buyer agency for our launch'),
      shortPost('3', 'Uk Brand', 'Need a media buyer agency, fluent English, fully remote'),
      shortPost('4', 'Dubai Store', 'Looking for a media buyer agency for our Dubai store, remote is fine'),
    ]),
  });
  const t = await store.load();
  const v = (id: string) => t.posts.find((p) => p.post_id === id)!.verdict;
  assert.deepEqual([v('1'), v('2'), v('3'), v('4')], ['local_only', 'language_required', 'keep', 'keep'], 'the Dubai store is the client\'s place, not the provider\'s');
});

test('posts for gambling or illegal businesses are never leads, also agencies that list gambling among their clients', async () => {
  for (const [allowMixedGambling, mixed] of [[false, 'restricted_business'], [true, 'keep']] as const) {
    const store = new PlanStore();
    await discover({
      store, spec, cfg: cfg({ profileFetch: 'with_post', allowMixedGambling }), llm: new GateLlm(), now: () => new Date(),
      fetchPosts: fetcher([
        shortPost('1', 'Crown Coins', 'Looking for a Meta ads agency for our online casino, remote'),
        shortPost('2', 'Lux Copies', 'Need a media buyer agency to sell fake designer bags'),
        shortPost('3', 'Mixed Agency', 'Need a media buyer agency, our clients include retail, travel and gambling'),
        shortPost('4', 'Clean Brand', 'Need a media buyer agency for our skincare brand'),
      ]),
    });
    const t = await store.load();
    const v = (id: string) => t.posts.find((p) => p.post_id === id)!.verdict;
    assert.deepEqual([v('1'), v('2'), v('3'), v('4')], ['restricted_business', 'restricted_business', mixed, 'keep'], `GAMBLING_MIXED ${allowMixedGambling ? 'keep' : 'drop'}`);
  }
});

test('freelance and agency asks are leads; employee hiring is not, also from recruiters', async () => {
  const store = new PlanStore();
  await discover({
    store, spec, cfg: cfg({ profileFetch: 'with_post', jobBoardLeads: true, hiringLeads: false }), llm: new GateLlm(), now: () => new Date(),
    fetchPosts: fetcher([
      shortPost('1', 'Brand Owner', 'Looking for a freelance Meta ads specialist for our store'),
      shortPost('2', 'Brand Two', 'Looking for a media buyer agency to run our ads'),
      shortPost('3', 'Hiring Brand', 'Media buyer wanted to join our team, monthly salary'),
      shortPost('4', 'Uk Recruiter', 'We are recruiting for a client: a freelance Meta ads specialist'),
      shortPost('5', 'Job Page', 'We are recruiting for a client: media buyer, apply now'),
    ]),
  });
  const t = await store.load();
  const v = (id: string) => t.posts.find((p) => p.post_id === id)!.verdict;
  assert.deepEqual(['1', '2', '3', '4', '5'].map(v), ['keep', 'keep', 'permanent_job', 'job_board', 'permanent_job']);
});

test('the posts window: known actor windows pass as they are; any number of hours becomes a cutoff date', async () => {
  const { postedWindow } = await import('../src/discovery/apify.ts');
  assert.deepEqual(postedWindow('24h'), { postedLimit: '24h' });
  assert.deepEqual(postedWindow('week'), { postedLimit: 'week' });
  const now = Date.parse('2026-12-12T12:00:00Z');
  assert.deepEqual(postedWindow('48h', now), { postedLimitDate: '2026-12-10T12:00:00.000Z' });
});

test('India as a target (HOME_MAX_SHARE above 0): a provider required in India can be served (the team is there)', async () => {
  const store = new PlanStore();
  const india = { ...spec, exclude_locations: ['Pakistan', 'Bangladesh', 'Sri Lanka'] };
  await discover({
    store, spec: india, cfg: cfg({ profileFetch: 'with_post', homeCountry: 'IN', homeMaxShare: 0.4 }), llm: new GateLlm(), now: () => new Date(),
    fetchPosts: fetcher([
      shortPost('1', 'Delhi Brand', 'Looking for a media buyer agency based in Gurgaon for our D2C brand'),
      shortPost('2', 'Cairo Brand', 'Looking for a marketing agency BASED IN CAIRO for our Meta ads'),
    ]),
  });
  const t = await store.load();
  const v = (id: string) => t.posts.find((p) => p.post_id === id)!.verdict;
  assert.deepEqual([v('1'), v('2')], ['keep', 'local_only']);
});

test('HOME_MAX_SHARE=0 (17 Dec 2026): no lead from India, though the input file does not list it', async () => {
  const store = new PlanStore();
  const india = { ...spec, exclude_locations: ['Pakistan', 'Bangladesh', 'Sri Lanka'] };
  await discover({
    store, spec: india, cfg: cfg({ profileFetch: 'with_post', homeCountry: 'IN', homeMaxShare: 0 }), llm: new GateLlm(), now: () => new Date(),
    fetchPosts: fetcher([
      shortPost('1', 'Delhi Brand', 'Looking for a media buyer agency based in Gurgaon for our D2C brand'),
      shortPost('2', 'Cairo Brand', 'Looking for a marketing agency BASED IN CAIRO for our Meta ads'),
    ]),
  });
  const t = await store.load();
  const v = (id: string) => t.posts.find((p) => p.post_id === id)!.verdict;
  assert.equal(v('2'), 'local_only');
  assert.notEqual(v('1'), 'keep', 'an ask for a provider in India is no longer served');
  assert.equal(t.leads.length, 0);
});

test('a company author given as ".../company/x/posts" is looked up and matched as ".../company/x"', async () => {
  const { authorPage, normUrl } = await import('../src/discovery/apify.ts');
  assert.equal(authorPage('https://www.linkedin.com/company/calmunity/posts?trk=x'), 'https://www.linkedin.com/company/calmunity');
  assert.equal(authorPage('https://www.linkedin.com/in/sara-khan/recent-activity/all/'), 'https://www.linkedin.com/in/sara-khan');
  assert.equal(normUrl('https://www.linkedin.com/company/Calmunity/posts'), normUrl('https://www.linkedin.com/company/calmunity/'));
  const asked: string[] = [];
  const store = new PlanStore();
  const raw = shortPost('1', 'Calmunity', 'We need a media buyer agency for our wellness app', 'company');
  raw.author.linkedinUrl = 'https://www.linkedin.com/company/calmunity/posts';
  await discover({
    store, spec, cfg: cfg(), llm: new GateLlm(), now: () => new Date(), fetchPosts: fetcher([raw]),
    fetchProfiles: async (_people, companies) => {
      asked.push(...companies);
      return new Map([['https://www.linkedin.com/company/calmunity', { countryCode: null, city: null, locationText: null, companyName: 'Calmunity', offices: [{ country: 'GB', city: null, hq: true }] }]]);
    },
  });
  const t = await store.load();
  assert.deepEqual(asked, ['https://www.linkedin.com/company/calmunity']);
  assert.equal(t.posts[0].verdict, 'keep', 'decided, not left waiting');
  assert.equal(t.leads[0].linkedin_url, 'https://www.linkedin.com/company/calmunity');
});

// ------------------------------------------------------------------ broad phrases, 15 Dec 2026

const broad = { ...spec, queries: ['looking for a freelance', 'hiring a freelance', 'freelance marketer', 'need a media buyer'] };
const words = { 'Looking for a  freelance': ['ads', 'marketing'], 'hiring a freelance': ['ads', 'marketing'], 'freelance marketer': ['ads', 'media'] };

test('query_with_any: a broad phrase is searched with its topic words; other phrases as written', async () => {
  const asked: [string, number | undefined][] = [];
  const log: string[] = [];
  const store = new PlanStore();
  await discover({
    store, spec: { ...broad, query_with_any: words, query_max_posts: { 'hiring a freelance': 25 } }, cfg: cfg({ globalMaxPostsPerQuery: 50 }), llm: new GateLlm(), now: () => new Date(), log: (m) => log.push(m),
    fetchPosts: async (q, max) => {
      asked.push([q, max]);
      return q.startsWith('"hiring') ? [normalizePost(shortPost('1', 'Shop Owner', 'Hiring a freelance specialist for our Meta ads, remote'), q)!] : [];
    },
  });
  assert.deepEqual(asked.sort(), [
    ['"freelance marketer" AND ("ads" OR "media")', 50],
    ['"hiring a freelance" AND ("ads" OR "marketing")', 25],
    ['"looking for a freelance" AND ("ads" OR "marketing")', 50],
    ['"need a media buyer"', 50],
  ], 'the cap of the plain phrase still applies, and no second search');
  assert.equal((await store.load()).posts[0].query, '"hiring a freelance" AND ("ads" OR "marketing")', 'the search is recorded as it was sent');
  assert.ok(log.includes('narrowed searches: 3, 1 posts, 1 with a topic word'));
  const { validateSpec } = await import('../src/storage/workbook.ts');
  assert.throws(() => validateSpec({ ...broad, query_with_any: { 'freelance marketer': [] } }), /needs a list of words/);
  assert.throws(() => validateSpec({ ...broad, query_with_any: { 'freelance marketer': 'ads' as any } }), /needs a list of words/);
});

test('query_with_any: when LinkedIn returns nothing for every narrowed search, the phrases are searched plain', async () => {
  const asked: string[] = [];
  const store = new PlanStore();
  await discover({
    store, spec: { ...broad, query_with_any: words }, cfg: cfg({ profileFetch: 'with_post' }), llm: new GateLlm(), now: () => new Date(),
    fetchPosts: async (q) => {
      asked.push(q);
      return q === '"hiring a freelance"' ? [normalizePost(shortPost('1', 'Shop Owner', 'Hiring a freelance specialist for our Meta ads, remote'), q)!] : [];
    },
  });
  assert.equal(asked.length, 7, '4 searches, then the 3 broad phrases again');
  assert.deepEqual(asked.slice(4).sort(), ['"freelance marketer"', '"hiring a freelance"', '"looking for a freelance"']);
  assert.equal((await store.load()).leads.length, 1, 'the lead is not lost');
});

test('unread posts do not count against their phrase, and posts left unread when Claude had no credits are judged', async () => {
  const rec = (n: number, day: string, verdict: string) => ({ query: '"broad"', fetched_at: `2026-12-${day}T10:00:00.000Z`, lead_id: 0, post_id: `u${n}`, verdict }) as PostRec;
  const half = [...Array.from({ length: 30 }, (_, i) => rec(i, '13', 'off_topic')), ...Array.from({ length: 30 }, (_, i) => rec(100 + i, '14', 'unclassified'))];
  assert.equal(isProvenDry(queryHistory(half).get('"broad"')), false, '30 read posts are not 40');

  const store = new PlanStore();
  const posts = [shortPost('1', 'Sara Khan', 'Can anyone recommend a Meta ads agency?'), shortPost('2', 'Odd Post', 'Can anyone recommend a Meta ads agency, please?')];
  const go = (raw: any[]) => discover({ store, spec, cfg: cfg({ profileFetch: 'with_post' }), llm: new GateLlm(), now: () => new Date(), fetchPosts: fetcher(raw) });
  await go(posts);
  const t = await store.load();
  t.leads.length = 0;
  Object.assign(t.posts[0], { verdict: 'unclassified', lead_id: 0, reason: 'Claude API has no credits: add credits at platform.claude.com -> Settings -> Billing' });
  Object.assign(t.posts[1], { verdict: 'unclassified', lead_id: 0, reason: 'claude-haiku-5-5 declined this request' });
  await store.save(t);
  await go([]);
  const v = new Map((await store.load()).posts.map((p) => [p.post_id, p.verdict]));
  assert.deepEqual([v.get('1'), v.get('2')], ['keep', 'unclassified'], 'a post Claude declined is not asked about for ever');
});

test('asks the team picked by hand and the gate used to lose; look-alikes stay out', () => {
  const dc = cfg().discovery;
  const base = gate('We need an agency');
  const no = { ...base.checks, wants_outside_help: false };
  const v = (over: Partial<GateResult>) => contentVerdict(dc, { ...base, ...over });
  // a skill in a market is not a place
  assert.equal(v({ local_provider_required: true, required_place: 'UAE market experience', required_country: 'AE' }), null);
  assert.equal(v({ local_provider_required: true, required_place: 'Cairo', required_country: 'EG' }), 'local_only');
  // "looking for a Performance Marketer for my brand"
  const brand = { checks: no, provider_sought: 'either', hire_type: 'unclear', buyer_score: 65, relevance_score: 70 } as const;
  assert.equal(v(brand), null);
  assert.equal(v({ ...brand, buyer_score: 35 }), 'not_buyer', 'someone who wants to learn ads');
  assert.notEqual(v({ ...brand, hire_type: 'employee_permanent' }), null, 'a salaried job stays a job');
  // a marketing agency wanted, ads not named
  const agency = { relevance_score: 35, buyer_score: 45, provider_sought: 'agency', hire_type: 'agency_or_partner' } as const;
  assert.equal(v(agency), null);
  assert.equal(v({ ...agency, buyer_score: 35 }), 'off_topic', 'affiliate and influencer partners');
  assert.equal(v({ ...agency, relevance_score: 15 }), 'off_topic');
  // an agency looking for freelancers, read as a seller
  const studio = { checks: no, author_role: 'seller', lead_type: 'agency_partnership', provider_sought: 'freelancer', hire_type: 'freelance_or_project', buyer_score: 35 } as const;
  assert.equal(v(studio), null);
  assert.equal(v({ ...studio, self_promo: true }), 'self_promo');
  assert.equal(v({ ...studio, provider_sought: 'agency', hire_type: 'agency_or_partner' }), 'self_promo', 'agencies offering to resell');
});

test('a strong ask dropped for its place gets a second reading', async () => {
  const store = new PlanStore();
  const llm = new GateLlm((g, n) => (n === 0 ? { ...g, local_provider_required: true, required_place: 'Dubai', required_country: 'AE' } : g));
  await discover({ store, spec, cfg: cfg({ profileFetch: 'with_post', secondOpinion: true }), llm, now: () => new Date(), fetchPosts: fetcher([shortPost('1', 'Sara Khan', 'Looking for a freelance Meta ads agency for a UAE project')]) });
  assert.equal(llm.calls, 3, 'two readings disagree, the third decides');
  assert.equal((await store.load()).posts[0].verdict, 'keep');
});
