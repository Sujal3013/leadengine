// XlsxStore + workbook selection, against real .xlsx files in a temp folder.
import ExcelJS from 'exceljs';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { test } from 'node:test';
import { addLeads } from '../src/enrichment/engine.ts';
import { LEADS_VIEW } from '../src/storage/layout.ts';
import { textSource } from '../src/enrichment/sources/text.ts';
import { resolveWorkbook, signature } from '../src/storage/workbook.ts';
import { XlsxStore } from '../src/storage/xlsx.ts';
import { drain, engine } from './helpers.ts';

const tmp = () => mkdtemp(join(tmpdir(), 'leadengine-'));
// These tests use fixed October dates; the age rule (leads older than 7 days go to "Older
// Leads") has its own test below, which sets it again.
process.env.LEAD_MAX_AGE_DAYS = '0';
const spec = { service: 'Meta ads', keywords: ['meta ads agency', 'need a media buyer'], locations: ['Dubai', 'UAE'] };

async function read(path: string) {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(path);
  const tab = (name: string) => {
    const ws = wb.getWorksheet(name)!;
    const header = (ws.getRow(1).values as unknown[]).slice(1).map(String);
    const val = (v: any) => (v && typeof v === 'object' && 'text' in v ? v.text : v);
    return {
      header,
      rows: ws.actualRowCount - 1,
      cell: (h: string, dataRow: number) => {
        const i = header.indexOf(h);
        if (i < 0) throw new Error(`no column ${h} in ${name}: ${header.join(', ')}`);
        return val(ws.getRow(dataRow + 1).getCell(i + 1).value);
      },
    };
  };
  return { names: wb.worksheets.map((w) => w.name), tab, wb };
}

const sara = {
  linkedin_url: 'https://www.linkedin.com/in/sara-khan', full_name: 'Sara Khan', first_name: 'Sara', last_name: 'Khan',
  company: 'GlowLab', country: 'AE', score: 80, about: 'Mail sara@glowlab.ae or WhatsApp +971 50 123 4567',
  post_url: 'https://www.linkedin.com/posts/sara_1', post_text: 'Can anyone recommend a Meta ads agency?',
  posted_at: '2026-10-20T10:00:00Z', last_post_url: 'https://www.linkedin.com/posts/sara_latest',
};

test('a new workbook: business Leads view first, then the working tabs', async () => {
  const dir = await tmp();
  const { path } = await resolveWorkbook(dir, spec);
  await addLeads(new XlsxStore({ path, spec }), [{ linkedin_url: 'https://www.linkedin.com/in/a' }]);
  const x = await read(path);
  assert.deepEqual(x.names, ['Leads', 'Older Leads', 'Posts', 'Runs', 'Inputs', 'Lead Data', 'Attempts', 'Candidates', 'Spend']);
  assert.deepEqual(x.tab('Leads').header, ['LinkedIn Post Link', 'Content', 'Country', 'Email(s)', 'Phone Number(s)', 'Name', 'Company Name', 'Last LinkedIn Post Link', 'Tier', 'Looking For', 'Lead Type', 'Intent Points', 'Why', 'First DM', 'Priority', 'Post Age (days)']);
  assert.deepEqual(x.tab('Leads').header, LEADS_VIEW.map((c) => c.h));
  assert.equal(x.tab('Lead Data').header[0], 'Lead ID');
  assert.equal(x.tab('Inputs').cell('Value', 2), 'meta ads agency, need a media buyer');
});

test('a full run fills the Leads view, and a fresh process resumes from the file', async () => {
  const dir = await tmp();
  const { path } = await resolveWorkbook(dir, spec);
  const store = new XlsxStore({ path, spec });
  await addLeads(store, [sara]);
  await drain(engine({ store, free: [textSource] }));

  const leads = (await read(path)).tab('Leads');
  assert.equal(leads.rows, 1);
  assert.equal(leads.cell('LinkedIn Post Link', 1), 'https://www.linkedin.com/posts/sara_1');
  assert.equal(leads.cell('Content', 1), 'Can anyone recommend a Meta ads agency?');
  assert.equal(leads.cell('Country', 1), 'AE');
  assert.equal(leads.cell('Email(s)', 1), 'sara@glowlab.ae');
  assert.equal(leads.cell('Phone Number(s)', 1), '+971501234567 (mobile, verified)');
  assert.equal(leads.cell('Name', 1), 'Sara Khan');
  assert.equal(leads.cell('Company Name', 1), 'GlowLab');
  assert.equal(leads.cell('Last LinkedIn Post Link', 1), 'https://www.linkedin.com/posts/sara_latest');

  const t = await new XlsxStore({ path }).load();
  assert.equal(t.leads[0].id, 1);
  assert.equal(t.leads[0].post_url, 'https://www.linkedin.com/posts/sara_1');
  assert.deepEqual(t.fields.map((f) => `${f.field}:${f.state}`).sort(), ['email:found_partial', 'phone:found_verified']);
  assert.equal(t.candidates.length, 2);
});

test('Leads are listed newest post first', async () => {
  const dir = await tmp();
  const { path } = await resolveWorkbook(dir, spec);
  await addLeads(new XlsxStore({ path, spec }), [
    { linkedin_url: 'https://www.linkedin.com/in/old', full_name: 'Old Post', post_url: 'p-old', posted_at: '2026-10-01T00:00:00Z' },
    { linkedin_url: 'https://www.linkedin.com/in/new', full_name: 'New Post', post_url: 'p-new', posted_at: '2026-10-30T00:00:00Z' },
    { linkedin_url: 'https://www.linkedin.com/in/mid', full_name: 'Mid Post', post_url: 'p-mid', posted_at: '2026-10-15T00:00:00Z' },
  ]);
  const leads = (await read(path)).tab('Leads');
  assert.deepEqual([1, 2, 3].map((r) => leads.cell('Name', r)), ['New Post', 'Mid Post', 'Old Post']);
});

test('Leads holds the last 7 days, buyers before job boards; older leads move to "Older Leads"', async () => {
  process.env.LEAD_MAX_AGE_DAYS = '7';
  try {
    const dir = await tmp();
    const { path } = await resolveWorkbook(dir, spec);
    const ago = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
    const store = new XlsxStore({ path, spec });
    await addLeads(store, [
      { linkedin_url: 'https://www.linkedin.com/in/board', full_name: 'Job Board', post_url: 'p-board', posted_at: ago(1) },
      { linkedin_url: 'https://www.linkedin.com/in/buyer', full_name: 'Fresh Buyer', post_url: 'p-buyer', posted_at: ago(3) },
      { linkedin_url: 'https://www.linkedin.com/in/old', full_name: 'Old Buyer', post_url: 'p-old', posted_at: ago(20) },
    ]);
    const t = await store.load();
    const role = { 'p-board': 'job_board_or_recruiter', 'p-buyer': 'buyer', 'p-old': 'buyer' } as const;
    for (const l of t.leads) {
      t.posts.push({ post_id: l.post_url!, post_url: l.post_url!, posted_at: l.posted_at!, lead_id: l.id, verdict: l.post_url === 'p-board' ? 'job_board' : 'keep', author_role: role[l.post_url as keyof typeof role], query: 'q', author_name: l.full_name!, author_url: l.linkedin_url, text: 'x' } as any);
    }
    await store.save(t);
    const x = await read(path);
    const leads = x.tab('Leads');
    assert.equal(leads.rows, 2);
    assert.deepEqual([1, 2].map((r) => [leads.cell('Name', r), leads.cell('Priority', r)]), [['Fresh Buyer', '1 - Buyer'], ['Job Board', '2 - Job board']], 'buyers first, even when a job board is newer');
    assert.equal(leads.cell('Post Age (days)', 1), 3);
    const older = x.tab('Older Leads');
    assert.equal(older.rows, 1);
    assert.equal(older.cell('Name', 1), 'Old Buyer');
  } finally {
    process.env.LEAD_MAX_AGE_DAYS = '0';
  }
});

test("a person's own columns in Leads survive every save", async () => {
  const dir = await tmp();
  const { path } = await resolveWorkbook(dir, spec);
  const store = new XlsxStore({ path, spec });
  await addLeads(store, [sara]);

  // The person adds a "Result" column in Excel and fills it in.
  const x = await read(path);
  const ws = x.wb.getWorksheet('Leads')!;
  ws.getRow(1).getCell(9).value = 'Result';
  ws.getRow(2).getCell(9).value = 'called, interested';
  await x.wb.xlsx.writeFile(path);

  await drain(engine({ store: new XlsxStore({ path, spec }), free: [textSource] }));
  const leads = (await read(path)).tab('Leads');
  assert.equal(leads.cell('Result', 1), 'called, interested');
  assert.equal(leads.cell('Email(s)', 1), 'sara@glowlab.ae', 'and the engine still fills its own columns');
});

test('leads pasted into Lead Data are picked up', async () => {
  const dir = await tmp();
  const path = join(dir, 'hand-made.xlsx');
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Lead Data');
  ws.addRow(['LinkedIn URL', 'Full Name', 'About']);
  ws.addRow(['https://www.linkedin.com/in/ana', 'Ana', 'ana@pasted.io']);
  await wb.xlsx.writeFile(path);

  await drain(engine({ store: new XlsxStore({ path }), free: [textSource] }));
  const x = await read(path);
  assert.equal(x.tab('Lead Data').cell('Lead ID', 1), 1);
  assert.equal(x.tab('Leads').cell('Email(s)', 1), 'ana@pasted.io');
});

test('a workbook from before the Leads view still opens', async () => {
  const dir = await tmp();
  const path = join(dir, 'legacy.xlsx');
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Leads');
  ws.addRow(['Lead ID', 'LinkedIn URL', 'Full Name', 'Email Status', 'Phone Status', 'Email Opened At', 'Phone Opened At']);
  ws.addRow([1, 'https://www.linkedin.com/in/old', 'Old Lead', 'exhausted', 'exhausted', '2026-10-31T00:00:00Z', '2026-10-31T00:00:00Z']);
  await wb.xlsx.writeFile(path);

  const store = new XlsxStore({ path });
  const t = await store.load();
  assert.equal(t.leads.length, 1);
  assert.equal(t.fields.length, 2);
  await store.save(t);
  const x = await read(path);
  assert.equal(x.tab('Lead Data').cell('Full Name', 1), 'Old Lead');
  assert.equal(x.tab('Leads').cell('Name', 1), 'Old Lead');
});

test('same search appends to the same workbook; a new search gets a new one', async () => {
  const dir = await tmp();
  const first = await resolveWorkbook(dir, spec);
  await addLeads(new XlsxStore({ path: first.path, spec }), [{ linkedin_url: 'https://www.linkedin.com/in/a' }]);

  const sameSearch = { service: ' meta ADS ', keywords: ['Need a media buyer', 'META ads agency'], locations: ['uae', 'dubai'] };
  assert.equal(signature(sameSearch), signature(spec));
  const again = await resolveWorkbook(dir, sameSearch);
  assert.equal(again.path, first.path);
  assert.equal(again.isNew, false);
  await addLeads(new XlsxStore({ path: again.path, spec: sameSearch }), [{ linkedin_url: 'https://www.linkedin.com/in/b' }, { linkedin_url: 'https://www.linkedin.com/in/a/' }]);
  const t = await new XlsxStore({ path: first.path }).load();
  assert.deepEqual(t.leads.map((l) => l.linkedin_url), ['https://www.linkedin.com/in/a', 'https://www.linkedin.com/in/b'], 'appended, duplicate skipped');

  const other = await resolveWorkbook(dir, { ...spec, locations: ['London'] });
  assert.equal(other.isNew, true);
  assert.notEqual(other.path, first.path);
  assert.match(basename(other.path), /^meta-ads-agency_london_[0-9a-f]{8}\.xlsx$/);
});

test('runs are logged, one row per run', async () => {
  const dir = await tmp();
  const { path } = await resolveWorkbook(dir, spec);
  for (let i = 0; i < 2; i++) {
    const store = new XlsxStore({ path, spec });
    const t = await store.load();
    store.logRun({ started_at: `2026-11-0${i + 1}T10:00:00Z`, finished_at: `2026-11-0${i + 1}T10:05:00Z`, leads_added: i + 1, fields_closed: 2, still_open: 0, spend_usd: 0.049, note: '' });
    await store.save(t);
  }
  const runs = (await read(path)).tab('Runs');
  assert.equal(runs.rows, 2);
  assert.equal(runs.cell('Leads Added', 2), 2);
});

test('refuses to save while the workbook is open in Excel', async () => {
  const dir = await tmp();
  const { path } = await resolveWorkbook(dir, spec);
  const store = new XlsxStore({ path, spec });
  await addLeads(store, [{ linkedin_url: 'https://www.linkedin.com/in/a' }]);
  await writeFile(join(dir, `~$${basename(path)}`), '');
  await assert.rejects(store.save(await store.load()), /open in Excel/);
});

test('scraped text is stored as text: no formulas, long text truncated', async () => {
  const dir = await tmp();
  const { path } = await resolveWorkbook(dir, spec);
  await addLeads(new XlsxStore({ path, spec }), [{ linkedin_url: 'https://www.linkedin.com/in/a', post_text: '=HYPERLINK("http://evil")', about: 'x'.repeat(40_000) }]);
  const x = await read(path);
  assert.equal(x.tab('Leads').cell('Content', 1), '=HYPERLINK("http://evil")');
  assert.equal(String(x.tab('Lead Data').cell('About', 1)).length, 32_000);
});
