// The search memory (src/discovery/memory.ts): what a run learns and how the next one uses it.
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { loadConfig, type Config } from '../src/config.ts';
import type { Post } from '../src/discovery/apify.ts';
import { discover, type PlanHolder } from '../src/discovery/discover.ts';
import type { JsonRequest, Llm } from '../src/discovery/llm.ts';
import { answeredByShorter, deeper, emptyMemory, learnNarrowing, nameWords, openMemory, rememberRun, stems, suggestPhrases, vet, within, type SearchMemory } from '../src/discovery/memory.ts';
import type { Plan } from '../src/discovery/planner.ts';
import { MemoryStore, type PostRec } from '../src/storage/store.ts';

const now = new Date('2026-12-16T04:00:00Z');
const rec = (i: number, query: string, verdict: string, text: string, more: Partial<PostRec> = {}) =>
  ({ post_id: `p${i}`, post_url: '', query, verdict, text, author_name: 'Some One', company: null, lead_id: verdict === 'keep' ? i + 1 : 0, fetched_at: `2026-12-${12 + (i % 3)}T10:00:00.000Z`, ...more }) as PostRec;
const log = (over = {}) => ({ runs: 1, empty: 0, posts: 0, leads: 0, value: 0, full: false, last_at: '', ...over });

test('words are compared the way LinkedIn matches them', () => {
  assert.ok(within(stems('hiring a digital marketer'), stems("We're Hiring: Digital Marketing Executive")));
  assert.ok(!within(stems('looking for a media buyer'), stems('looking for someone; a media buyer')));
});

test('a trial phrase is proven by a lead, dropped after 30 posts or 14 runs without one; unread posts do not count', () => {
  const mem = emptyMemory();
  mem.learned = ['good one', 'noisy one', 'silent one', 'unread one'].map((phrase) => ({ phrase, why: '', state: 'trial', added_at: '' }));
  mem.searches['"silent one"'] = log({ runs: 13, empty: 13 });
  const off = (n: number, v = 'off_topic') => Array.from({ length: n }, () => v);
  const news = rememberRun(mem, [
    { sent: '"good one"', returned: 3, full: false, verdicts: ['off_topic', 'keep', 'off_topic'] },
    { sent: '"noisy one"', returned: 30, full: true, verdicts: off(30) },
    { sent: '"silent one"', returned: 0, full: false, verdicts: [] },
    { sent: '"unread one"', returned: 40, full: true, verdicts: off(40, 'needs_ai') },
  ], now);
  assert.deepEqual(mem.learned.map((l) => l.state), ['proven', 'retired', 'retired', 'trial']);
  assert.equal(news.length, 3);
  assert.equal(mem.searches['"unread one"'].posts, 0);
});

test('only a phrase that makes leads and filled its cap goes deeper, up to 100 posts', () => {
  const r = { posts: 40, leads: 3, value: 3 };
  assert.equal(deeper(50, r, log({ full: true })), 100);
  assert.equal(deeper(50, r, log({ full: false })), 50, 'there was nothing more to get');
  assert.equal(deeper(50, { posts: 100, leads: 2, value: 2 }, log({ full: true })), 50, 'too few leads for the posts');
  assert.equal(deeper(80, r, log({ full: true })), 100);
});

test('topic words are learned only after narrowing worked live, and only when no lead would be lost', () => {
  const posts = [
    ...Array.from({ length: 44 }, (_, i) => rec(i, '"freelance helper"', 'off_topic', 'freelance helper for video editing')),
    ...Array.from({ length: 4 }, (_, i) => rec(50 + i, '"freelance helper"', 'keep', 'freelance helper to run our Facebook ads')),
    ...Array.from({ length: 44 }, (_, i) => rec(100 + i, '"own phrase"', 'off_topic', 'own phrase')), rec(199, '"own phrase"', 'keep', 'own phrase ads'),
    ...Array.from({ length: 44 }, (_, i) => rec(200 + i, '"risky phrase"', 'off_topic', 'risky phrase')), rec(299, '"risky phrase"', 'keep', 'risky phrase for our shop'),
  ];
  const mem = emptyMemory();
  const learn = () => learnNarrowing(mem, posts, ['ads', 'paid', 'media'], new Set(['own phrase']), now);
  assert.deepEqual(learn(), [], 'not proven on LinkedIn yet');
  mem.narrowing_works = true;
  assert.equal(learn().length, 1);
  assert.deepEqual(Object.keys(mem.narrowed), ['freelance helper'], "the owner's words win, and a phrase whose lead has no topic word stays as it is");
  assert.deepEqual(mem.narrowed['freelance helper'].words, ['ads', 'paid']);
  assert.deepEqual(learn(), [], 'learned once');
});

test('proposed phrases are checked against the stored posts before any money is spent', async () => {
  const posts = [
    rec(1, '"a"', 'keep', 'We need an ads partner for our shop'), rec(2, '"a"', 'keep', 'Looking for a growth partner, Meta ads'), rec(3, '"a"', 'keep', 'need an ads partner now', { author_name: 'Zubin Quill', company: 'Orvexa' }),
    ...Array.from({ length: 9 }, (_, i) => rec(10 + i, '"a"', 'off_topic', 'need a brand designer today')),
  ];
  const mem = emptyMemory();
  mem.searches['"looking for a media buyer"'] = log({ posts: 5 });
  mem.learned.push({ phrase: 'ads help wanted', why: '', state: 'retired', added_at: '' });
  const answer = ['need an ads partner', 'looking for media buyers', 'looking for a media buyer agency', 'need a brand designer', 'help wanted ads', 'orvexa ads agency', 'ads help wanted', 'need a growth partner', 'recommend an ads partner'];
  let asked = '';
  const llm: Llm = { async json<T>(r: JsonRequest<T>) { asked = r.user; return { data: { phrases: answer.map((phrase) => ({ phrase, why: 'w' })) } as T, usd: 0.02 }; } };
  const r = await suggestPhrases(llm, 'm', mem, { service: 'Meta ads', phrases: ['looking for a media buyer'], posts, history: new Map(), max: 3 }, now);
  assert.deepEqual(mem.learned.filter((l) => l.state === 'trial').map((l) => l.phrase), ['need an ads partner', 'help wanted ads', 'need a growth partner'], 'at most 3');
  assert.deepEqual(r.refused.map((x) => x.split('": ')[1]), ['same search as "looking for a media buyer"', 'already covered by "looking for a media buyer"', '9 stored posts have it, none a lead', 'holds a word seen only in names', 'same search as "ads help wanted"']);
  assert.match(asked, /looking for a media buyer \| 5 posts \| 0 leads/);
  assert.equal(mem.suggested_at, now.toISOString());
  assert.ok(nameWords(posts).has('zubin') && !nameWords(Array.from({ length: 10 }, (_, i) => rec(i, 'q', 'keep', 'our media team', { company: 'Media House' }))).has('media'));
  mem.searches['"looking for a media buyer"'].full = true;
  assert.equal(vet('looking for a media buyer agency', ['looking for a media buyer'], mem, [], new Set()), null, 'the short phrase is cut off, so the longer one can find more');
});

test('the memory file: kept between runs, and a damaged one is set aside', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'memory-'));
  const path = join(dir, 'x.memory.json');
  const m = await openMemory(path);
  m.data.runs = 4;
  await m.save();
  assert.equal((await openMemory(path)).data.runs, 4);
  await writeFile(path, '{broken');
  assert.equal((await openMemory(path)).data.runs, 0);
  assert.deepEqual(await readdir(dir), ['x.memory.json.bad']);
  assert.equal(await readFile(`${path}.bad`, 'utf8'), '{broken');
});

// ------------------------------------------------------------------ whole runs

class PlanStore extends MemoryStore implements PlanHolder { plan: Plan | null = { queries: [], terms: [], negatives: [], roles: [], pains: [], targets: [] } as unknown as Plan; }
const cfg = (over: Partial<Config['discovery']> = {}): Config => {
  const c = loadConfig();
  // Leads from India wanted (HOME_MAX_SHARE above 0): phrases go out as written unless said otherwise.
  return { ...c, discovery: { ...c.discovery, profileFetch: 'with_post', secondOpinion: false, leadMaxAgeDays: 0, lastPostLookup: false, globalMaxPostsPerQuery: 50, fetchConcurrency: 1, homeMaxShare: 1, ...over } };
};
const post = (id: number, query: string, text: string): Post => ({
  id: String(id), url: `https://www.linkedin.com/posts/x-activity-${7000000000000000000n + BigInt(id)}`, postedAt: now.toISOString(), text, query,
  author: { type: 'profile', name: `Person ${id}`, url: `https://www.linkedin.com/in/p${id}`, headline: null, firstName: null, lastName: null, about: null, website: null, countryCode: 'AE', city: null, locationText: null, companyName: null, offices: [], profiled: true },
});
/** Buyer when the post says "our ads"; proposes one phrase when asked to. */
class FakeLlm implements Llm {
  suggested = 0; broken = false;
  async json<T>(req: JsonRequest<T>): Promise<{ data: T; usd: number }> {
    if (req.system.includes('You improve the LinkedIn post searches')) {
      this.suggested++;
      if (this.broken) throw new Error('overloaded');
      return { data: { phrases: [{ phrase: 'someone to run our ads', why: 'buyers say it' }] } as T, usd: 0.02 };
    }
    const buyer = /our ads/.test(req.user);
    return { data: {
      is_english: true, relevance_score: buyer ? 90 : 10, author_role: 'buyer', signal: 'ask', provider_sought: 'freelancer', self_promo: false, fulltime_job: false, other_platform_only: false, post_kind: 'request',
      large_company: false, employment_contract: false, local_provider_required: false, required_place: null, required_country: null, languages_required: [], hire_type: 'freelance_or_project', restricted_business: 'none',
      matched_phrase: null, buyer_score: 80, need: 'ads', engagement: 'freelance', urgency: 'medium', company: null, author_country: null, post_country: null, reason: 'r',
      checks: { wants_outside_help: buyer, decision_maker: buyer }, lead_type: 'brand_buyer', evidence: '', first_dm: '',
    } as T, usd: 0 };
  }
}

test('runs build on each other: best phrase first, the new phrase on a small trial, then promoted; leads count for every phrase that found them', async () => {
  const store = new PlanStore(), llm = new FakeLlm(), mem: SearchMemory = emptyMemory();
  let saves = 0, day = 0, id = 0;
  const run = async (answers: Record<string, string[]>) => {
    const asked: [string, number][] = [], lines: string[] = [];
    const at = new Date(now.getTime() + day++ * 86_400_000);
    const shared = new Map<string, Post>();
    const r = await discover({
      store, spec: { service: 'Meta ads', queries: ['dull phrase', 'rich phrase', 'twin phrase'] }, cfg: cfg(), llm, now: () => at, memory: { data: mem, save: async () => { saves++; } }, log: (m) => lines.push(m),
      fetchPosts: async (q, max) => { asked.push([q, max!]); return (answers[q] ?? []).map((text) => { const p = shared.get(text) ?? post(++id, q, text); shared.set(text, p); return p; }); },
    });
    return { asked, lines, r };
  };
  const first = await run({ '"dull phrase"': ['a logo please', 'a website please'], '"rich phrase"': ['help with our ads 1', 'help with our ads 2', 'help with our ads 3'], '"twin phrase"': ['help with our ads 1'] });
  assert.deepEqual(first.asked.map(([q]) => q), ['"dull phrase"', '"rich phrase"', '"twin phrase"'], 'nothing known yet: the order of the input');
  assert.deepEqual([mem.searches['"rich phrase"'].value, mem.searches['"twin phrase"'].value, mem.searches['"dull phrase"'].value], [3, 1, 0], 'the twin found the same lead');
  assert.deepEqual(first.r.learned, ['new phrase on trial: "someone to run our ads"']);

  const second = await run({ '"someone to run our ads"': ['need someone to run our ads'] });
  assert.deepEqual(second.asked, [['"rich phrase"', 50], ['"twin phrase"', 50], ['"someone to run our ads"', 10], ['"dull phrase"', 50]]);
  assert.match(second.r.learned[0], /"someone to run our ads" proved itself/);
  const third = await run({});
  assert.equal(third.asked.find(([q]) => q === '"someone to run our ads"')![1], 50, 'proven: searched in full');
  assert.equal(mem.runs, 3);
  assert.ok(saves >= 3);
  const usd = (await store.load()).spend.filter((s) => s.source === 'claude-learn').length;
  assert.equal(usd, 3, 'the money shows in the Spend tab');

  llm.broken = true;
  const fourth = await run({ '"rich phrase"': ['help with our ads 9'] });
  assert.equal(fourth.r.kept, 1, 'a failed lesson never costs the run its leads');
  assert.ok(fourth.lines.some((l) => l.startsWith('learning skipped this run: overloaded')));
});

test('LEARN=off and runs without a memory search every phrase alike', async () => {
  const mem = emptyMemory();
  mem.learned.push({ phrase: 'learned phrase', why: '', state: 'proven', added_at: '' });
  const asked: string[] = [];
  await discover({ store: new PlanStore(), spec: { service: 'x', queries: ['b', 'a'] }, cfg: cfg({ learn: false }), llm: new FakeLlm(), now: () => now, memory: { data: mem, save: async () => {} }, fetchPosts: async (q) => { asked.push(q); return []; } });
  assert.deepEqual(asked, ['"b"', '"a"']);
  assert.equal(mem.runs, 0);
});

test('a longer phrase is not bought again while the shorter one returns everything', () => {
  const mem = emptyMemory();
  const qs = ['"looking for a meta ads"', '"looking for a meta ads specialist"', '"freelance marketer"', '"freelance marketer needed"', '"freelance marketer ads"', '"looking for a freelance"', '"looking for a freelancer"', '"never searched"', '"never searched before"', '"need a digital marketer"', '"need a digital marketing agency"', '"we are looking for a performance"', '"looking for a performance marketer"'];
  const words = (q: string) => (q === '"freelance marketer"' ? ['ads', 'media'] : undefined);
  mem.searches['"looking for a meta ads"'] = log();
  mem.searches['"freelance marketer"'] = log();
  mem.searches['"looking for a freelance"'] = log();
  mem.searches['"need a digital marketer"'] = log();
  mem.searches['"we are looking for a performance"'] = log();
  const skip = () => [...answeredByShorter(qs, mem, (q) => q, words)];
  assert.deepEqual(skip(), ['"looking for a meta ads specialist"', '"freelance marketer ads"'], 'a narrowed phrase answers only phrases that carry its topic word');
  mem.searches['"looking for a meta ads"'].full = true;
  assert.deepEqual(skip(), ['"freelance marketer ads"'], 'the short one is cut off: the longer one finds more');
});
