// The country mix of a run's leads (src/discovery/mix.ts) and the searches without India words.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadConfig, type Config } from '../src/config.ts';
import type { Post } from '../src/discovery/apify.ts';
import { discover, homeYield, queryHistory, type PlanHolder } from '../src/discovery/discover.ts';
import type { JsonRequest, Llm } from '../src/discovery/llm.ts';
import { abroadQuery, answeredByShorter, emptyMemory, forgetHome, learnAbroad, recordKey, weighHome, type SearchMemory } from '../src/discovery/memory.ts';
import { askKey, isHomeLead, mixLeads } from '../src/discovery/mix.ts';
import type { Plan } from '../src/discovery/planner.ts';
import { MemoryStore, type PostRec } from '../src/storage/store.ts';

const now = new Date('2026-12-16T04:00:00Z');
const rules = { home: 'IN', maxShare: 0.4, minLeads: 11 };
const rec = (i: number, country: string | null, more: Partial<PostRec> = {}) =>
  ({ post_id: `p${i}`, author_url: `https://www.linkedin.com/in/p${i}`, verdict: 'keep', country, text: 'Looking for a media buyer', intent_points: 8, buyer_score: 80, posted_at: now.toISOString(), ...more }) as PostRec;
const many = (n: number, country: string | null, from: number, more = {}) => Array.from({ length: n }, (_, i) => rec(from + i, country, more));

test('India fills 40% at most once there are enough leads from abroad; below 11 leads it fills the run', () => {
  const nums = (recs: PostRec[]) => { const m = mixLeads(recs, rules); return [m.abroad, m.unknown, m.home, m.waiting]; };
  assert.deepEqual(nums([...many(9, 'US', 0), ...many(20, 'IN', 100)]), [9, 0, 6, 14], '6 of 15 = 40%');
  assert.deepEqual(nums([...many(3, 'US', 0), ...many(20, 'IN', 100)]), [3, 0, 8, 12], 'the count comes first: 11 leads');
  assert.deepEqual(nums([...many(1, 'US', 0), rec(50, null), ...many(9, 'IN', 100)]), [1, 1, 9, 0], 'the run of 15 Dec 21:19: nothing is held back');
  assert.deepEqual(nums(many(2, 'IN', 0)), [0, 0, 2, 0]);
  assert.equal(mixLeads(many(30, 'IN', 0), { ...rules, maxShare: 1 }).waiting, 0, 'HOME_MAX_SHARE=1 switches it off');
});

test('the strongest Indian leads stay; two posts of one person are one lead', () => {
  const weak = rec(1, 'IN', { intent_points: 5 }), strong = rec(2, 'IN', { intent_points: 14 }), recruiter = rec(3, 'IN', { verdict: 'job_board', intent_points: 15 });
  const again = rec(4, 'IN', { author_url: strong.author_url, intent_points: 6 });
  const m = mixLeads([weak, strong, recruiter, again], { ...rules, minLeads: 2 });
  assert.deepEqual([...m.hold], [recruiter], "a buyer's own ask goes before a recruiter's post");
  assert.equal(m.home, 2);
});

test('a lead from India is told by the author or by the place in the post', () => {
  assert.ok(isHomeLead('IN', { country: 'CA', text: 'Real Estate Marketing Expert wanted (Noida)' }));
  assert.ok(isHomeLead('IN', { country: null, text: 'an agency in India please' }));
  assert.ok(!isHomeLead('IN', { country: 'US', text: 'We ship to India and the UK' }));
  assert.ok(!isHomeLead('IN', { country: 'US', text: 'Looking for someone who runs Meta ads for HVAC' }));
});

test('a full phrase crowded by India is searched without its words; one phrase tries it first', () => {
  const mem = emptyMemory();
  const q = (p: string) => `"${p}" AND ("ads" OR "marketing")`;
  const crowd = [...Array(5).fill('media buyer in Mumbai'), ...Array(5).fill('media buyer wanted')];
  const news = learnAbroad(mem, [
    { sent: q('one phrase'), full: true, texts: crowd }, { sent: q('two phrase'), full: true, texts: crowd },
    { sent: q('not full'), full: false, texts: crowd }, { sent: q('no india'), full: true, texts: Array(10).fill('media buyer wanted') },
  ], 'IN', now);
  assert.deepEqual(Object.keys(mem.abroad!), ['one phrase', 'two phrase']);
  assert.equal(news.length, 2);
  const sent = abroadQuery(q('one phrase'), mem, 'IN');
  assert.equal(sent, `${q('one phrase')} NOT ("India" OR "Mumbai" OR "Delhi" OR "Noida" OR "Bengaluru")`);
  assert.equal(abroadQuery(q('two phrase'), mem, 'IN'), q('two phrase'), 'not proven on LinkedIn yet');
  learnAbroad(mem, [{ sent, full: true, texts: Array(10).fill('media buyer wanted') }], 'IN', now);
  assert.equal(mem.abroad_works, true);
  assert.match(abroadQuery(q('two phrase'), mem, 'IN'), / NOT \(/);
  learnAbroad(mem, [{ sent, full: true, texts: crowd }], 'IN', now);
  assert.equal(mem.abroad_works, false, 'LinkedIn ignored the words');
  assert.equal(abroadQuery(q('one phrase'), mem, 'IN'), q('one phrase'));
  assert.equal(abroadQuery(q('one phrase'), undefined, 'IN'), q('one phrase'), 'LEARN=off');
});

test('a lead from India counts half for its phrase, also in what was remembered before', () => {
  const posts = [rec(1, 'IN', { query: '"a"', lead_id: 1, fetched_at: now.toISOString() }), rec(2, 'US', { query: '"b"', lead_id: 2, fetched_at: now.toISOString() }), rec(3, 'IN', { query: '"a"', lead_id: 0, verdict: 'over_share', fetched_at: now.toISOString() })];
  const h = queryHistory(posts, [], 'IN');
  assert.deepEqual([h.get('"a"')!.value, h.get('"a"')!.leads, h.get('"b"')!.value], [1, 2, 1]);
  const mem = emptyMemory();
  const l = (value: number) => ({ runs: 1, empty: 0, posts: 5, leads: value, value, full: false, last_at: '' });
  mem.searches = { '"a"': l(2), '"b"': l(1) };
  weighHome(mem, h); weighHome(mem, new Map());
  assert.deepEqual([mem.searches['"a"'].value, mem.searches['"b"'].value], [1, 1]);
});

// ------------------------------------------------------------------ whole runs

class PlanStore extends MemoryStore implements PlanHolder { plan: Plan | null = { queries: [], terms: [], negatives: [], roles: [], pains: [], targets: [] } as unknown as Plan; }
const cfg = (over: Partial<Config['discovery']> = {}): Config => {
  const c = loadConfig();
  return { ...c, discovery: { ...c.discovery, profileFetch: 'with_post', secondOpinion: false, leadMaxAgeDays: 2, lastPostLookup: false, homeMaxShare: 0.4, leadsMinPerRun: 4, learnPerDay: 0, ...over } };
};
const post = (id: number, country: string, query: string, text = 'Need help with our ads'): Post => ({
  id: String(id), url: `https://www.linkedin.com/posts/x-activity-${7000000000000000000n + BigInt(id)}`, postedAt: new Date(now.getTime() - id * 60_000).toISOString(), text, query,
  author: { type: 'profile', name: `Person ${id}`, url: `https://www.linkedin.com/in/p${id}`, headline: null, firstName: null, lastName: null, about: null, website: null, countryCode: country, city: null, locationText: null, companyName: null, offices: [], profiled: true },
});
const llm: Llm = { async json<T>(_: JsonRequest<T>) {
  return { data: {
    is_english: true, relevance_score: 90, author_role: 'buyer', signal: 'ask', provider_sought: 'freelancer', self_promo: false, fulltime_job: false, other_platform_only: false, post_kind: 'request',
    large_company: false, employment_contract: false, local_provider_required: false, required_place: null, required_country: null, languages_required: [], hire_type: 'freelance_or_project', restricted_business: 'none',
    matched_phrase: null, buyer_score: 80, need: 'ads', engagement: 'freelance', urgency: 'medium', company: null, author_country: null, post_country: null, reason: 'r',
    checks: { wants_outside_help: true, decision_maker: true }, lead_type: 'brand_buyer', evidence: '', first_dm: '',
  } as T, usd: 0 };
} };

test('Indian leads over the share wait in the Posts tab and become leads on the next run, unless too old', async () => {
  const store = new PlanStore(), lines: string[] = [];
  const run = (posts: Post[], at: Date) => discover({ store, spec: { service: 'Meta ads', queries: ['a'] }, cfg: cfg(), llm, now: () => at, log: (m) => lines.push(m), fetchPosts: async () => posts });
  const first = await run([post(1, 'US', '"a"'), ...[2, 3, 4, 5, 6].map((i) => post(i, 'IN', '"a"'))], now);
  assert.equal(first.kept, 4, '1 from abroad, 3 from India to reach 4');
  assert.equal(first.verdicts.over_share, 2);
  assert.ok(lines.includes('country mix: 1 abroad, 3 IN, 0 unknown; 2 more from IN wait for the next run'));
  const second = await run([post(7, 'GB', '"a"')], new Date(now.getTime() + 12 * 3_600_000));
  assert.equal(second.kept, 3, 'the two that waited, and the new one');
  assert.equal((await store.load()).posts.filter((p) => p.verdict === 'over_share').length, 0);
  await run([10, 11, 12, 13, 14, 15].map((i) => post(i, 'IN', '"a"')), now);
  const late = await run([], new Date(now.getTime() + 4 * 86_400_000));
  assert.equal(late.kept, 0, 'four days later they are too old');
  assert.equal(late.verdicts.over_share, undefined, 'and are not counted again');
});

test('when LinkedIn refuses NOT, the phrase is searched as before in the same run and the form is dropped', async () => {
  const mem: SearchMemory = { ...emptyMemory(), abroad: { a: { at: '', why: '' } } };
  const go = async (answer: Post[]) => {
    const asked: string[] = [];
    await discover({ store: new PlanStore(), spec: { service: 'x', queries: ['a'] }, cfg: cfg(), llm, now: () => now, memory: { data: mem, save: async () => {} }, fetchPosts: async (q) => { asked.push(q); return q.includes(' NOT ') ? [] : answer; } });
    return asked;
  };
  assert.deepEqual(await go([]), ['"a" NOT ("India" OR "Mumbai" OR "Delhi" OR "Noida" OR "Bengaluru")', '"a"']);
  assert.equal(mem.abroad_works, undefined, 'empty both ways: a quiet hour proves nothing');
  assert.equal((await go([post(1, 'US', '"a"')])).length, 2);
  assert.equal(mem.abroad_works, false);
  assert.deepEqual(await go([]), ['"a"']);
});

test('the same request posted by the person and the company page is one lead; short asks are never merged', async () => {
  const ask = 'We are looking for a marketing agency or a freelancer to run our ads on Meta and Google for our real estate business. Please send case studies and references.';
  assert.equal(askKey('Need help with our ads'), null);
  assert.equal(askKey(ask), askKey(`${ask.toUpperCase()} !!`));
  const store = new PlanStore();
  const go = (posts: Post[]) => discover({ store, spec: { service: 'Meta ads', queries: ['a'] }, cfg: cfg(), llm, now: () => now, fetchPosts: async () => posts });
  const first = await go([post(1, 'US', '"a"', ask), post(2, 'US', '"a"', `🏢 ${ask}`), post(3, 'GB', '"a"'), post(4, 'GB', '"a"')]);
  assert.equal(first.kept, 3);
  assert.equal(first.verdicts.same_ask, 1);
  assert.equal((await go([post(5, 'US', '"a"', ask)])).verdicts.same_ask, 1, 'also when the first one became a lead in an earlier run');
});

// ------------------------------------------------------------------ no leads from India (17 Dec 2026)

const NOT_IN = ' NOT ("India" OR "Mumbai" OR "Delhi" OR "Noida" OR "Bengaluru")';

test('HOME_MAX_SHARE=0: no Indian lead, not even to reach the count; nothing waits for the next run', () => {
  const m = mixLeads([...many(2, 'US', 0), ...many(5, 'IN', 100), rec(50, 'CA', { text: 'Need a media buyer for our Noida office' })], { ...rules, maxShare: 0 });
  assert.deepEqual([m.abroad, m.unknown, m.home, m.waiting, m.hold.size, m.drop.size], [2, 0, 0, 0, 0, 6]);
});

test('HOME_MAX_SHARE=0: every phrase leaves out the India words, one phrase first while LinkedIn is unproven', () => {
  const mem = emptyMemory();
  assert.equal(abroadQuery('"a"', mem, 'IN', true, 'b'), '"a"', 'not the trial phrase');
  assert.equal(abroadQuery('"b"', mem, 'IN', true, 'b'), `"b"${NOT_IN}`);
  assert.equal(abroadQuery('"a"', mem, 'IN', false, 'b'), '"a"', 'with India wanted, only the phrases the memory names');
  mem.abroad_works = true;
  assert.equal(abroadQuery('"a" AND ("ads")', mem, 'IN', true), `"a" AND ("ads")${NOT_IN}`);
  mem.abroad_works = false;
  assert.equal(abroadQuery('"a"', mem, 'IN', true), '"a"', 'LinkedIn ignored them: searched as written');
  assert.equal(abroadQuery('"a"', undefined, 'IN', true), '"a"', 'LEARN=off');
});

test('a search with and without the India words is one record; the Indian leads are taken out of it once', () => {
  assert.equal(recordKey(`"a" AND ("ads")${NOT_IN}`), '"a" AND ("ads")');
  const at = now.toISOString();
  const posts = [
    rec(1, 'IN', { query: '"a"', lead_id: 1, fetched_at: at }), rec(2, 'US', { query: `"a"${NOT_IN}`, lead_id: 2, fetched_at: at }),
    rec(3, 'CA', { query: '"a"', lead_id: 3, fetched_at: at, text: 'Ads for our shop in Pune' }), rec(4, 'US', { query: '"b"', verdict: 'off_topic', fetched_at: at }),
  ];
  const h = queryHistory(posts, [], 'IN', true);
  assert.deepEqual([h.get('"a"')!.posts, h.get('"a"')!.leads, h.get('"a"')!.value], [3, 1, 1], 'only the US lead counts');
  const mem = emptyMemory();
  const l = (posts: number, leads: number, value: number, last_at: string) => ({ runs: 1, empty: 0, posts, leads, value, full: last_at > '2', last_at });
  mem.searches = { '"a"': l(10, 3, 1.5, '1'), [`"a"${NOT_IN}`]: l(4, 1, 1, '3'), '"b"': l(5, 0, 0, '1') };
  forgetHome(mem, homeYield(posts, 'IN'));
  forgetHome(mem, homeYield(posts, 'IN'));
  assert.deepEqual(Object.keys(mem.searches), ['"a"', '"b"']);
  assert.deepEqual([mem.searches['"a"'].runs, mem.searches['"a"'].posts, mem.searches['"a"'].leads, mem.searches['"a"'].value, mem.searches['"a"'].full], [2, 14, 2, 1.5, true], 'the two Indian leads (0.5 each) are out, once');
});

test('a shorter search without the India words answers a longer one only if that one leaves them out too', () => {
  const mem = emptyMemory();
  mem.searches['"need a"'] = { runs: 1, empty: 0, posts: 3, leads: 0, value: 0, full: false, last_at: '' };
  const qs = ['"need a"', '"need a media buyer"'];
  assert.deepEqual([...answeredByShorter(qs, mem, (q) => `${q}${NOT_IN}`, () => undefined)], ['"need a media buyer"']);
  assert.deepEqual([...answeredByShorter(qs, mem, (q) => (q === '"need a"' ? `${q}${NOT_IN}` : q), () => undefined)], []);
});

test('HOME_MAX_SHARE=0, a whole run: Indian authors and Indian businesses are dropped, the rest become leads', async () => {
  const store = new PlanStore(), lines: string[] = [];
  const mem: SearchMemory = { ...emptyMemory(), abroad_works: true };
  const asked: string[] = [];
  const r = await discover({
    store, spec: { service: 'Meta ads', queries: ['a', 'b'] }, cfg: cfg({ homeMaxShare: 0 }), llm, now: () => now, log: (m) => lines.push(m), memory: { data: mem, save: async () => {} },
    fetchPosts: async (q) => { asked.push(q); return q.startsWith('"a"') ? [post(1, 'US', q), post(2, 'IN', q), post(3, 'CA', q, 'Need help with our ads for our Noida store')] : []; },
  });
  assert.deepEqual(asked, [`"a"${NOT_IN}`, `"b"${NOT_IN}`]);
  assert.equal(r.kept, 1);
  const t = await store.load();
  assert.deepEqual(t.posts.map((p) => p.verdict).sort(), ['excluded_location', 'excluded_location', 'keep']);
  assert.match(t.posts.find((p) => p.post_id === '3')!.reason ?? '', /business is in IN: the team finds those leads by hand/);
  assert.ok(lines.some((l) => l.endsWith('1 dropped, their post shows IN')));
  assert.deepEqual(Object.keys(mem.searches).sort(), ['"a"', '"b"'], 'kept under the phrase, without the NOT part');
});
