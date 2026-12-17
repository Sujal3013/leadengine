import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadConfig } from '../src/config.ts';
import { extractEmails, extractPhones } from '../src/shared/extract.ts';
import { normalizePhone } from '../src/shared/phone.ts';
import { SourceError, decide, http } from '../src/shared/retry.ts';
import { emailOwner } from '../src/enrichment/score.ts';
import type { Lead } from '../src/shared/types.ts';

const cfg = loadConfig();

test('decide: retryable kinds back off, and stop at maxTries', () => {
  assert.deepEqual(decide(new SourceError('timeout', ''), 1, cfg), { retry: true, delayMs: 60_000 });
  assert.deepEqual(decide(new SourceError('timeout', ''), 2, cfg), { retry: true, delayMs: 600_000 });
  assert.equal(decide(new SourceError('timeout', ''), 3, cfg).retry, false);
  assert.equal(decide(new SourceError('rate_limit', '', 7_000), 1, cfg).delayMs, 7_000, 'Retry-After wins');
  for (const k of ['client', 'auth', 'uncertain'] as const) assert.equal(decide(new SourceError(k, ''), 1, cfg).retry, false, k);
  assert.equal(decide(new Error('plain bug'), 1, cfg).retry, false);
});

test('http: a timed-out money-spending request is "uncertain", a refused connection is safe to retry', async () => {
  const timeout = (async () => { const e = new Error('t'); e.name = 'TimeoutError'; throw e; }) as unknown as typeof fetch;
  await assert.rejects(http('https://x', { idempotent: false }, timeout), (e: any) => e.kind === 'uncertain');
  await assert.rejects(http('https://x', { idempotent: true }, timeout), (e: any) => e.kind === 'timeout');
  const refused = (async () => { throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } }); }) as unknown as typeof fetch;
  await assert.rejects(http('https://x', { idempotent: false }, refused), (e: any) => e.kind === 'network');
  const limited = (async () => new Response('{}', { status: 429, headers: { 'retry-after': '12' } })) as typeof fetch;
  await assert.rejects(http('https://x', {}, limited), (e: any) => e.kind === 'rate_limit' && e.retryAfterMs === 12_000);
});

test('normalizePhone: bare numbers need a country; mobile vs landline', () => {
  assert.equal(normalizePhone('8005551234'), null, 'ambiguous without country');
  assert.equal(normalizePhone('+971 50 123 4567')?.libType, 'mobile');
  assert.equal(normalizePhone('+971 4 333 4444')?.libType, 'landline');
  assert.equal(normalizePhone('050 123 4567', 'AE')?.e164, '+971501234567');
  assert.equal(normalizePhone('+1 415 555 0101')?.libType, 'unknown', 'US cannot be told offline');
});

test('extract: strict about what counts', () => {
  assert.deepEqual(extractEmails('mail sara@glowlab.ae or logo@2x.png, test@example.com'), ['sara@glowlab.ae']);
  const phones = extractPhones('<a href="tel:043334444">x</a> https://wa.me/971501234567 call +44 20 7946 0958. Order 123456789');
  assert.deepEqual(phones.map((p) => p.via), ['tel', 'whatsapp', 'text']);
});

test('emailOwner: generic inbox is company, name match is self', () => {
  const lead = { first_name: 'Sara', last_name: 'Khan' } as Lead;
  assert.equal(emailOwner('info@glowlab.ae', lead, 'self'), 'company');
  assert.equal(emailOwner('s.khan@glowlab.ae', lead, 'unknown'), 'self');
  assert.equal(emailOwner('ops@glowlab.ae', lead, 'unknown'), 'unknown');
});

test('placeholder emails are never contacts', async () => {
  const { isJunkEmail } = await import('../src/shared/extract.ts');
  for (const e of ['you@company.com', 'name@yourcompany.com', 'info@example.com', 'john.doe@acme.ae']) assert.equal(isJunkEmail(e), true, e);
  for (const e of ['sara@glowlab.ae', 'info@braxtone.com']) assert.equal(isJunkEmail(e), false, e);
  assert.deepEqual(extractEmails('write to you@company.com or sara@glowlab.ae'), ['sara@glowlab.ae']);
});

test('the Leads view shows at most three values, best first', async () => {
  const { valueList } = await import('../src/enrichment/report.ts');
  const t: any = { leads: [], fields: [], attempts: [], spend: [], posts: [], candidates: [] };
  const lead: any = { id: 1, first_name: 'Sara', last_name: 'Khan', country: 'AE' };
  ['+97142380156', '+97316676000', '+96824003636', '+96824003606'].forEach((n, i) => t.candidates.push({ id: i + 1, lead_id: 1, field: 'phone', value: n, norm: n, source: 'website', owner: 'company', verified: false, line_type: 'landline', country: null }));
  t.candidates.push({ id: 9, lead_id: 1, field: 'phone', value: '+97337369266', norm: '+97337369266', source: 'bettercontact', owner: 'self', verified: true, line_type: 'mobile', country: 'BH' });
  const list = valueList(t, lead, 'phone', undefined, 3).split(/, (?=\+)/);
  assert.equal(list.length, 3);
  assert.equal(list[0], '+97337369266 (mobile, verified)');
});

test('website emails: only the site\'s own domain (or a free mailbox) counts', async () => {
  const { ownSiteEmail } = await import('../src/enrichment/sources/website.ts');
  assert.equal(ownSiteEmail('info@veravista.ae', 'https://veravista.ae'), true);
  assert.equal(ownSiteEmail('sales@mail.veravista.ae', 'https://www.veravista.ae'), true);
  assert.equal(ownSiteEmail('owner@gmail.com', 'https://veravista.ae'), true);
  assert.equal(ownSiteEmail('info@weblegrafik.com', 'https://veravista.ae'), false, 'web designer credit in the footer');
});

test('scheduled runs: the hourly start runs only for a slot that has no run yet', async () => {
  const { isDue, lastSlot } = await import('../scripts/ops/due.ts');
  const ist = (s: string) => Date.parse(`${s}:00+05:30`) / 1000;
  assert.equal(lastSlot(ist('2026-12-17T10:17'), '09:30,21:30'), ist('2026-12-17T09:30'));
  assert.equal(lastSlot(ist('2026-12-17T03:17'), '09:30,21:30'), ist('2026-12-16T21:30'), 'after midnight: last night');
  assert.equal(isDue(ist('2026-12-17T09:47'), ist('2026-12-16T21:52'), '09:30,21:30').due, true, 'first start after the slot');
  assert.equal(isDue(ist('2026-12-17T10:47'), ist('2026-12-17T09:47'), '09:30,21:30').due, false, 'the next hour stops');
  assert.equal(isDue(ist('2026-12-17T09:47'), ist('2026-12-17T09:29'), '09:30,21:30').due, false, 'a run by hand just before counts');
  assert.equal(isDue(ist('2026-12-17T14:17'), ist('2026-12-16T21:52'), '09:30,21:30').due, true, 'GitHub dropped the morning starts: caught up');
  assert.equal(isDue(ist('2026-12-17T09:47'), null, '09:30,21:30').due, true, 'no run ever');
  assert.throws(() => lastSlot(0, 'morning'), /RUN_SLOTS/);
});
