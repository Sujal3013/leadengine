import assert from 'node:assert/strict';
import { test } from 'node:test';
import { triedSummary } from '../src/enrichment/engine.ts';
import { SourceError } from '../src/shared/retry.ts';
import { textSource } from '../src/enrichment/sources/text.ts';
import { websiteSource } from '../src/enrichment/sources/website.ts';
import { attempt, candidates, drain, engine, fakeValidator, fieldState, freeSource, paidSource } from './helpers.ts';

const founder = {
  linkedin_url: 'https://www.linkedin.com/in/sara-khan',
  first_name: 'Sara', last_name: 'Khan', company: 'GlowLab', company_domain: 'glowlab.ae',
  country: 'AE', score: 85,
};

const verifiedEmail = { found: [{ field: 'email' as const, value: 'sara@glowlab.ae', owner: 'self' as const, verified: true, status: 'deliverable' }], costUsd: 0.049 };

test('one source failing does not stop the record: the others still deliver', async () => {
  const broken = freeSource('profile', ['email', 'phone'], () => { throw new SourceError('timeout', 'profile scrape timed out'); });
  const site = freeSource('website', ['email', 'phone'], () => [{ field: 'email', value: 'info@glowlab.ae', owner: 'company' }]);
  const bc = paidSource('bettercontact', { answer: () => verifiedEmail });
  const e = engine({ free: [broken, site], paid: [bc], cfg: { phonePolicy: 'high_score' } });
  const id = await e.add(founder);

  await drain(e);

  const email = await fieldState(e, id, 'email');
  assert.equal(email.state, 'found_verified');
  assert.equal(email.value, 'sara@glowlab.ae');
  assert.match(triedSummary(await e.tables(), id, 'email'), /bettercontact\(ok\)/);
});

test('a company inbox is kept as a candidate but does not stop the hunt', async () => {
  const site = freeSource('website', ['email'], () => [{ field: 'email', value: 'info@glowlab.ae', owner: 'company' }]);
  const bc = paidSource('bettercontact', { answer: () => verifiedEmail });
  const e = engine({ free: [site], paid: [bc] });
  const id = await e.add(founder);

  await drain(e);

  assert.equal(bc.submits.length, 1, 'paid source must still be asked');
  assert.deepEqual(await candidates(e, id, 'email'), ['info@glowlab.ae', 'sara@glowlab.ae']);
  assert.equal((await fieldState(e, id, 'email')).value, 'sara@glowlab.ae');
});

test('retries are bounded: 3 attempts, then the source is given up and the record closes', async () => {
  const broken = freeSource('website', ['email', 'phone'], () => { throw new SourceError('timeout', 'down'); });
  const e = engine({ free: [broken] });
  const id = await e.add({ ...founder, score: 10 });

  await drain(e, 15 * 60_000);

  assert.equal(broken.calls, 3, 'one call + two retries, never more');
  assert.equal((await attempt(e, id, 'email', 'website')).status, 'failed');
  const f = await fieldState(e, id, 'email');
  assert.equal(f.state, 'exhausted');
  assert.equal(f.closed_reason, 'all_sources_tried');
});

test('a non-retryable error is not retried at all', async () => {
  const bad = freeSource('website', ['email'], () => { throw new SourceError('auth', '401 bad key'); });
  const e = engine({ free: [bad] });
  const id = await e.add(founder);
  await drain(e);
  assert.equal(bad.calls, 1);
  assert.equal((await attempt(e, id, 'email', 'website')).status, 'failed');
});

test('an uncertain paid submit is never resent (no double charge); the next provider takes the lead', async () => {
  const bc = paidSource('bettercontact', { submitError: () => new SourceError('uncertain', 'socket closed after send') });
  const fe = paidSource('fullenrich', { answer: () => verifiedEmail });
  const e = engine({ paid: [bc, fe], cfg: { phonePolicy: 'high_score', highScore: 99 } });
  const id = await e.add(founder);

  await drain(e);

  assert.equal(bc.submits.length, 1, 'BetterContact must be called exactly once');
  assert.equal((await attempt(e, id, 'email', 'bettercontact')).status, 'failed');
  assert.equal((await fieldState(e, id, 'email')).source, 'fullenrich');
});

test('poll timeout is bounded, then the next provider gets the lead', async () => {
  const slow = paidSource('bettercontact', { readyAfterPolls: 99 });
  const fe = paidSource('fullenrich', { answer: () => verifiedEmail });
  const e = engine({ paid: [slow, fe], cfg: { phonePolicy: 'high_score', highScore: 99 } });
  const id = await e.add(founder);

  await drain(e, 30 * 60_000);

  assert.equal(slow.polls, 3);
  assert.equal((await attempt(e, id, 'email', 'bettercontact')).last_error, 'poll_timeout');
  assert.equal((await fieldState(e, id, 'email')).source, 'fullenrich');
});

test('Plan B: a low-score lead gets no paid phone lookup; Plan A asks for it', async () => {
  for (const [policy, expectPhone] of [['high_score', false], ['all', true]] as const) {
    const bc = paidSource('bettercontact', { answer: () => verifiedEmail });
    const e = engine({ paid: [bc], cfg: { phonePolicy: policy, highScore: 70 } });
    const id = await e.add({ ...founder, score: 40 });
    await drain(e);
    const askedPhone = bc.submits.some((b) => b.some((it) => it.fields.includes('phone')));
    assert.equal(askedPhone, expectPhone, `policy ${policy}`);
    if (!expectPhone) assert.equal((await attempt(e, id, 'phone', 'bettercontact')).last_error, 'phone_policy');
  }
});

test('a verified personal mobile from a free source means no paid phone lookup', async () => {
  const v = fakeValidator({ '+971501234567': 'mobile' });
  const bc = paidSource('bettercontact', { answer: () => verifiedEmail });
  const e = engine({ free: [textSource], paid: [bc], validator: v, cfg: { phonePolicy: 'all' } });
  const id = await e.add({ ...founder, about: 'Founder of GlowLab. WhatsApp me on +971 50 123 4567' });

  await drain(e);

  const phone = await fieldState(e, id, 'phone');
  assert.equal(phone.state, 'found_verified');
  assert.equal(phone.source, 'text');
  assert.equal(bc.submits.flat().some((it) => it.fields.includes('phone')), false);
  assert.equal(v.calls, 1);
});

test('a domain learned from a paid provider unlocks the website crawl', async () => {
  const pages: string[] = [];
  const fakeFetch = (async (url: string) => {
    pages.push(url);
    return new Response(url.endsWith('/contact') ? '<a href="tel:+97143334444">Call</a>' : '<html></html>', { status: 200 });
  }) as typeof fetch;
  const bc = paidSource('bettercontact', {
    answer: () => ({ found: [{ field: 'email', value: 'sara@glowlab.ae', owner: 'self', verified: false, status: 'catch_all' }], costUsd: 0, updates: { company_domain: 'glowlab.ae' } }),
  });
  const e = engine({ free: [websiteSource(fakeFetch)], paid: [bc], cfg: { phonePolicy: 'high_score', highScore: 99 } });
  const id = await e.add({ ...founder, company_domain: null });

  await drain(e);

  assert.ok(pages.includes('https://glowlab.ae/contact'), 'website crawled once the domain arrived');
  assert.deepEqual(await candidates(e, id, 'phone'), ['+97143334444']);
});

test('the lead spend cap stops paid calls for an expensive lead', async () => {
  const bc = paidSource('bettercontact', { answer: () => verifiedEmail });
  const e = engine({ paid: [bc], cfg: { phonePolicy: 'all', leadSpendCapUsd: 0.1 } });
  const id = await e.add(founder);
  await drain(e);
  assert.equal(bc.submits.length, 0);
  assert.equal((await attempt(e, id, 'email', 'bettercontact')).last_error, 'lead_spend_cap');
});

test('leads pasted straight into the sheet (no Lead ID) are picked up; a duplicate URL is flagged', async () => {
  const e = engine({ free: [textSource] });
  const t = await e.tables();
  const pasted = { linkedin_url: 'https://www.linkedin.com/in/pasted/', first_name: 'Ana', about: 'ana@pasted.io', score: 0 } as any;
  t.leads.push({ ...pasted, id: 0 }, { ...pasted, id: 0 });
  await e.store.save(t);

  await drain(e);

  const after = await e.tables();
  assert.deepEqual(after.leads.map((l) => l.id), [1, 2]);
  assert.equal(after.leads[0].linkedin_url, 'https://www.linkedin.com/in/pasted');
  assert.equal((await fieldState(e, 1, 'email')).value, 'ana@pasted.io');
  assert.equal((await fieldState(e, 2, 'email')).state, 'duplicate');
});

test('a lead made before post links were kept gets its link from the Posts tab', async () => {
  const e = engine({ free: [textSource] });
  const id = await e.add({ linkedin_url: 'https://www.linkedin.com/in/old', about: 'old@lead.io' });
  const t = await e.tables();
  t.posts.push({ post_id: 'p1', post_url: 'https://www.linkedin.com/posts/old_1', posted_at: '2026-10-23T00:00:00Z', text: 'Need an agency', lead_id: id } as any);
  await e.store.save(t);
  await drain(e);
  const lead = (await e.tables()).leads[0];
  assert.equal(lead.post_url, 'https://www.linkedin.com/posts/old_1');
  assert.equal(lead.last_post_url, 'https://www.linkedin.com/posts/old_1');
});
