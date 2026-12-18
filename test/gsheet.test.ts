import assert from 'node:assert/strict';
import { test } from 'node:test';
import { addLeads } from '../src/enrichment/engine.ts';
import type { JobsState } from '../src/jobs/rules.ts';
import { HIRING_TAB, JOB_BOARD_TAB, JOB_LEAD_PRIORITY, JOBS_FILTERED_TAB, JOBS_TAB, jobRows, jobsInLeads, leadTabs, searchLabel, SentLog, syncJobs, syncWorkbook, workbookRows, type SheetConfig, type WorkbookRows } from '../src/sheet/gsheet.ts';
import { MemoryStore, type Tables } from '../src/storage/store.ts';

/** A stand-in for the Apps Script web app: keyed rows per tab, appended at the bottom. */
function fakeSheet(opts: { secret?: string; htmlFirst?: number } = {}) {
  const tabs = new Map<string, Map<string, Record<string, unknown>>>();
  const log: unknown[][] = [];
  const bodies: any[] = [];
  let html = opts.htmlFirst ?? 0;
  const fetchImpl = (async (_url: string, init: any) => {
    const body = JSON.parse(init.body);
    bodies.push(body);
    if (html-- > 0) return new Response('<html>Google Docs is busy</html>', { status: 200 });
    if (body.secret !== (opts.secret ?? 's3cret')) return Response.json({ ok: false, error: 'bad secret' });
    if (body.action === 'log') { log.push(body.values); return Response.json({ ok: true }); }
    const tab = tabs.get(body.sheet) ?? new Map();
    tabs.set(body.sheet, tab);
    const start = tab.size + 2;
    let added = 0, updated = 0;
    for (const r of body.rows) {
      const k = String(r[body.key]);
      if (tab.has(k)) { updated++; tab.set(k, { ...r, ...Object.fromEntries((body.keepIfSet ?? []).map((h: string) => [h, tab.get(k)![h]])) }); } else { tab.set(k, r); added++; }
    }
    return Response.json({ ok: true, added, updated, firstNewRow: added ? start : 0, lastNewRow: added ? start + added - 1 : 0, totalRows: tab.size });
  }) as unknown as typeof fetch;
  return { fetchImpl, tabs, log, bodies };
}

async function tables() {
  const store = new MemoryStore();
  await addLeads(store, [
    { linkedin_url: 'https://linkedin.com/in/new', full_name: 'Newer Buyer', post_url: 'https://linkedin.com/posts/2', posted_at: '2026-10-30T10:00:00Z' },
    { linkedin_url: 'https://linkedin.com/in/old', full_name: 'Older Buyer', post_url: 'https://linkedin.com/posts/1', posted_at: '2026-10-20T10:00:00Z' },
  ], new Date('2026-11-01T00:00:00Z'));
  return store.load();
}

test('sheet sync: oldest lead first so the newest sits lowest; a second sync updates, adds nothing', async () => {
  const s = fakeSheet();
  const cfg: SheetConfig = { url: 'https://script.google.com/x/exec', secret: 's3cret', fetchImpl: s.fetchImpl };
  const t = await tables();
  const r1 = await syncWorkbook(cfg, t, 'marketing agency | Dubai', { now: new Date('2026-11-01T05:00:00Z') });
  assert.equal(r1.newLeads, 2);
  assert.equal(r1.leadRows, '2-3');
  const rows = [...s.tabs.get('Leads')!.values()];
  assert.deepEqual(rows.map((r) => r.Name), ['Older Buyer', 'Newer Buyer']);
  assert.equal(rows[0]['Added On'], '2026-11-01 10:30');
  assert.equal(rows[0].Search, 'marketing agency | Dubai');
  assert.equal(s.bodies[0].clearHighlight, true);

  const r2 = await syncWorkbook(cfg, t, 'renamed', { first: false, now: new Date('2026-11-02T05:00:00Z') });
  assert.equal(r2.newLeads, 0);
  assert.equal(r2.leadRows, '');
  assert.equal([...s.tabs.get('Leads')!.values()][0]['Added On'], '2026-11-01 10:30'); // first-seen date kept
  assert.deepEqual(s.bodies.filter((b) => b.sheet === 'Leads').map((b) => b.clearHighlight), [true, false]);
  assert.equal(s.log.length, 2);
  assert.equal(s.log[0][3], '2-3');
});

test('sheet sync: an HTML hiccup is retried; a wrong secret says how to fix it', async () => {
  const ok = fakeSheet({ htmlFirst: 1 });
  const r = await syncWorkbook({ url: 'u', secret: 's3cret', fetchImpl: ok.fetchImpl }, await tables(), 'x');
  assert.equal(r.newLeads, 2);

  const bad = fakeSheet({ secret: 'other' });
  await assert.rejects(syncWorkbook({ url: 'u', secret: 's3cret', fetchImpl: bad.fetchImpl }, await tables(), 'x'), /sheet-setup/);
});

test('sheet sync: with a SentLog only new or changed rows are sent', async () => {
  const s = fakeSheet();
  const cfg: SheetConfig = { url: 'u', secret: 's3cret', fetchImpl: s.fetchImpl };
  const t = await tables();
  const sent = new SentLog(null);
  await syncWorkbook(cfg, t, 'x', { now: new Date('2026-11-01T05:00:00Z'), sent });
  assert.equal(s.bodies.find((b) => b.sheet === 'Leads').rows.length, 2);

  // Same content a minute later: the Leads call still goes (it clears the highlight) but carries no rows.
  s.bodies.length = 0;
  const r = await syncWorkbook(cfg, t, 'x', { first: false, now: new Date('2026-11-01T05:01:00Z'), sent });
  assert.equal(r.newLeads, 0);
  assert.deepEqual(s.bodies.filter((b) => b.action === 'upsert').map((b) => [b.sheet, b.rows.length]), [['Leads', 0]]);

  // One lead changes: only that row is sent.
  s.bodies.length = 0;
  t.leads[0].company = 'Changed Co';
  await syncWorkbook(cfg, t, 'x', { first: false, now: new Date('2026-11-01T05:02:00Z'), sent });
  assert.deepEqual(s.bodies.find((b) => b.sheet === 'Leads').rows.map((x: any) => x['Company Name']), ['Changed Co']);
});

test('sheet sync: a lead older than a week is not resent just because its age went up', async () => {
  const s = fakeSheet();
  const cfg: SheetConfig = { url: 'u', secret: 's3cret', fetchImpl: s.fetchImpl };
  const t = await tables(); // posts of 20 and 30 Oct
  const sent = new SentLog(null);
  await syncWorkbook(cfg, t, 'x', { now: new Date('2026-11-01T05:00:00Z'), sent }); // ages 12 and 2
  s.bodies.length = 0;
  await syncWorkbook(cfg, t, 'x', { first: false, now: new Date('2026-11-02T05:00:00Z'), sent }); // ages 13 and 3
  assert.deepEqual(s.bodies.find((b) => b.sheet === 'Leads').rows.map((x: any) => x.Name), ['Newer Buyer']);
});

test('search label comes from the workbook inputs', () => {
  assert.equal(searchLabel([['Keywords', 'need a marketing agency, hire seo freelancer'], ['Locations', 'Dubai, UAE']], 'f'), 'need a marketing agency | Dubai, UAE');
  assert.equal(searchLabel([], 'file-name'), 'file-name');
});

const jobsState = (): JobsState => ({
  jobs: {
    '2': { id: '2', verdict: 'keep', reason: 'direct_company · freelance · role:ads · US · ads:main', at: '2026-12-13T04:10:00Z', row: { 'Added On': '2026-12-13 09:40', Status: '', Fit: 'Strong', 'Job Title': 'Meta ads freelancer', Company: 'Acme', 'Job Key': '2' }, raw: { id: 2 } },
    '1': { id: '1', verdict: 'recruiter', reason: 'staffing · contract · role:ads · GB · ads:main', at: '2026-12-13T04:00:00Z', raw: { id: 1, title: 'Paid social exec', companyName: 'Hire Co', link: 'https://linkedin.com/jobs/view/1?trk=x' } },
    '3': { id: '3', verdict: 'unjudged', reason: 'fetched, not judged yet', at: '2026-12-13T04:20:00Z', raw: { id: 3 } },
  },
});

test('job rows: leads keep their saved row, dropped jobs get plain words and the judge time in IST; unjudged wait', () => {
  const { keeps, filtered } = jobRows(jobsState());
  assert.deepEqual(keeps.map((r) => r['Job Key']), ['2']);
  assert.equal(filtered.length, 1);
  assert.equal(filtered[0]['Job Key'], '1');
  assert.equal(filtered[0]['Added On'], '2026-12-13 09:30');
  assert.equal(filtered[0]['Dropped Because'], 'Recruiter / staffing firm');
  assert.equal(filtered[0]['Job Link'], 'https://linkedin.com/jobs/view/1');
  assert.equal(filtered[0].Country, 'GB');
});

test('job rows to the Sheet: a failed call marks nothing, so the next sync sends them; then nothing is resent', async () => {
  const sent = new SentLog(null);
  const bad = fakeSheet({ secret: 'other' });
  await assert.rejects(syncJobs({ url: 'u', secret: 's3cret', fetchImpl: bad.fetchImpl }, jobsState(), sent, { now: new Date('2026-12-13T12:00:00Z') }));

  const s = fakeSheet();
  const cfg: SheetConfig = { url: 'u', secret: 's3cret', fetchImpl: s.fetchImpl };
  const now = new Date('2026-12-13T12:00:00Z'); // the jobs were judged 8 h before
  assert.deepEqual(await syncJobs(cfg, jobsState(), sent, { now }), { keeps: 1, filtered: 1 });
  assert.deepEqual(s.bodies.map((b) => [b.sheet, b.rows.length, b.keepIfSet]), [[JOBS_TAB, 1, ['Added On', 'Status']], [JOBS_FILTERED_TAB, 1, ['Added On', 'Status']]]);

  s.bodies.length = 0;
  assert.deepEqual(await syncJobs(cfg, jobsState(), sent), { keeps: 0, filtered: 0 });
  assert.equal(s.bodies.length, 0);
  // --backfill: every row again
  await syncJobs(cfg, jobsState(), sent, { all: true });
  assert.equal(s.bodies.length, 2);
});

test('posts: "Fetched At" is IST like the other times in the Sheet', () => {
  const t = { leads: [], fields: [], attempts: [], candidates: [], spend: [], posts: [{ post_url: 'p', fetched_at: '2026-12-13T04:00:00.000Z', posted_at: '2026-12-12T20:00:00Z', verdict: 'keep' }] } as unknown as Tables;
  assert.equal(workbookRows(t, 'x', new Date()).posts[0]['Fetched At'], '2026-12-13 09:30');
});

test('job rows: the first tracked sync leaves out jobs judged more than 24 h before (the old code handled them)', async () => {
  const s = fakeSheet();
  const cfg: SheetConfig = { url: 'u', secret: 's3cret', fetchImpl: s.fetchImpl };
  const state = jobsState();
  state.jobs['9'] = { id: '9', verdict: 'recruiter', reason: 'staffing · contract · role:ads · GB · ads:main', at: '2026-11-03T10:00:00Z', raw: { id: 9 } };
  const sent = new SentLog(null);
  assert.deepEqual(await syncJobs(cfg, state, sent, { now: new Date('2026-12-13T12:00:00Z') }), { keeps: 1, filtered: 1 });
  assert.deepEqual(s.bodies.flatMap((b) => b.rows.map((r: any) => r['Job Key'])), ['2', '1']);
  // Later syncs: the baseline is not applied again, so a job saved late still goes.
  state.jobs['8'] = { id: '8', verdict: 'recruiter', reason: 'staffing · contract · role:ads · GB · ads:main', at: '2026-11-01T10:00:00Z', raw: { id: 8 } };
  s.bodies.length = 0;
  assert.deepEqual(await syncJobs(cfg, state, sent, { now: new Date('2026-12-14T12:00:00Z') }), { keeps: 0, filtered: 1 });
});

test('one tab (18 Dec 2026): job board and in-house rows found since go to Leads; older ones and ones their tab has stay there', () => {
  const row = (k: string, priority: string) => ({ 'Lead Key': k, Priority: priority, Name: k });
  const w: WorkbookRows = {
    leads: [row('buyer', '1 - Buyer')], agency: [], posts: [],
    jobBoard: [row('jb-old', '2 - Job board'), row('jb-new', '2 - Job board'), row('jb-sent', '2 - Job board')],
    hiring: [row('h-new', '3 - Hiring')],
    foundAt: new Map([['buyer', '2026-12-18T04:00:00Z'], ['jb-old', '2026-12-17T04:00:00Z'], ['jb-new', '2026-12-18T04:00:00Z'], ['jb-sent', '2026-12-18T01:00:00Z'], ['h-new', '2026-12-18T16:00:00Z']]),
  };
  const { leads, old } = leadTabs(w, (tab, k) => tab === JOB_BOARD_TAB && k === 'jb-sent');
  assert.deepEqual(leads.map((r) => r['Lead Key']), ['buyer', 'jb-new', 'h-new']);
  assert.deepEqual(old.map(([tab, rows]) => [tab, rows.map((r) => r['Lead Key'])]), [[JOB_BOARD_TAB, ['jb-old', 'jb-sent']], [HIRING_TAB, []]]);
});

test('one tab (18 Dec 2026): a job lead judged since goes to Leads in its columns; older ones stay in the jobs tab; --leads-later leaves Leads out', async () => {
  const state = jobsState();
  state.jobs['5'] = {
    id: '5', verdict: 'keep', reason: 'direct_company · contract · role:ads · AU · ads:main', at: '2026-12-18T04:10:00Z', raw: { id: 5, link: 'https://www.linkedin.com/jobs/view/5?trk=x' },
    row: { 'Added On': '2026-12-18 09:40', Status: '', Fit: 'Strong', Language: 'en', 'Job Title': 'Meta ads contractor', Company: 'Roo Co', 'Company Type': 'Brand / company', Country: 'AU', Engagement: 'contract', Remote: 'yes', 'Posted At': '2026-12-17', 'Who To DM': 'Sam (CMO)', 'Poster Profile': 'https://linkedin.com/in/sam', 'Company LinkedIn': 'https://linkedin.com/company/roo', 'Email (in job post)': 'jobs@roo.co', Need: 'Run Meta ads for our store', 'First DM': 'Hi Sam', 'Job Link': 'https://www.linkedin.com/jobs/view/5', 'Job Key': '5' },
  };
  const s = fakeSheet();
  const cfg: SheetConfig = { url: 'u', secret: 's3cret', fetchImpl: s.fetchImpl };
  const sent = new SentLog(null);
  await sent.flag('jobs-baseline'); // a sheet already tracked (13 Dec)
  const now = new Date('2026-12-18T05:00:00Z');
  assert.deepEqual(await syncJobs(cfg, state, sent, { now, leads: false }), { keeps: 1, filtered: 1 });
  assert.deepEqual(s.bodies.map((b) => b.sheet), [JOBS_TAB, JOBS_FILTERED_TAB]);
  assert.deepEqual(s.bodies[0].rows.map((r: any) => r['Job Key']), ['2']); // judged 13 Dec: stays

  s.bodies.length = 0;
  assert.deepEqual(await syncJobs(cfg, state, sent, { now }), { keeps: 1, filtered: 0 });
  const b = s.bodies.find((x) => x.sheet === 'Leads');
  assert.equal(b.key, 'Lead Key');
  assert.equal(b.clearHighlight, false); // the post leads' sync owns the Leads highlight
  assert.ok(b.headers.includes('Poster Profile') && b.headers.includes('Status'));
  const r = b.rows[0];
  assert.deepEqual([r['Lead Key'], r.Priority, r.Tier, r.Name, r['Company Name'], r.Country, r['Email(s)'], r['Post Age (days)'], r['Added On'], r.Search],
    ['https://www.linkedin.com/jobs/view/5', JOB_LEAD_PRIORITY, 'Strong', 'Sam (CMO)', 'Roo Co', 'AU', 'jobs@roo.co', 1, '2026-12-18 09:40', 'LinkedIn Jobs']);
  assert.equal(r.Content, 'Meta ads contractor: Run Meta ads for our store');
  assert.equal(r.Why, 'Brand / company · contract · remote · en');
  // The re-check marks find it in Leads by its key, also once it has no row.
  delete state.jobs['5'].row;
  assert.deepEqual([...jobsInLeads(state, (k) => sent.knows('Leads', k))], [['5', 'https://www.linkedin.com/jobs/view/5']]);
});
