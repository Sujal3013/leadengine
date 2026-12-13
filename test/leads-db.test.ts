import assert from 'node:assert/strict';
import { test } from 'node:test';
import { jobLeadRows, postLeadRows, syncLeadsDb, type LeadRow, type LeadsDb } from '../src/db/leads-db.ts';
import { addLeads } from '../src/enrichment/engine.ts';
import { MemoryStore, type PostRec } from '../src/storage/store.ts';

/** A stand-in for Postgres: rows by key, and every upsert call seen. */
function fakeDb(): LeadsDb & { rows: Map<string, LeadRow>; calls: LeadRow[][]; schema: number } {
  const rows = new Map<string, LeadRow>();
  const calls: LeadRow[][] = [];
  return {
    rows, calls, schema: 0,
    async ensureSchema() { this.schema++; },
    async hashes() { return new Map([...rows].map(([k, r]) => [k, r.content_hash])); },
    async upsert(list) {
      assert.equal(new Set(list.map((r) => r.lead_key)).size, list.length, 'one row per key in a statement');
      calls.push(list);
      for (const r of list) rows.set(r.lead_key, r);
    },
    async close() {},
  };
}

async function tables() {
  const store = new MemoryStore();
  await addLeads(store, [
    { linkedin_url: 'https://linkedin.com/in/ana', full_name: 'Ana Buyer', company: 'GlowLab', country: 'US', post_url: 'https://linkedin.com/posts/1', posted_at: '2026-12-12T10:00:00Z', post_text: 'Looking for a Meta ads freelancer' },
    { linkedin_url: 'https://linkedin.com/company/jobsco', full_name: 'Jobs Co', post_url: 'https://linkedin.com/posts/2', posted_at: '2026-12-12T11:00:00Z' },
    { linkedin_url: 'https://linkedin.com/in/manual', full_name: 'Pasted By Hand' },
  ], new Date('2026-12-12T12:00:00Z'));
  const t = await store.load();
  const post = (lead_id: number, url: string, extra: Partial<PostRec>) => ({ post_id: url, post_url: url, lead_id, verdict: 'keep', posted_at: '', fetched_at: '', ...extra }) as PostRec;
  t.posts.push(post(1, 'https://linkedin.com/posts/1', { author_role: 'business_owner', lead_type: 'buyer', tier: 'strong', intent_points: 9, provider_sought: 'freelancer', need: 'Meta ads for a Shopify launch', headline: 'Founder at GlowLab' }));
  t.posts.push(post(2, 'https://linkedin.com/posts/2', { author_role: 'job_board_or_recruiter', lead_type: 'buyer', tier: 'review', intent_points: 5 }));
  return t;
}

test('database rows: one per lead, with links, category and priority', async () => {
  const rows = postLeadRows(await tables(), 'meta ads | any');
  const [ana, board, manual] = rows;
  assert.equal(ana.lead_key, 'https://linkedin.com/posts/1');
  assert.equal(ana.category, 'buyer');
  assert.equal(ana.priority, 1);
  assert.equal(ana.profile_url, 'https://linkedin.com/in/ana');
  assert.equal(ana.post_url, 'https://linkedin.com/posts/1');
  assert.equal(ana.looking_for, 'Freelancer');
  assert.equal(ana.need, 'Meta ads for a Shopify launch');
  assert.equal(ana.headline, 'Founder at GlowLab');
  assert.equal(ana.posted_at, '2026-12-12T10:00:00.000Z');
  assert.equal(board.category, 'job_board');
  assert.equal(board.priority, 2);
  assert.equal(manual.category, 'manual');
  assert.equal(manual.lead_key, 'https://linkedin.com/in/manual'); // no post: keyed by the profile
});

test('database rows: LinkedIn job leads, only the kept ones', () => {
  const rows = jobLeadRows({
    jobs: {
      '42': { id: '42', verdict: 'keep', reason: 'direct_company · contract', at: '2026-12-12T06:00:00Z', raw: { jobPosterName: 'Sam Lee', descriptionText: 'Contract Meta ads role' },
        row: { Company: 'Acme', Country: 'GB', 'Job Title': 'Freelance Meta Ads Specialist', 'Job Link': 'https://linkedin.com/jobs/view/42', 'Poster Profile': 'https://linkedin.com/in/sam', Engagement: 'contract', Fit: 'Strong', 'Email (in job post)': 'jobs@acme.com' } },
      '43': { id: '43', verdict: 'fulltime', reason: 'x', at: '2026-12-12T06:00:00Z' },
    },
  });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].source, 'job');
  assert.equal(rows[0].name, 'Sam Lee');
  assert.equal(rows[0].profile_url, 'https://linkedin.com/in/sam');
  assert.equal(rows[0].post_url, 'https://linkedin.com/jobs/view/42');
  assert.equal(rows[0].emails, 'jobs@acme.com');
});

test('database sync: sends new rows, then only what changed, never deletes', async () => {
  const db = fakeDb();
  const t = await tables();
  const r1 = await syncLeadsDb(db, postLeadRows(t, 's'));
  assert.deepEqual(r1, { total: 3, added: 3, updated: 0 });

  const r2 = await syncLeadsDb(db, postLeadRows(t, 's'));
  assert.deepEqual(r2, { total: 3, added: 0, updated: 0 });
  assert.equal(db.calls.length, 1); // nothing changed: no write at all

  t.leads[0].country = 'CA';
  const r3 = await syncLeadsDb(db, postLeadRows(t, 's').slice(0, 1)); // a sync that sees one lead only
  assert.deepEqual(r3, { total: 1, added: 0, updated: 1 });
  assert.equal(db.rows.get('https://linkedin.com/posts/1')!.country, 'CA');
  assert.equal(db.rows.size, 3); // the others stay
});

test('database sync: the same lead in two workbooks is sent once', async () => {
  const db = fakeDb();
  const rows = postLeadRows(await tables(), 's');
  const r = await syncLeadsDb(db, [...rows, ...rows]);
  assert.equal(r.added, 3);
  assert.equal(db.calls[0].length, 3);
});
