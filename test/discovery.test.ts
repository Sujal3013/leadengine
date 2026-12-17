// Discovery against a fake Apify and a fake Claude: no network, no money.
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { loadConfig, type Config } from '../src/config.ts';
import { apifyFetcher, apifyLatestPosts, normalizeIndexPost, normalizePost, type Post } from '../src/discovery/apify.ts';
import { discover, type PlanHolder } from '../src/discovery/discover.ts';
import type { GateResult } from '../src/discovery/gate.ts';
import type { JsonRequest, Llm } from '../src/discovery/llm.ts';
import { resolve, structuredSignals, tldCountry } from '../src/discovery/location.ts';
import { buildQueries, semanticSets, type Plan } from '../src/discovery/planner.ts';
import { MemoryStore } from '../src/storage/store.ts';
import { resolveWorkbook } from '../src/storage/workbook.ts';
import { XlsxStore } from '../src/storage/xlsx.ts';
import { fakeApify } from './helpers.ts';

const spec = { service: 'Meta ads management', keywords: ['need a media buyer', 'recommend a meta ads agency'], locations: ['Dubai', 'UAE'] };

// ------------------------------------------------------------------ fixtures

function rawPost(id: string, o: { name: string; country?: string; type?: 'profile' | 'company'; text: string; website?: string; offices?: string[]; company?: string; at?: string }) {
  const slug = o.name.toLowerCase().replace(/\s+/g, '-');
  return {
    id, linkedinUrl: `https://www.linkedin.com/posts/${slug}_x-activity-${id}`, content: o.text,
    postedAt: { date: o.at ?? `2026-10-${String(10 + Number(id)).padStart(2, '0')}T10:00:00.000Z` },
    author: o.type === 'company'
      ? { type: 'company', name: o.name, linkedinUrl: `https://www.linkedin.com/company/${slug}/`, website: o.website ?? null,
          locations: (o.offices ?? []).map((c, i) => ({ headquarter: i === 0, parsed: { countryCode: c, city: c === 'AE' ? 'Dubai' : null } })) }
      : { type: 'profile', name: o.name, firstName: o.name.split(' ')[0], lastName: o.name.split(' ')[1] ?? null,
          linkedinUrl: `https://www.linkedin.com/in/${slug}?miniProfileUrn=x`, headline: 'Founder', website: o.website ?? null,
          about: 'About me', location: o.country ? { linkedinText: 'Somewhere', parsed: { countryCode: o.country, city: o.country === 'AE' ? 'Dubai' : null } } : null,
          experience: o.company ? [{ companyName: o.company, endDate: { text: 'Present' } }] : [] },
  };
}

const POSTS = [
  rawPost('1', { name: 'Sara Khan', country: 'AE', company: 'GlowLab', text: 'Our ROAS dropped. Can anyone recommend a Meta ads agency?' }),
  rawPost('2', { name: 'Ali Raza', country: 'PK', text: 'Looking for a media buyer for our Dubai clients' }),
  rawPost('3', { name: 'Fake Guru', country: 'AE', text: 'I help brands scale with Meta ads. DM me for a free audit' }),
  rawPost('4', { name: 'Hiring Co', country: 'AE', text: 'We are hiring a full-time in-office media buyer, 5+ years, send CV' }),
  rawPost('5', { name: 'Desert Dental', type: 'company', website: 'https://desertdental.ae', offices: [], text: 'We need a media buyer for our clinic campaigns' }),
  rawPost('6', { name: 'No Where', text: 'Need a meta ads freelancer asap' }),
  rawPost('7', { name: 'Sara Khan', country: 'AE', company: 'GlowLab', text: 'Still looking for a Meta ads agency, budget $3k/month' }),
  rawPost('8', { name: 'Tom Hill', country: 'GB', text: 'We need a meta ads agency for our Dubai launch next month' }),
  rawPost('9', { name: 'Joe Smith', country: 'US', text: 'Need a paid social specialist for our Austin store' }),
  rawPost('10', { name: 'UAE Jobs', type: 'company', offices: ['AE'], text: 'Acme LLC is hiring a media buyer in Dubai. Apply here' }),
  rawPost('11', { name: 'Build Co', country: 'AE', text: 'We are hiring a construction site engineer in Dubai' }),
];

/** Answers the planner and the gate by looking at the request, and counts calls. */
class FakeLlm implements Llm {
  calls = { plan: 0, gate: 0 };
  async json<T>(req: JsonRequest<T>): Promise<{ data: T; usd: number }> {
    if (req.system.includes('search phrases')) {
      this.calls.plan++;
      return {
        data: {
          service_terms: [
            { term: 'media buyer', provider: 'freelancer' },
            { term: 'meta ads agency', provider: 'company' },
            { term: 'Paid Social Specialist', provider: 'freelancer' },
          ],
          intents: ['need', 'looking for'],
          hiring_roles: ['paid media specialist'],
          pain_phrases: ['our ads stopped converting'],
          phrases: [{ of: 'need a media buyer', text: 'need help with facebook ads', voice: 'individual' }],
          negatives: ['dm me for', 'i help brands'],
          targets: [{ country: 'ae', city: 'Dubai' }],
        } as T,
        usd: 0.01,
      };
    }
    this.calls.gate++;
    const text = req.user.toLowerCase();
    const hiring = text.includes('hiring a full-time');
    const jobBoard = text.includes('apply here');
    const seller = text.includes('i help brands');
    const pain = text.includes('stopped converting');
    const g: GateResult = {
      is_english: true, is_buyer: !jobBoard && !seller, self_promo: seller, fulltime_job: hiring, other_platform_only: text.includes('linkedin ads only'),
      post_kind: text.includes('5 tips') ? 'tips_or_opinion' : jobBoard || hiring ? 'job_ad' : seller ? 'self_promotion' : 'request',
      large_company: text.includes('dentsu'), employment_contract: text.includes('12-month contract'),
      local_provider_required: text.includes('based in cairo'), required_place: text.includes('based in cairo') ? 'Cairo' : null, required_country: text.includes('based in cairo') ? 'EG' : null,
      languages_required: text.includes('arabic-speaking') ? ['ar'] : [],
      restricted_business: text.includes('casino') ? 'gambling' : 'none',
      hire_type: hiring ? 'employee_permanent' : jobBoard ? 'unclear' : text.includes('freelancer') ? 'freelance_or_project' : 'agency_or_partner',
      relevance_score: text.includes('construction') ? 10 : 85,
      author_role: jobBoard ? 'job_board_or_recruiter' : seller ? 'seller' : hiring ? 'hiring_company' : 'buyer',
      signal: jobBoard || seller ? 'none' : hiring ? 'hiring' : pain ? 'pain' : 'ask',
      provider_sought: hiring ? 'employee' : text.includes('freelancer') ? 'freelancer' : 'agency',
      matched_phrase: text.includes('media buyer') ? 'need a media buyer' : 'recommend a meta ads agency',
      buyer_score: hiring ? 65 : text.includes('budget') ? 90 : 75,
      need: 'Meta ads help', engagement: hiring ? 'fulltime' : 'agency', urgency: 'medium',
      company: text.includes('glowlab') ? 'GlowLab' : null,
      author_country: text.includes('our clinic') ? 'AE' : null,
      post_country: text.includes('dubai launch') ? 'AE' : null,
      reason: 'asks for help',
      // The checklist as a person would tick it: an ask is outside help from an owner;
      // a hiring post and a pain post come from owners too, without the ask.
      checks: {
        wants_outside_help: !jobBoard && !seller && !hiring && !pain,
        decision_maker: !jobBoard && !seller, own_business: !jobBoard && !seller,
        specific_problem: pain || text.includes('roas'), budget_or_timing: text.includes('budget') || text.includes('next month'),
        service_match: !jobBoard && !seller, paid_engagement: false, invites_contact: false, asks_for_proof: false,
      },
      lead_type: jobBoard || hiring ? 'recruitment' : seller ? 'seller' : pain ? 'problem_advertiser' : 'brand_buyer',
      evidence: '', first_dm: seller || jobBoard ? '' : 'Quick question about your ads?',
    };
    return { data: g as T, usd: 0.0002 };
  }
}

class PlanStore extends MemoryStore implements PlanHolder { plan: Plan | null = null; }

// The baseline is the one-reading, profile-with-post flow; the tests of the second opinion and
// of profiles bought after the AI switch those on themselves.
function cfg(over: Partial<Config['discovery']> = {}, dailySpendCapUsd = 35): Config {
  const c = loadConfig();
  return { ...c, dailySpendCapUsd, discovery: { ...c.discovery, profileFetch: 'with_post', apifyUsdPerPost: 0.004, secondOpinion: false, leadMaxAgeDays: 0, jobBoardLeads: false, ...over } };
}

function fetcher(posts: any[]) {
  let calls = 0;
  const f = async (q: string) => { calls++; return posts.map((p) => normalizePost(p, q)).filter((p): p is Post => p !== null); };
  return Object.assign(f, { get calls() { return calls; } });
}

/** Fake "latest post" lookup: each person's latest post is a fixed URL. */
const latest = async (urls: string[]) => new Map(urls.map((u) => [u, { url: `${u}/recent-activity/latest`, postedAt: '2026-10-30T00:00:00.000Z' }]));

// ------------------------------------------------------------------ tests

test('normalizePost: person and company page', () => {
  const p = normalizePost(POSTS[0], 'q')!;
  assert.equal(p.author.url, 'https://www.linkedin.com/in/sara-khan');
  assert.equal(p.author.countryCode, 'AE');
  assert.equal(p.author.companyName, 'GlowLab');
  const c = normalizePost(rawPost('9', { name: 'Acme', type: 'company', offices: ['GB', 'AE'], text: 'x' }), 'q')!;
  assert.equal(c.author.type, 'company');
  assert.deepEqual(c.author.offices.map((o) => o.country), ['GB', 'AE']);
});

test('location: generic domains carry no country; votes are weighted', () => {
  assert.equal(tldCountry('https://brand.ae'), 'AE');
  assert.equal(tldCountry('shop.co.uk'), 'GB');
  assert.equal(tldCountry('startup.io'), null);
  assert.equal(tldCountry('brand.com'), null);
  const targets = [{ country: 'AE' }];
  assert.equal(resolve([], targets).match, null);
  const strong = resolve([{ country: 'AE', weight: 0.6, source: 'profile' }], targets);
  assert.deepEqual([strong.country, strong.confidence, strong.match], ['AE', 1, true]);
  assert.equal(resolve([{ country: 'AE', weight: 0.3, source: 'website' }], targets).confidence, 0.6);
  assert.equal(resolve(structuredSignals(normalizePost(POSTS[1], 'q')!), targets).match, false);
});

test('every industry alternative is searched, paired with a different way of asking', () => {
  const sets = semanticSets(
    ['need a media buyer'],
    ['media buyer', 'paid social specialist', 'performance marketer', 'ppc expert'],
    ['need', 'looking for', 'recommend'],
    ['need help with facebook ads', 'Need a media buyer'],
  );
  assert.deepEqual(sets, [
    'need a media buyer',
    'need media buyer',
    'looking for paid social specialist',
    'recommend performance marketer',
    'need ppc expert',
    'need help with facebook ads',
  ]);
});

test('queries: place-bound first (most UAE leads per dollar), then location-free', () => {
  const q = buildQueries(['need a media buyer', 'looking for paid social specialist', 'recommend ppc expert'], ['Dubai', 'UAE', 'Abu Dhabi'], { placeBound: 3, locationFree: 2 });
  assert.deepEqual(q, [
    'need a media buyer AND ("Dubai" OR "UAE")',
    'looking for paid social specialist AND ("Dubai" OR "UAE")',
    'recommend ppc expert AND ("Dubai" OR "UAE")',
    'need a media buyer',
    'looking for paid social specialist',
  ]);
  assert.deepEqual(buildQueries(['a "b" OR c'], [], { placeBound: 5, locationFree: 0 }), ['a b c'], 'quotes and Boolean words removed');
});

test('a target place is matched as a whole word, in the user\'s words or the country\'s name', async () => {
  const { targetPlaces, mentionedTarget } = await import('../src/discovery/location.ts');
  const places = targetPlaces(['Dubai', 'UAE'], [{ country: 'AE', city: 'Dubai' }]);
  assert.equal(mentionedTarget('Looking for an agency in Dubai!', places)?.country, 'AE');
  assert.equal(mentionedTarget('Hiring across the United Arab Emirates', places)?.country, 'AE');
  assert.equal(mentionedTarget('Dubaiwalla brand launch', places), null);
  assert.equal(mentionedTarget('Based in London', places), null);
});

test('stage 1 keeps buyers (people and companies, hiring included) in the target location', async () => {
  const llm = new FakeLlm();
  const store = new PlanStore();
  const r = await discover({ store, spec, cfg: cfg(), llm, fetchPosts: fetcher(POSTS), fetchLatestPosts: latest, now: () => new Date() });
  const t = await store.load();
  const verdict = (id: string) => t.posts.find((p) => p.post_id === id)!.verdict;

  assert.equal(verdict('1'), 'repeat_author', 'older post of an author who also has a newer one');
  assert.equal(verdict('7'), 'keep', 'newest post of that author is the one kept');
  assert.equal(verdict('2'), 'wrong_location', 'Lahore author; Dubai is only named, the AI does not place the work there');
  assert.equal(verdict('9'), 'wrong_location', 'US author, post names no target place');
  assert.equal(verdict('10'), 'job_board', 'a jobs page posting for another company is not a buyer');
  assert.equal(verdict('11'), 'off_topic', 'the whole post is about another kind of work');
  assert.equal(t.posts.find((p) => p.post_id === '6')!.provider_sought, 'freelancer');
  assert.equal(t.posts.find((p) => p.post_id === '4')!.author_role, 'hiring_company');
  assert.equal(verdict('3'), 'pre_seller', 'a clear seller pitch is dropped by the free word rules, before the AI');
  assert.equal(verdict('4'), 'keep', 'a company hiring for the role is a buyer too');
  assert.equal(verdict('5'), 'keep', 'company page placed by its .ae domain + the post text');
  assert.equal(verdict('6'), 'unknown_location');
  assert.equal(verdict('8'), 'keep', 'London author, but the work is needed in Dubai');
  assert.equal(t.posts.find((p) => p.post_id === '8')!.country, 'AE');
  assert.equal(t.posts.find((p) => p.post_id === '7')!.matched_phrase, 'recommend a meta ads agency');

  assert.equal(r.kept, 4);
  const sara = t.leads.find((l) => l.full_name === 'Sara Khan')!;
  assert.equal(sara.post_url, 'https://www.linkedin.com/posts/sara-khan_x-activity-7', 'lead holds the newest qualifying post');
  assert.match(sara.post_text!, /budget/);
  assert.deepEqual([sara.first_name, sara.last_name, sara.company, sara.country], ['Sara', 'Khan', 'GlowLab', 'AE']);
  assert.equal(sara.last_post_url, 'https://www.linkedin.com/in/sara-khan/recent-activity/latest');
  const dental = t.leads.find((l) => l.company === 'Desert Dental')!;
  assert.equal(dental.company_domain, 'desertdental.ae');
  assert.equal(dental.last_post_url, dental.post_url, 'company page: its qualifying post stands in for "last post"');
  assert.equal(t.fields.filter((f) => f.state === 'pending').length, 8, 'four leads open for enrichment');

  assert.equal(llm.calls.gate, 9, 'no AI call for the US author whose post names no target place, nor for the clear seller pitch');
  assert.deepEqual([...new Set(t.spend.map((s) => s.source))].sort(), ['apify', 'apify-last-post', 'claude-gate', 'claude-planner']);
});

test('LOCATION_MATCH=author: only where the author is based counts', async () => {
  const store = new PlanStore();
  await discover({ store, spec, cfg: cfg({ locationMatch: 'author' }), llm: new FakeLlm(), fetchPosts: fetcher([POSTS[7], POSTS[1]]), now: () => new Date() });
  const t = await store.load();
  assert.deepEqual(t.posts.map((p) => p.verdict), ['wrong_location', 'wrong_location']);
});

test('a second run reuses the plan and never re-judges a post it already has', async () => {
  const llm = new FakeLlm();
  const store = new PlanStore();
  const fetchPosts = fetcher(POSTS);
  await discover({ store, spec, cfg: cfg(), llm, fetchPosts, now: () => new Date() });
  const gateCalls = llm.calls.gate;
  const r2 = await discover({ store, spec, cfg: cfg(), llm, fetchPosts, now: () => new Date() });
  assert.equal(llm.calls.plan, 1, 'plan made once');
  assert.equal(llm.calls.gate, gateCalls, 'no post judged twice');
  assert.equal(r2.fresh, 0);
  assert.equal((await store.load()).leads.length, 4);
});

test('LOCATION_UNKNOWN=keep lets a buyer with no location signal through', async () => {
  const store = new PlanStore();
  await discover({ store, spec, cfg: cfg({ keepUnknownLocation: true }), llm: new FakeLlm(), fetchPosts: fetcher([POSTS[5]]), now: () => new Date() });
  assert.equal((await store.load()).posts[0].verdict, 'keep');
});

test('the daily budget limits how many queries run', async () => {
  const fetchPosts = fetcher(POSTS);
  // 10 posts x $0.004 = $0.04 a query; half of a $0.05 cap affords none.
  const r = await discover({ store: new PlanStore(), spec, cfg: cfg({}, 0.05), llm: new FakeLlm(), fetchPosts, now: () => new Date() });
  assert.equal(fetchPosts.calls, 0);
  assert.match(r.note, /daily budget/);
});

test('apify: the free-plan cap hidden in a run\'s dataset becomes a clear error', async () => {
  const f = fakeApify(() => [{ error: 'Free plan: max 10 items per run' }]);
  const fetchPosts = apifyFetcher({ token: 't', maxPosts: 25, postedLimit: 'week', profileMode: 'main', fetchImpl: f });
  await assert.rejects(fetchPosts('q'), /apify: Free plan/);
  assert.equal(f.started.length, 1, 'one run started, never repeated');
});

test('apify: posts come from a started run, read page by page; a run that finished but cannot be read keeps its cost and dataset', async () => {
  const many = Array.from({ length: 600 }, (_, i) => POSTS[i % POSTS.length]);
  const posts = await apifyFetcher({ token: 't', maxPosts: 600, postedLimit: 'week', profileMode: 'main', fetchImpl: fakeApify(() => many) })('q');
  assert.equal(posts.length, 600, 'three dataset pages of 250');
  const { apifyRun, ApifyRunError } = await import('../src/shared/apify-run.ts');
  const broken = (async (url: string, init?: RequestInit) => init?.method === 'POST'
    ? new Response(JSON.stringify({ data: { id: 'r1', status: 'SUCCEEDED', defaultDatasetId: 'ds1', usageTotalUsd: 1.09 } }), { status: 200 })
    : new Response('bad', { status: 400 })) as typeof fetch;
  await assert.rejects(apifyRun('a~b', {}, { token: 't', fetchImpl: broken }), (e: any) => e instanceof ApifyRunError && e.usd === 1.09 && e.datasetId === 'ds1');
});

test('apify latest post: own newest post wins over a repost', async () => {
  const items = [
    { type: 'post', linkedinUrl: 'https://li/repost', postedAt: { date: '2026-10-30T00:00:00Z' }, author: { linkedinUrl: 'https://www.linkedin.com/in/someone-else' }, query: { targetUrl: 'https://www.linkedin.com/in/sara' } },
    { type: 'post', linkedinUrl: 'https://li/own', postedAt: { date: '2026-10-29T00:00:00Z' }, author: { linkedinUrl: 'https://www.linkedin.com/in/sara/' }, query: { targetUrl: 'https://www.linkedin.com/in/sara' } },
  ];
  const f = (async () => new Response(JSON.stringify(items), { status: 200 })) as unknown as typeof fetch;
  const m = await apifyLatestPosts({ token: 't', fetchImpl: f })(['https://www.linkedin.com/in/sara']);
  assert.equal(m.get('https://www.linkedin.com/in/sara')?.url, 'https://li/own');
});

test('the plan and the posts are saved in the workbook and read back', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'leadengine-'));
  const { path } = await resolveWorkbook(dir, spec);
  const store = new XlsxStore({ path, spec });
  const llm = new FakeLlm();
  await discover({ store, spec, cfg: cfg(), llm, fetchPosts: fetcher(POSTS), now: () => new Date() });

  const again = new XlsxStore({ path, spec });
  const t = await again.load();
  assert.equal(again.plan?.queries.length, 14, '8 keyword sets (6 asks, 1 hiring, 1 pain) bound to Dubai/UAE, then 6 location-free');
  assert.ok(again.plan?.queries.includes('hiring paid media specialist AND ("Dubai" OR "UAE")'), 'hiring signal searched');
  assert.ok(again.plan?.queries.includes('our ads stopped converting AND ("Dubai" OR "UAE")'), 'pain signal searched');
  assert.deepEqual(again.plan?.roles, ['paid media specialist']);
  assert.deepEqual(again.plan?.pains, ['our ads stopped converting']);
  assert.equal(again.plan?.queries[0], 'need a media buyer AND ("Dubai" OR "UAE")');
  assert.equal(again.plan?.queries[8], 'need a media buyer');
  assert.deepEqual(again.plan?.terms, ['media buyer', 'meta ads agency', 'paid social specialist'], 'freelancer and company terms alternate');
  assert.deepEqual(again.plan?.targets, [{ country: 'AE', city: 'Dubai' }]);
  assert.equal(t.posts.length, 11);
  assert.equal(t.posts.find((p) => p.post_id === '7')?.verdict, 'keep');
  await discover({ store: again, spec, cfg: cfg(), llm, fetchPosts: fetcher(POSTS), now: () => new Date() });
  assert.equal(llm.calls.plan, 1, 'plan read back from the Inputs tab, not made again');
});

test('a job post saying "we offer" is not thrown away as a seller before the AI reads it', async () => {
  const llm = new FakeLlm();
  const store = new PlanStore();
  const hiring = rawPost('20', { name: 'Vera Vista', country: 'AE', text: "We're hiring a Performance Marketing Specialist in Dubai. We offer a competitive salary" });
  await discover({ store, spec, cfg: cfg(), llm, fetchPosts: fetcher([hiring]), now: () => new Date() });
  assert.equal(llm.calls.gate, 1, 'the AI judged it');
  assert.equal((await store.load()).posts[0].verdict, 'keep');
});

test('the UAE index: normalised, placed by its geo, and not judged twice when another source has the same post', async () => {
  const raw = {
    postKey: 'urn:li:share:1', text: ' Can anyone recommend a facebook ads freelancer?', author: 'Test Person',
    authorUrl: 'https://ae.linkedin.com/in/test-person-0000aaaa', authorType: 'person', createdAt: '2026-10-27T17:54:43+00:00', geo: 'ae',
    postUrl: 'https://www.linkedin.com/posts/test-person-0000aaaa_x-activity-7500000000000000001-5Ub_?trk=x',
  };
  const p = normalizeIndexPost(raw, 'q')!;
  assert.equal(p.author.url, 'https://www.linkedin.com/in/test-person-0000aaaa');
  assert.equal(p.id, '7500000000000000001');
  assert.deepEqual([p.author.firstName, p.author.lastName, p.author.indexCountry], ['Test', 'Person', 'AE']);
  assert.equal(normalizeIndexPost({ ...raw, authorUrl: null }, 'q'), null, 'no author, no lead');

  // The same post found by the main search too (different id, same activity number).
  const same = rawPost('9001', { name: 'Test Person', text: raw.text });
  same.linkedinUrl = raw.postUrl.split('?')[0];
  const llm = new FakeLlm();
  const store = new PlanStore();
  let indexCalls = 0;
  const fetchIndexPosts = async (_q: string, countries: string[]) => { indexCalls++; assert.deepEqual(countries, ['AE']); return [p]; };
  await discover({ store, spec, cfg: cfg(), llm, fetchPosts: fetcher([same]), fetchIndexPosts, now: () => new Date() });
  const t = await store.load();
  assert.ok(indexCalls > 0);
  assert.equal(t.posts.length, 1, 'one post, however many sources found it');
  assert.equal(llm.calls.gate, 1);
  assert.equal(t.leads.length, 1);
});

test('--rejudge gives posts dropped by older rules another look, without fetching anything', async () => {
  const llm = new FakeLlm();
  const store = new PlanStore();
  const t = await store.load();
  // Dropped by the old word filter ("we offer"), from a UAE author.
  t.posts.push({
    post_id: 'old1', post_url: 'https://www.linkedin.com/posts/vera_x-activity-7500000000000000001-a', posted_at: '2026-10-28T00:00:00Z',
    query: 'q', author_name: 'Vera Vista', author_url: 'https://www.linkedin.com/in/vera', author_type: 'profile', headline: null,
    text: "We're hiring a Performance Marketing Specialist in Dubai. We offer a competitive salary", verdict: 'self_promo',
    buyer_score: 0, relevance_score: 0, author_role: null, signal: null, provider_sought: null, matched_phrase: null, need: null, engagement: null,
    urgency: null, company: null, country: 'AE', city: null, location_confidence: 1, location_evidence: 'profile:AE(0.6)',
    reason: 'contains "we offer"', lead_id: 0, intent_points: 0, tier: null, lead_type: null, signals: null, evidence: null, first_dm: null, fetched_at: '2026-10-31T00:00:00Z',
  });
  await store.save(t);
  const fetchPosts = fetcher([]);
  await discover({ store, spec, cfg: cfg(), llm, fetchPosts, now: () => new Date(), rejudge: true });
  const after = await store.load();
  assert.equal(after.posts[0].verdict, 'keep');
  assert.equal(after.leads.length, 1);
  assert.equal(after.leads[0].country, 'AE');
});

test('index geo: "www" is the United States', async () => {
  const { indexGeo } = await import('../src/discovery/apify.ts');
  assert.deepEqual(['www', 'ae', 'WWW, in', 'uk', '', 'xyz'].map((g) => indexGeo(g)), ['US', 'AE', 'US', 'GB', null, null]);
});

test('--rejudge-only searches nothing and re-judges index posts once mis-placed as "WWW"', async () => {
  const llm = new FakeLlm();
  const store = new PlanStore();
  store.plan = { queries: ['need media buyer'], terms: [], roles: [], pains: [], negatives: [], targets: [{ country: 'US', city: null }], made_at: '' };
  const t = await store.load();
  t.posts.push({
    post_id: 'w1', post_url: 'https://www.linkedin.com/posts/amy_x-activity-7500000000000000002-a', posted_at: '2026-10-28T00:00:00Z',
    query: '[uae index] need media buyer', author_name: 'Amy Lee', author_url: 'https://www.linkedin.com/in/amy', author_type: 'profile', headline: null,
    text: 'Can anyone recommend a freelance media buyer for our Ohio store?', verdict: 'wrong_location',
    buyer_score: 0, relevance_score: 0, author_role: null, signal: null, provider_sought: null, matched_phrase: null, need: null, engagement: null,
    urgency: null, company: null, country: 'WWW', city: null, location_confidence: 1, location_evidence: 'index_geo:WWW(0.5)',
    reason: 'based in WWW; the post names no target place', lead_id: 0, intent_points: 0, tier: null, lead_type: null, signals: null, evidence: null, first_dm: null, fetched_at: '2026-10-31T00:00:00Z',
  });
  await store.save(t);
  const fetchPosts = fetcher(POSTS);
  await discover({ store, spec: { ...spec, locations: ['USA'] }, cfg: cfg(), llm, fetchPosts, now: () => new Date(), rejudge: true, fetch: false });
  const after = await store.load();
  assert.equal(fetchPosts.calls, 0, 'no Apify call');
  assert.equal(after.posts[0].verdict, 'keep');
  assert.equal(after.leads[0].country, 'US');
});

test('signal sets: asks lead, hiring and pain take turns, so a limit keeps all three', async () => {
  const { signalSets } = await import('../src/discovery/planner.ts');
  assert.deepEqual(
    signalSets(['need media buyer', 'recommend agency', 'need ppc expert'], ['seo specialist', 'paid media manager'], ['ads not converting']),
    ['need media buyer', 'recommend agency', 'hiring seo specialist', 'ads not converting', 'need ppc expert', 'hiring paid media manager'],
  );
});

test('hiring and pain signals become leads, and each can be switched off', async () => {
  const hiring = rawPost('30', { name: 'Shop Co', country: 'AE', text: 'We are hiring a full-time paid media specialist for our Dubai team' });
  const pain = rawPost('31', { name: 'Owner Al', country: 'AE', text: 'Our Facebook ads stopped converting this month and CPL doubled. Frustrating.' });
  for (const [over, expect] of [
    [{}, ['keep', 'keep']],
    [{ hiringLeads: false }, ['hiring_off', 'keep']],
    [{ painLeads: false }, ['keep', 'pain_off']],
  ] as const) {
    const store = new PlanStore();
    await discover({ store, spec, cfg: cfg(over), llm: new FakeLlm(), fetchPosts: fetcher([hiring, pain]), now: () => new Date() });
    const t = await store.load();
    const v = (id: string) => t.posts.find((p) => p.post_id === id)!.verdict;
    assert.deepEqual([v('30'), v('31')], expect, JSON.stringify(over));
    assert.deepEqual([t.posts.find((p) => p.post_id === '30')!.signal, t.posts.find((p) => p.post_id === '31')!.signal], ['hiring', 'pain']);
  }
});

test('HIRING_LEADS=secondary: a company hiring in-house is a secondary lead with its own priority; recruiters, on-site and big firms are not', async () => {
  const hiring = rawPost('40', { name: 'Shop Co', country: 'AE', text: 'We are hiring a full-time paid media specialist to run our Meta ads', at: '2026-10-20T10:00:00.000Z' });
  const recruiter = rawPost('41', { name: 'Jobs UAE', country: 'AE', text: 'Hiring a full-time media buyer for a client, apply here', at: '2026-10-20T11:00:00.000Z' });
  const onsite = rawPost('42', { name: 'Cairo Co', country: 'AE', text: 'We are hiring a full-time media buyer based in Cairo', at: '2026-10-20T12:00:00.000Z' });
  const mnc = rawPost('43', { name: 'Dentsu Gulf', country: 'AE', text: 'Dentsu is hiring a full-time paid social manager', at: '2026-10-20T13:00:00.000Z' });
  const store = new PlanStore();
  await discover({ store, spec, cfg: cfg({ hiringLeads: false, hiringSecondary: true }), llm: new FakeLlm(), fetchPosts: fetcher([hiring, recruiter, onsite, mnc]), now: () => new Date() });
  const t = await store.load();
  const v = (id: string) => t.posts.find((p) => p.post_id === id)!.verdict;
  assert.deepEqual([v('40'), v('41'), v('42'), v('43')], ['hiring_lead', 'permanent_job', 'local_only', 'mnc_salaried']);
  assert.equal(t.leads.length, 1);
  const { leadView } = await import('../src/storage/layout.ts');
  const { indexCandidates } = await import('../src/enrichment/engine.ts');
  assert.equal(leadView(t.leads[0], t, indexCandidates(t)).priority, '3 - Hiring');
  const { workbookRows } = await import('../src/sheet/gsheet.ts');
  const w = workbookRows(t, 'x', new Date());
  assert.deepEqual([w.leads.length, w.jobBoard.length, w.hiring.length], [0, 0, 1]);
  const { postLeadRows } = await import('../src/db/leads-db.ts');
  assert.deepEqual(postLeadRows(t, 'x').map((r) => [r.category, r.priority]), [['hiring', 3]]);
  const { DROPPED_BECAUSE } = await import('../src/sheet/gsheet.ts');
  assert.match(DROPPED_BECAUSE.hiring_lead, /HIRING LEAD/);
});

test('HIRING_LEADS=secondary: a buyer\'s own ask is never replaced by the same author\'s later in-house hire', async () => {
  const ask = rawPost('50', { name: 'Shop Co', country: 'AE', text: 'Need a meta ads agency for our store', at: '2026-12-13T08:00:00.000Z' });
  const hire = rawPost('51', { name: 'Shop Co', country: 'AE', text: 'We are hiring a full-time paid media specialist to run our Meta ads', at: '2026-12-13T10:00:00.000Z' });
  const store = new PlanStore();
  await discover({ store, spec, cfg: cfg({ hiringLeads: false, hiringSecondary: true }), llm: new FakeLlm(), fetchPosts: fetcher([ask, hire]), now: () => new Date('2026-12-13T12:00:00Z') });
  const t = await store.load();
  assert.equal(t.leads.length, 1);
  assert.equal(t.leads[0].post_url, t.posts.find((p) => p.post_id === '50')!.post_url);
});

test('query_max_posts: a broad phrase gets its own lower cap; other phrases keep the usual one; a bad value is refused', async () => {
  const asked: [string, number | undefined][] = [];
  const fetchPosts = async (q: string, max?: number) => { asked.push([q, max]); return [] as Post[]; };
  const own = { ...spec, locations: [], queries: ['looking for a freelance', 'freelance meta ads'], query_max_posts: { 'Looking for a  Freelance': 20 } };
  await discover({ store: new PlanStore(), spec: own, cfg: cfg({ globalMaxPostsPerQuery: 50 }), llm: new FakeLlm(), fetchPosts, now: () => new Date() });
  assert.deepEqual(asked.sort(), [['"freelance meta ads"', 50], ['"looking for a freelance"', 20]]);
  const { validateSpec } = await import('../src/storage/workbook.ts');
  assert.throws(() => validateSpec({ ...own, query_max_posts: { 'looking for a freelance': 0 } }), /whole number/);
});

test('Claude unavailable before the search: nothing is bought', async () => {
  const { AiUnavailableError } = await import('../src/discovery/llm.ts');
  const store = new PlanStore();
  store.plan = (await (async () => { const s = new PlanStore(); await discover({ store: s, spec, cfg: cfg(), llm: new FakeLlm(), fetchPosts: fetcher([]), now: () => new Date() }); return s.plan; })())!;
  const llm = Object.assign(new FakeLlm(), { ready: async () => { throw new AiUnavailableError('Claude API has no credits'); } });
  const fetchPosts = fetcher([rawPost('60', { name: 'Shop Co', country: 'AE', text: 'Need a meta ads agency', at: '2026-10-20T10:00:00.000Z' })]);
  await assert.rejects(discover({ store, spec, cfg: cfg(), llm, fetchPosts, now: () => new Date() }), /no credits/);
  assert.equal(fetchPosts.calls, 0, 'no Apify call');
});

test('Claude unavailable mid-run: bought posts wait as needs_ai, the run fails, and the next run judges them without a new search', async () => {
  const { AiUnavailableError } = await import('../src/discovery/llm.ts');
  class DownLlm extends FakeLlm {
    down = true;
    async json<T>(req: any): Promise<{ data: T; usd: number }> {
      if (this.down && !req.system.includes('search phrases')) throw new AiUnavailableError('Claude API has no credits');
      return super.json<T>(req);
    }
  }
  const llm = new DownLlm();
  const posts = [
    rawPost('61', { name: 'Shop Co', country: 'AE', text: 'Need a meta ads agency for our store', at: '2026-10-20T10:00:00.000Z' }),
    rawPost('62', { name: 'Glow Co', country: 'AE', text: 'Recommend a meta ads agency please', at: '2026-10-20T11:00:00.000Z' }),
  ];
  const store = new PlanStore();
  await assert.rejects(discover({ store, spec, cfg: cfg(), llm, fetchPosts: fetcher(posts), now: () => new Date() }), /no credits/);
  let t = await store.load();
  assert.deepEqual(t.posts.map((p) => p.verdict), ['needs_ai', 'needs_ai']);
  assert.equal(t.leads.length, 0);

  llm.down = false;
  const again = fetcher([]);
  await discover({ store, spec, cfg: cfg(), llm, fetchPosts: again, now: () => new Date() });
  t = await store.load();
  assert.deepEqual(t.posts.map((p) => p.verdict).sort(), ['keep', 'keep']);
  assert.equal(t.leads.length, 2);
});

test('NO_JOBS_FROM=IN (with Indian leads wanted): from India only freelance and agency asks are leads; in-house hires elsewhere stay secondary leads', async () => {
  const at = '2026-12-15T10:00:00.000Z';
  const hire = 'We are hiring a full-time paid media specialist to run our Meta ads';
  const posts = [
    rawPost('70', { name: 'Delhi Brand', country: 'IN', text: hire, at }),
    rawPost('71', { name: 'Dubai Brand', country: 'AE', text: hire, at }),
    rawPost('72', { name: 'Pune Owner', country: 'IN', text: 'Need a meta ads agency for our store', at }),
  ];
  for (const [noJobsFrom, india, leads] of [[['IN'], 'no_jobs_country', 2], [[], 'hiring_lead', 3]] as const) {
    const store = new PlanStore();
    store.plan = { queries: ['need a media buyer'], terms: [], negatives: [], roles: [], pains: [], targets: [], made_at: at } as any; // anywhere
    await discover({ store, spec: { ...spec, locations: [] }, cfg: cfg({ hiringLeads: false, hiringSecondary: true, noJobsFrom: [...noJobsFrom], homeMaxShare: 1 }), llm: new FakeLlm(), fetchPosts: fetcher(posts), now: () => new Date(at) });
    const t = await store.load();
    const v = (id: string) => t.posts.find((p) => p.post_id === id)!.verdict;
    assert.equal(v('70'), india);
    assert.equal(v('72'), 'keep', 'an Indian buyer stays a lead');
    assert.equal(v('71'), 'hiring_lead', 'other countries as before');
    assert.equal(t.leads.length, leads);
  }
});

test('NO_JOBS_FROM: who counts as a job, and where it is', async () => {
  const { isJobFrom, queryHistory } = await import('../src/discovery/discover.ts');
  const g = (over = {}) => ({ hire_type: 'employee_permanent', provider_sought: 'employee', fulltime_job: true, author_country: null, post_country: null, required_country: null, ...over }) as any;
  const free = { hire_type: 'freelance_or_project', provider_sought: 'freelancer', fulltime_job: false };
  const is = (kind: string, over: object, text = '', located: string | null = null) => isJobFrom(['IN'], kind, g(over), text, located);
  assert.equal(is('hiring_lead', {}, '', 'IN'), true, 'the author is in India');
  assert.equal(is('hiring_lead', { post_country: 'IN' }, '', 'US'), true, 'a US company, the job is in India');
  assert.equal(is('hiring_lead', {}, 'Salary 4-6 LPA'), true, 'no country stated, Indian pay');
  assert.equal(is('hiring_lead', { post_country: 'GB' }, 'our India office'), false, 'a stated country decides');
  assert.equal(is('hiring_lead', {}, 'Salary 40k USD'), false);
  assert.equal(is('job_board', free, '', 'IN'), false, 'freelance work from a recruiter stays');
  assert.equal(is('keep', free, '₹30,000 a month', 'IN'), false);
  const rec = (verdict: string, country: string) => ({ query: 'q', verdict, country, lead_id: 1, fetched_at: '2026-12-15' }) as any;
  assert.equal(queryHistory([rec('hiring_lead', 'IN'), rec('keep', 'IN'), rec('hiring_lead', 'AE')], ['IN']).get('q')!.leads, 2, 'an Indian job is no credit to its phrase');
});

test('an answer word outside the list does not lose the post', async () => {
  const { GateSchema } = await import('../src/discovery/gate.ts');
  assert.equal(GateSchema.shape.engagement.parse('agency or freelance'), 'unclear');
  assert.equal(GateSchema.shape.engagement.parse('agency'), 'agency');
});

test('the lists of allowed words reach Claude as rules, not only as text', async () => {
  const { strictFormat } = await import('../src/discovery/llm.ts');
  const { GateSchema } = await import('../src/discovery/gate.ts');
  const { JobSchema } = await import('../src/jobs/rules.ts');
  const gate = strictFormat(GateSchema).schema as any, job = strictFormat(JobSchema).schema as any;
  assert.deepEqual(gate.properties.engagement.enum, ['agency', 'freelance', 'fulltime', 'advice', 'unclear']);
  for (const k of ['author_role', 'signal', 'provider_sought', 'post_kind', 'hire_type', 'restricted_business', 'urgency', 'lead_type']) assert.ok(gate.properties[k].enum.length > 2, k);
  for (const k of ['employer_type', 'engagement', 'primary_role', 'hire_type', 'restricted_business', 'paid_ads_share']) assert.ok(job.properties[k].enum.length > 2, k);
  assert.equal(gate.properties.reason.enum, undefined);
});
