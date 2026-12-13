// A local copy of the Google Sheet: output/google-sheet-copy.xlsx, the same tabs and columns, filled
// on every sync before the Google Sheet is called and whether or not that call works. When the Sheet
// cannot be written (web app down, wrong secret, Apps Script time limit) or a row is lost there,
// the rows are here (owner, 13 Dec 2026). On GitHub Actions it travels with the run's state and is
// in every run's artifact.
//
// It follows the Apps Script's rules (src/sheet/sheet-webapp.gs): a row whose key is already in the
// tab is updated in place, only in the columns sent, and never in the keep-once columns ("Added On",
// "Status"...); a new row is appended at the bottom; columns and rows a person adds are kept. Unlike
// the Google Sheet it receives every row on every sync (no SentLog), so it can never miss one that
// a failed sync dropped, and a lost or deleted copy is rebuilt whole by the next sync.
import { access, mkdir, rename, rm } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import ExcelJS from 'exceljs';

export const SHEET_COPY = 'google-sheet-copy.xlsx';

type Row = Record<string, unknown>;

// Excel refuses longer text in one cell.
const MAX_CELL = 32_000;
const toCell = (v: unknown): string | number | boolean => {
  if (v === undefined || v === null) return '';
  if (typeof v === 'number' || typeof v === 'boolean') return v;
  return String(v).slice(0, MAX_CELL);
};

/**
 * A new row as a full array, null where a column is not ours. A sparse array would be packed by
 * ExcelJS, shifting every value left of a column a person inserted (caught by the test).
 */
function lineOf(col: Map<string, number>, headers: string[], value: (h: string) => unknown): (string | number | boolean | null)[] {
  const line: (string | number | boolean | null)[] = new Array(Math.max(0, ...col.values())).fill(null);
  for (const h of headers) line[col.get(h)! - 1] = toCell(value(h));
  return line;
}

export class SheetCopy {
  readonly path: string;
  private readonly wb: ExcelJS.Workbook;

  private constructor(path: string, wb: ExcelJS.Workbook) {
    this.path = path;
    this.wb = wb;
  }

  /** The copy at `path`, or a new empty one. A file that exists but cannot be read is an error, never overwritten. */
  static async open(path: string): Promise<SheetCopy> {
    const wb = new ExcelJS.Workbook();
    const exists = await access(path).then(() => true, () => false);
    if (exists) {
      try { await wb.xlsx.readFile(path); } catch (e: any) {
        throw new Error(`${path} cannot be read (${e?.message ?? e}); move it away and the next sync builds a new copy`);
      }
    }
    wb.creator = 'leadengine';
    return new SheetCopy(path, wb);
  }

  private tab(name: string): ExcelJS.Worksheet {
    return this.wb.getWorksheet(name) ?? this.wb.addWorksheet(name, { views: [{ state: 'frozen', ySplit: 1 }] });
  }

  /** The tab's header, adding the missing `wanted` columns at the end. Column number by name (1-based). */
  private header(ws: ExcelJS.Worksheet, wanted: string[]): Map<string, number> {
    const row = ws.getRow(1);
    const col = new Map<string, number>();
    let width = row.cellCount; // 0 for a new tab
    for (let c = 1; c <= width; c++) {
      const h = row.getCell(c).text;
      if (h && !col.has(h)) col.set(h, c);
    }
    for (const h of wanted) {
      if (col.has(h)) continue;
      width++;
      row.getCell(width).value = h;
      ws.getColumn(width).width = Math.min(50, Math.max(12, h.length + 4));
      col.set(h, width);
    }
    row.font = { bold: true };
    return col;
  }

  /** Keys of a tab's rows (to mark them, e.g. jobs a later re-check dropped). */
  keys(tab: string, key: string): string[] {
    const ws = this.wb.getWorksheet(tab);
    if (!ws) return [];
    const c = this.header(ws, []).get(key);
    if (!c) return [];
    const out: string[] = [];
    for (let r = 2; r <= ws.rowCount; r++) {
      const k = ws.getRow(r).getCell(c).text;
      if (k) out.push(k);
    }
    return out;
  }

  /** Same as the Apps Script "upsert": update known keys in place, append new ones. */
  upsert(tab: string, key: string, headers: string[], rows: Row[], keepIfSet: string[] = []): { added: number; updated: number } {
    if (!rows.length) return { added: 0, updated: 0 };
    const ws = this.tab(tab);
    const col = this.header(ws, headers);
    const keyCol = col.get(key);
    if (!keyCol) throw new Error(`tab "${tab}" has no "${key}" column`);
    const at = new Map<string, number>(); // key -> row number; -1 = appended in this call
    for (let r = 2; r <= ws.rowCount; r++) {
      const k = ws.getRow(r).getCell(keyCol).text;
      if (k && !at.has(k)) at.set(k, r);
    }
    let added = 0, updated = 0;
    for (const obj of rows) {
      const k = String(obj[key] ?? '');
      if (!k) continue;
      const r = at.get(k);
      if (r === -1) continue; // same key twice in one call: the first one stands
      if (r !== undefined) {
        const row = ws.getRow(r);
        let diff = false;
        for (const h of headers) {
          const cell = row.getCell(col.get(h)!);
          if (keepIfSet.includes(h) && cell.text !== '') continue;
          const v = toCell(obj[h]);
          if (cell.text !== String(v)) { cell.value = v; diff = true; }
        }
        if (diff) updated++;
      } else {
        ws.addRow(lineOf(col, headers, (h) => obj[h]));
        at.set(k, -1);
        added++;
      }
    }
    return { added, updated };
  }

  /** One line at the bottom of the "Sync Log" tab. */
  log(headers: string[], values: unknown[]): void {
    const ws = this.tab('Sync Log');
    const col = this.header(ws, headers);
    ws.addRow(lineOf(col, headers, (h) => values[headers.indexOf(h)]));
  }

  /** Written to a temp file, then renamed: a stopped save never leaves half a copy. */
  async save(): Promise<void> {
    await mkdir(dirname(this.path), { recursive: true });
    const tmp = join(dirname(this.path), `.${basename(this.path)}.tmp`);
    await this.wb.xlsx.writeFile(tmp);
    await rename(tmp, this.path).catch(async (e) => { await rm(tmp, { force: true }); throw e; });
  }
}
