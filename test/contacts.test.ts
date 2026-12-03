// Finding contacts for free (27 Nov 2026): no link-in-bio pages as company sites, a company
// website found from the company name, paid lookups only for Hot/Strong leads, ENRICH_PAID=off,
// and emails written in job posts.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { leadFromPost } from '../src/discovery/discover.ts';
import type { Post } from '../src/discovery/apify.ts';
import { buildEngine } from '../src/enrichment/build.ts';
import { domainGuesses, findCompanySite, siteBase, websiteSource } from '../src/enrichment/sources/website.ts';
import { jobContactEmails } from '../src/jobs/rules.ts';
import { isLinkService } from '../src/shared/extract.ts';
import { MemoryStore, type PostRec } from '../src/storage/store.ts';
import type { Lead } from '../src/shared/types.ts';
import { attempt, candidates, drain, engine, paidSource } from './helpers.ts';

const lead = (o: Partial<Lead>): Lead => ({
  id: 1, linkedin_url: 'https://www.linkedin.com/in/x', full_name: null, first_name: 'Sara', last_name: 'Khan', company: null,
  company_domain: null, website: null, country: null, score: 80, about: null, post_text: null, post_url: null, posted_at: null, last_post_url: null, ...o,
});
const noSuchDomain = () => Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } });

test('booking, link-in-bio and social links are not a company website', () => {
  for (const h of ['calendly.com', 'www.linktr.ee', 'lnkd.in', 'wa.me', 'instagram.com']) assert.ok(isLinkService(h), h);
  assert.equal(isLinkService('glowlab.ae'), false);
  assert.equal(siteBase(lead({ website: 'https://calendly.com/sara/30min' })), null);
  assert.equal(siteBase(lead({ website: 'https://calendly.com/sara', company_domain: 'glowlab.ae' })), 'https://glowlab.ae', 'falls back to the company domain');
  const post = { id: '1', url: '', postedAt: '', text: '', query: '', author: { type: 'company', name: 'GlowLab', url: 'https://www.linkedin.com/company/glowlab', website: 'https://linktr.ee/glowlab', headline: null, firstName: null, lastName: null, about: null, countryCode: null, city: null, locationText: null, companyName: null, offices: [] } } as Post;
  assert.equal(leadFromPost(post, { country: null, buyer_score: 0 } as PostRec).company_domain, null);
});

test('domains are guessed from the company name, country domain first', () => {
  assert.deepEqual(domainGuesses('Natura Labs LLC', 'AE'), ['naturalabs.ae', 'natura-labs.ae', 'naturalabs.com', 'natura-labs.com']);
  assert.deepEqual(domainGuesses('Acme L.L.C.', 'US'), ['acme.com']);
  assert.deepEqual(domainGuesses('Brightside & Co', 'GB'), ['brightside.co.uk', 'brightside.com']);
  for (const none of ['Self-employed', 'Freelance', 'ABC', '', null]) assert.deepEqual(domainGuesses(none, 'US'), [], String(none));
});

test('a guessed domain counts only when its homepage shows the company name', async () => {
  const pages: Record<string, string> = {
    'https://natura-labs.ae/': '<title>This domain is for sale</title> Natura Labs',
    'https://naturalabs.com/': '<title>Someone else entirely</title>',
    'https://natura-labs.com/': '<title>Natura Labs | Skincare</title>',
  };
  const fetchImpl = (async (url: string) => {
    if (!(url in pages)) throw noSuchDomain();
    return new Response(pages[url], { status: 200 });
  }) as typeof fetch;
  assert.equal(await findCompanySite('Natura Labs LLC', 'AE', fetchImpl), 'https://natura-labs.com');
  assert.equal(await findCompanySite('Nowhere Brands', 'AE', (async () => { throw noSuchDomain(); }) as typeof fetch), null);
  await assert.rejects(findCompanySite('Nowhere Brands', 'AE', (async () => { throw new TypeError('fetch failed'); }) as typeof fetch), /reachable/, 'our network down: retry later');
});

test('the website crawl finds the site from the company name, saves the domain and reads its contact page', async () => {
  const fetchImpl = (async (url: string) => {
    if (url === 'https://glowlab.ae/') return new Response('<title>GlowLab Skincare Dubai</title>', { status: 200 });
    if (url === 'https://glowlab.ae/contact') return new Response('Write to <a href="mailto:hello@glowlab.ae">us</a> or call <a href="tel:+97143334444">', { status: 200 });
    if (url.startsWith('https://glowlab.ae/')) return new Response('', { status: 404 });
    throw noSuchDomain();
  }) as typeof fetch;
  const e = engine({ free: [websiteSource(fetchImpl)] });
  const id = await e.add({ linkedin_url: 'https://www.linkedin.com/in/sara-khan', first_name: 'Sara', last_name: 'Khan', company: 'GlowLab', country: 'AE', score: 80 });
  await drain(e);
  assert.deepEqual(await candidates(e, id, 'email'), ['hello@glowlab.ae']);
  assert.deepEqual(await candidates(e, id, 'phone'), ['+97143334444']);
  assert.equal((await e.tables()).leads[0].company_domain, 'glowlab.ae');
});

test('paid lookups only for Hot and Strong leads; a review lead keeps its free results', async () => {
  for (const [tier, paid] of [['review', false], ['strong', true], ['hot', true]] as const) {
    const bc = paidSource('bettercontact', { answer: () => ({ found: [], costUsd: 0.049 }) });
    const store = new MemoryStore();
    const e = engine({ store, paid: [bc], cfg: { phonePolicy: 'high_score', highScore: 99 } });
    const id = await e.add({ linkedin_url: `https://www.linkedin.com/in/${tier}`, first_name: 'A', last_name: 'B', company: 'C', score: 80 });
    const t = await store.load();
    t.posts.push({ post_id: tier, lead_id: id, tier, verdict: 'keep', posted_at: '', post_url: '' } as PostRec);
    await store.save(t);
    await drain(e);
    assert.equal(bc.submits.length > 0, paid, tier);
    if (!paid) assert.equal((await attempt(e, id, 'email', 'bettercontact')).last_error, 'tier');
  }
});

test('ENRICH_PAID=off leaves out every paid part, whatever keys are set', () => {
  const env = { BETTERCONTACT_API_KEY: 'k', FULLENRICH_API_KEY: 'k', TWILIO_ACCOUNT_SID: 's', TWILIO_AUTH_TOKEN: 't' };
  const before = process.env.ENRICH_PAID;
  try {
    process.env.ENRICH_PAID = 'off';
    const off = buildEngine(new MemoryStore(), env);
    assert.equal(off.paid.length, 0);
    assert.equal(off.validator, undefined);
    assert.deepEqual(off.free.map((s) => s.name), ['text', 'website']);
    process.env.ENRICH_PAID = 'on';
    assert.equal(buildEngine(new MemoryStore(), env).paid.length, 2);
  } finally {
    if (before === undefined) delete process.env.ENRICH_PAID; else process.env.ENRICH_PAID = before;
  }
});

test('emails written in a job post are picked up', () => {
  assert.deepEqual(jobContactEmails('Send your portfolio to Marketing@NaturaLabs.com. Book: calendly.com/x or hi@calendly.com'), ['marketing@naturalabs.com']);
  assert.deepEqual(jobContactEmails(null), []);
});
