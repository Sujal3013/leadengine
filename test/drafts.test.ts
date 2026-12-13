// First-contact drafts (src/outreach/drafts.ts): built from the lead's own words; the LinkedIn note fits.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { JsonRequest, Llm } from '../src/discovery/llm.ts';
import { fitNote, writeDrafts } from '../src/outreach/drafts.ts';

test('the connection note is cut to fit LinkedIn, at a sentence end when it can be', () => {
  assert.equal(fitNote('Short note.'), 'Short note.');
  const long = 'Hi Joe, saw that 1st Call Solar wants a social media and digital marketing agency for the UK. ' + 'We run Meta ads for home-services brands and would like to connect. '.repeat(4);
  const n = fitNote(long);
  assert.ok(n.length <= 280, String(n.length));
  assert.match(n, /\.$/);
});

test('drafts are asked with the lead context and the note is fitted', async () => {
  let seen: JsonRequest<any> | null = null;
  const llm: Llm = { async json<T>(req: JsonRequest<T>) { seen = req; return { data: { email_subject: 's', email_body: 'b', linkedin_note: 'x'.repeat(400), linkedin_dm: 'd' } as T, usd: 0.001 }; } };
  const r = await writeDrafts(llm, 'claude-sonnet-5-5', { source: 'post', name: 'Joe Mclellan', company: '1st Call Solar', country: 'GB', leadType: 'brand_buyer', lookingFor: 'Agency', need: 'social media agency', text: 'We are looking for an agency' });
  assert.ok(r.data.linkedin_note.length <= 280);
  assert.match(seen!.user, /first name: Joe/);
  assert.match(seen!.user, /1st Call Solar/);
  assert.match(seen!.system, /\[Your Name\]/);
});
