import assert from 'node:assert/strict';
import { test } from 'node:test';
import { addLeads } from '../src/enrichment/engine.ts';
import { searchLabel, syncWorkbook, type SheetConfig } from '../src/sheet/gsheet.ts';
import { MemoryStore } from '../src/storage/store.ts';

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

test('search label comes from the workbook inputs', () => {
  assert.equal(searchLabel([['Keywords', 'need a marketing agency, hire seo freelancer'], ['Locations', 'Dubai, UAE']], 'f'), 'need a marketing agency | Dubai, UAE');
  assert.equal(searchLabel([], 'file-name'), 'file-name');
});
