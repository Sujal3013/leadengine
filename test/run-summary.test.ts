import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { addToReport } from '../src/shared/run-report.ts';
import { summarize, type RunMeta } from '../src/shared/run-summary.ts';

const start = Date.parse('2026-12-14T16:07:00Z') / 1000; // 21:37 IST
const meta = (over: Partial<RunMeta> = {}): RunMeta => ({
  start, postsFrom: start - 12 * 3600, jobsFrom: start - 12 * 3600, hours: 12, jobs: true, failed: [],
  steps: [{ name: 'posts', code: 0, secs: 312 }, { name: 'jobs', code: 0, secs: 600 }, { name: 'sync', code: 0, secs: 40 }],
  budgetUsd: 2, budgetUsed: 1.1, inr: 92, apify: { ok: true, used: 3.4, max: 5, left: 1.6, reached: false, resets: '2027-01-12' }, ...over,
});

const report = {
  posts: [{
    window: '12h', queries: 111, fetched: 257, fresh: 240, kept: 3,
    verdicts: { off_topic: 150, permanent_job: 20, keep: 1, hiring_lead: 2, self_promo: 10 },
    phrases: [{ q: 'freelance meta ads', posts: 3, leads: 1 }, { q: 'hiring a performance marketer', posts: 42, leads: 2 }, { q: 'looking for a freelance', posts: 20, leads: 0 }],
    leads: [
      { priority: '1 - Buyer', lead_type: 'brand_buyer', tier: 'hot', country: 'IN', looking_for: 'Freelancer', intent: 17, age_days: 0, email: true, phone: false },
      { priority: '3 - Hiring', lead_type: 'recruitment', tier: 'strong', country: 'AE', looking_for: 'Employee', intent: 9, age_days: 1, email: false, phone: false },
    ],
    spend: { apify: 0.55, 'apify-profiles': 0.04, 'claude-gate': 0.18, 'claude-planner': 0.01 },
  }],
  jobs: [{
    window: 'r43200', fetched: 400, new: 380, judged: 380, ai_usd: 0.09, apify_usd: 0.8,
    markets: [{ name: 'Worldwide', jobs: 300, usd: 0.6, per: 100 }, { name: 'UAE', jobs: 0, usd: 0, per: 0, note: 'skipped: run budget used' }],
    verdicts: { pre_fulltime: 200, recruiter: 100, keep: 1 },
    leads: [{ country: 'US', company_type: 'Brand / company', engagement: 'contract', fit: 'Strong', remote: true, email: false }],
  }],
  sync: [{
    copy: { leads: 2, posts: 240, jobs: 1, filtered: 379, updated: 0 },
    database: 'off',
    sheet: { workbooks: [{ search: 'x', newLeads: 1, leadRows: '66', updatedLeads: 0, newPosts: 240, postRows: '2741-2980', totalLeads: 66, tabs: { 'Hiring Leads (in-house)': { added: 1, rows: '2' } } }], jobs: { keeps: 1, filtered: 379 } },
  }],
};

test('run summary: leads by kind, plain drop reasons, phrases, money and Sheet rows, with no names', () => {
  const s = summarize(report, meta());
  const text = s.lines.join('\n');
  assert.match(text, /Result {6}OK/);
  assert.match(text, /posts 12-14 09:37 IST -> 12-14 21:37 IST \(12 h\)/);
  assert.match(text, /Leads {7}2 from posts \(buyer 1, hiring 1\), 1 from jobs/);
  assert.match(text, /1\. buyer \| hot \| IN \| wants Freelancer \| intent 17 \| 0 d old \| email yes, phone no/);
  assert.match(text, /J1\. job \| Strong \| US \| Brand \/ company \| contract \| remote/);
  assert.match(text, /Not about ads services 150/);
  assert.match(text, /A job \(employee hiring\), not freelance \/ project \/ agency work 20/);
  assert.doesNotMatch(text, /Dropped .*LEAD \(kept\)/, 'leads are not drop reasons');
  assert.match(text, /111 searched: 3 brought posts, 108 brought none, 2 brought leads/);
  assert.match(text, /Apify \$1\.39 \(posts \$0\.59, jobs \$0\.80\) · Claude \$0\.28 · run budget \$1\.10 of \$2\.00/);
  // (0.59 + 0.80 + 0.19 + 0.09) / 3 leads; the owner's target is Rs 10.
  assert.match(text, /Cost {8}\$0\.557 \(Rs 51\.2\) a lead, posts \$0\.390 \(Rs 35\.9\), jobs \$0\.890 \(Rs 81\.9\)/);
  assert.match(text, /Countries {3}India 1 \(33%\), abroad 2 \(67%\)/);
  assert.match(text, /Apify month \$3\.40 of \$5\.00 used, \$1\.60 left, resets after 2027-01-12/);
  assert.match(text, /Leads \+1 \(rows 66\) · Hiring Leads \(in-house\) \+1 \(rows 2\) · Posts \+240 \(rows 2741-2980\) · Jobs \+1, Jobs filtered \+379/);
  assert.match(text, /Database {4}off \(no DATABASE_URL\)/);
  assert.match(text, /::group::Posts and leads per phrase/);
  assert.match(s.markdown, /\| Why posts were dropped \| Posts \|/);
  assert.match(s.markdown, /\| UAE \| 0 \(skipped: run budget used\) \| \$0\.00 \|/);
  // $1.60 left at ~$1.39 a run: about one more run.
  assert.ok(s.annotations.some((a) => a.startsWith('::warning title=Apify money low::$1.60 left this month, about 1 more runs')));
});

test('run summary: a failed step, a catch-up, a Sheet failure and no leads all show up', () => {
  const bad = { posts: [{ ...report.posts[0], leads: [], error: 'apify: <url> timed out' }], sync: [{ copy: report.sync[0].copy, database: { error: 'connect ECONNREFUSED' }, sheet: { error: 'Google Sheet sync failed: not JSON (500)' } }] };
  const s = summarize(bad, meta({ failed: ['sync'], postsFrom: start - 30 * 3600, jobs: false, steps: [{ name: 'posts', code: 0, secs: 200 }, { name: 'sync', code: 1, secs: 30 }, { name: 'sync', code: 1, secs: 30 }] }));
  const text = s.lines.join('\n');
  assert.match(text, /Result {6}FAILED: sync/);
  assert.match(text, /sync FAILED \(exit 1\)/);
  assert.match(text, /\(30 h, catch-up\) \| jobs off/);
  assert.match(text, /Sheet {7}FAILED: Google Sheet sync failed/);
  assert.match(text, /Database {4}FAILED: connect ECONNREFUSED/);
  assert.match(text, /Search error apify: <url> timed out/);
  const kinds = s.annotations.map((a) => a.split('::')[1]);
  assert.ok(kinds.includes('error title=Run failed'));
  assert.ok(kinds.includes('notice title=Catch-up'));
  assert.ok(kinds.includes('error title=Google Sheet not updated'));
  assert.ok(kinds.includes('error title=Database not updated'));
  assert.ok(!kinds.includes('notice title=No new leads'), 'a failed run says so, not "no leads"');
  assert.match(s.annotations[0], /sync failed, also on the retry/);
});

test('run summary: an Apify limit run says the search was skipped', () => {
  const s = summarize({ sync: report.sync }, meta({ steps: [{ name: 'apify-limit', code: 0, secs: 0 }, { name: 'sync', code: 0, secs: 20 }], apify: { ok: true, used: 5, max: 5, left: 0, reached: true, resets: '2027-01-12' } }));
  assert.match(s.lines.join('\n'), /Apify limit reached: no search this run/);
  assert.ok(s.annotations.some((a) => a.includes('title=Apify limit reached')));
  assert.doesNotMatch(s.annotations.join('\n'), /No new leads/);
});

test('run report: each try of a step is added, never replaced; nothing without RUN_REPORT_FILE', async () => {
  const file = join(await mkdtemp(join(tmpdir(), 'report-')), 'r.json');
  await addToReport('posts', { kept: 1 }, file);
  await addToReport('posts', { kept: 2 }, file);
  await addToReport('sync', { copy: 'off' }, file);
  const r = JSON.parse(await readFile(file, 'utf8'));
  assert.deepEqual(r.posts.map((x: any) => x.kept), [1, 2]);
  assert.equal(r.sync.length, 1);
  await addToReport('posts', { kept: 3 }, undefined); // no file: no-op, no throw
});
