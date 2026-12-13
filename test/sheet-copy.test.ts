import assert from 'node:assert/strict';
import { mkdtemp, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import ExcelJS from 'exceljs';
import { SheetCopy } from '../src/sheet/copy.ts';

const dir = () => mkdtemp(join(tmpdir(), 'sheet-copy-'));

async function read(path: string, tab: string): Promise<string[][]> {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(path);
  const ws = wb.getWorksheet(tab)!;
  const out: string[][] = [];
  ws.eachRow({ includeEmpty: false }, (row) => {
    const line: string[] = [];
    for (let c = 1; c <= ws.getRow(1).cellCount; c++) line.push(row.getCell(c).text);
    out.push(line);
  });
  return out;
}

test('sheet copy: new rows appended, known rows updated in place, "Added On" and Status kept', async () => {
  const path = join(await dir(), 'copy.xlsx');
  const H = ['Added On', 'Status', 'Name', 'Lead Key'];
  let c = await SheetCopy.open(path);
  assert.deepEqual(c.upsert('Leads', 'Lead Key', H, [
    { 'Added On': '2026-12-13 09:30', Status: '', Name: 'Asha', 'Lead Key': 'p1' },
    { 'Added On': '2026-12-13 09:30', Status: '', Name: 'Ravi', 'Lead Key': 'p2' },
    { 'Added On': '2026-12-13 09:30', Status: '', Name: 'Ravi again', 'Lead Key': 'p2' }, // same key twice: one row
  ], ['Added On', 'Status']), { added: 2, updated: 0 });
  await c.save();

  c = await SheetCopy.open(path);
  const r = c.upsert('Leads', 'Lead Key', H, [
    { 'Added On': '2026-12-13 21:30', Status: '', Name: 'Asha K', 'Lead Key': 'p1' }, // changed name, later sync
    { 'Added On': '2026-12-13 21:30', Status: '', Name: 'Ravi', 'Lead Key': 'p2' },   // nothing changed
    { 'Added On': '2026-12-13 21:30', Status: '', Name: 'Meera', 'Lead Key': 'p3' },
  ], ['Added On', 'Status']);
  assert.deepEqual(r, { added: 1, updated: 1 });
  await c.save();
  assert.deepEqual(await read(path, 'Leads'), [
    H,
    ['2026-12-13 09:30', '', 'Asha K', 'p1'],
    ['2026-12-13 09:30', '', 'Ravi', 'p2'],
    ['2026-12-13 21:30', '', 'Meera', 'p3'],
  ]);
  // Nothing left behind but the copy itself.
  assert.deepEqual((await readdir(join(path, '..'))).filter((f) => !f.startsWith('copy.xlsx')), []);
});

test('sheet copy: a person\'s Status, own columns, moved columns and own rows survive the next sync', async () => {
  const path = join(await dir(), 'copy.xlsx');
  const H = ['Added On', 'Status', 'Name', 'Lead Key'];
  const c = await SheetCopy.open(path);
  c.upsert('Leads', 'Lead Key', H, [{ 'Added On': 'a', Status: '', Name: 'Asha', 'Lead Key': 'p1' }], ['Added On', 'Status']);
  await c.save();

  // By hand in Excel: Status filled, a "Notes" column added first, a row without a key at the bottom.
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(path);
  const ws = wb.getWorksheet('Leads')!;
  ws.spliceColumns(1, 0, ['Notes', 'call Tuesday']);
  ws.getRow(2).getCell(3).value = 'Contacted'; // Status, now column 3
  ws.addRow(['my own row']);
  await wb.xlsx.writeFile(path);

  const c2 = await SheetCopy.open(path);
  c2.upsert('Leads', 'Lead Key', H, [
    { 'Added On': 'b', Status: '', Name: 'Asha', 'Lead Key': 'p1' },
    { 'Added On': 'b', Status: '', Name: 'Meera', 'Lead Key': 'p3' },
  ], ['Added On', 'Status']);
  await c2.save();
  assert.deepEqual(await read(path, 'Leads'), [
    ['Notes', 'Added On', 'Status', 'Name', 'Lead Key'],
    ['call Tuesday', 'a', 'Contacted', 'Asha', 'p1'],
    ['my own row', '', '', '', ''],
    ['', 'b', '', 'Meera', 'p3'],
  ]);
});

test('sheet copy: new columns go at the end; the Sync Log gets one line per sync; keys can be listed', async () => {
  const path = join(await dir(), 'copy.xlsx');
  const c = await SheetCopy.open(path);
  c.upsert('Jobs', 'Job Key', ['Job Title', 'Job Key'], [{ 'Job Title': 'Ads freelancer', 'Job Key': '7' }]);
  c.upsert('Jobs', 'Job Key', ['Job Key', 'Fit'], [{ 'Job Key': '7', Fit: 'Weak - skip (recruiter)' }]);
  c.log(['Synced At', 'New Leads'], ['2026-12-13 09:30', 3]);
  c.log(['Synced At', 'New Leads'], ['2026-12-13 21:30', 0]);
  await c.save();
  assert.deepEqual(await read(path, 'Jobs'), [['Job Title', 'Job Key', 'Fit'], ['Ads freelancer', '7', 'Weak - skip (recruiter)']]);
  assert.deepEqual(await read(path, 'Sync Log'), [['Synced At', 'New Leads'], ['2026-12-13 09:30', '3'], ['2026-12-13 21:30', '0']]);
  assert.deepEqual((await SheetCopy.open(path)).keys('Jobs', 'Job Key'), ['7']);
});

test('sheet copy: a file that cannot be read is reported, never overwritten', async () => {
  const path = join(await dir(), 'copy.xlsx');
  await writeFile(path, 'not an xlsx');
  await assert.rejects(SheetCopy.open(path), /cannot be read/);
});
