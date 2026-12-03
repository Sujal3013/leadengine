// Local Excel workbook as the only storage. One .xlsx per search (see workbook.ts).
//
//   Leads        the business view: post link, content, country, emails, phones, name,
//                company, last post link. Newest post first. Rebuilt on every save.
//   Posts        every LinkedIn post discovery bought, kept or not, and why
//   Runs         one row appended per run: when, leads added, closed, spend
//   Inputs       the search this workbook belongs to, and the query plan made for it
//   Attempts     what each source did for each lead x field   (engine-owned)
//   Candidates   every email / phone any source returned       (engine-owned)
//   Spend        money actually spent                          (engine-owned)
//   Lead Data    every lead with its enrichment state           (engine-owned)
//
// The whole file is rewritten on every save (to a temp file, then renamed, so a
// crash never leaves half a workbook). A person's own columns and rows are kept.
import ExcelJS from 'exceljs';
import { access, mkdir, rename, rm } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { indexCandidates } from '../enrichment/engine.ts';
import { ENGINE_TABS, LEADS_VIEW, leadToVals, leadView, parse, valsToLead, type Col, type TabName } from './layout.ts';
import type { Plan } from '../discovery/planner.ts';
import { emptyTables, type AttemptRec, type CandRec, type LeadRec, type PostRec, type SpendRec, type Store, type Tables } from './store.ts';
import type { InputSpec } from './workbook.ts';
import { loadConfig } from '../config.ts';

/** Leads whose post is older than LEAD_MAX_AGE_DAYS: out of the daily list, never deleted. */
export const OLDER_LEADS = 'Older Leads';

const MAX_CELL = 32_000; // Excel's hard limit is 32,767 characters per cell

export interface RunRec {
  started_at: string;
  finished_at: string;
  leads_added: number;
  fields_closed: number;
  still_open: number;
  spend_usd: number;
  note: string;
}
const RUN_HEADERS = ['Started At', 'Finished At', 'Leads Added', 'Fields Closed', 'Still Open', 'Spend USD', 'Note'];

/** One row as it is in the file: header name -> value, including a person's own columns. */
type Raw = Map<string, unknown>;
interface Entry { rec: object | null; raw: Raw }

/** Plain value of an exceljs cell (hyperlinks, rich text, formulas, dates). */
function plain(v: unknown): unknown {
  if (v === null || v === undefined) return '';
  if (v instanceof Date) return v.toISOString();
  if (typeof v === 'object') {
    const o = v as any;
    if ('text' in o) return typeof o.text === 'string' ? o.text : plain(o.text);
    if ('richText' in o) return o.richText.map((r: any) => r.text).join('');
    if ('result' in o) return plain(o.result);
    if ('error' in o) return '';
    return String(v);
  }
  return v;
}

function toCell(v: unknown): unknown {
  if (v === null || v === undefined) return null;
  if (typeof v === 'number' || typeof v === 'boolean') return v;
  const s = String(v);
  return s === '' ? null : s.length > MAX_CELL ? s.slice(0, MAX_CELL) : s;
}

export class XlsxStore implements Store {
  readonly path: string;
  private spec: InputSpec | undefined;
  private headers = new Map<string, string[]>();
  private order = new Map<string, Entry[]>();
  private known = new WeakMap<object, Entry>();
  private runs: unknown[][] = [];
  private inputs: unknown[][] = [];
  private pendingRuns: RunRec[] = [];
  // The Leads view: its header as the person left it, and their own cells per row.
  private viewHeader: string[] = LEADS_VIEW.map((c) => c.h);
  private viewExtras = new Map<string, Raw>();
  /** The query plan for this search: made once, reused by every later run. */
  plan: Plan | null = null;

  constructor(opts: { path: string; spec?: InputSpec }) {
    this.path = opts.path;
    this.spec = opts.spec;
  }

  describe() { return `Excel ${this.path}`; }

  /** Excel keeps a "~$name.xlsx" file next to a workbook it has open. */
  async openInExcel(): Promise<boolean> {
    try {
      await access(join(dirname(this.path), `~$${basename(this.path)}`));
      return true;
    } catch {
      return false;
    }
  }

  logRun(r: RunRec): void {
    this.pendingRuns.push(r);
  }

  /** The Inputs tab as [label, value] rows, after load(). */
  get savedInputs(): [string, string][] {
    return this.inputs.slice(1).map((r) => [String(r[0] ?? ''), String(r[1] ?? '')]);
  }

  get runCount(): number {
    return this.runs.length;
  }

  async load(): Promise<Tables> {
    const t: Tables = emptyTables();
    this.order = new Map();
    this.known = new WeakMap();
    const wb = new ExcelJS.Workbook();
    const exists = await access(this.path).then(() => true, () => false);
    if (exists) {
      try {
        await wb.xlsx.readFile(this.path);
      } catch (e: any) {
        throw new Error(`Cannot read ${this.path}: ${e?.message ?? e}`);
      }
    }

    for (const tab of ENGINE_TABS) {
      const ws = exists ? sheetFor(wb, tab.name) : undefined;
      const header: string[] = [];
      const entries: Entry[] = [];
      if (ws) {
        ws.getRow(1).eachCell({ includeEmpty: true }, (cell, col) => { header[col - 1] = String(plain(cell.value) ?? '').trim(); });
        ws.eachRow({ includeEmpty: false }, (row, n) => {
          if (n === 1) return;
          const raw: Raw = new Map();
          row.eachCell({ includeEmpty: false }, (cell, col) => {
            const h = header[col - 1];
            const v = plain(cell.value);
            if (h && v !== '') raw.set(h, v);
          });
          if (raw.size === 0) return;
          entries.push({ rec: this.toRecord(tab.name, tab.cols, raw, t), raw });
        });
      }
      for (const col of tab.cols) if (!header.includes(col.h)) header.push(col.h); // ours go at the end
      this.headers.set(tab.name, header.map((h, i) => h || `Column ${i + 1}`));
      this.order.set(tab.name, entries);
      for (const e of entries) if (e.rec) this.known.set(e.rec, e);
    }

    this.loadView(exists ? wb.getWorksheet('Leads') : undefined);
    // A person's own columns on a lead that has since moved to "Older Leads" are kept too.
    if (exists) this.loadExtras(wb.getWorksheet(OLDER_LEADS));
    this.runs = exists ? sheetRows(wb.getWorksheet('Runs')).slice(1) : [];
    this.inputs = exists ? sheetRows(wb.getWorksheet('Inputs')) : [];
    this.plan = parsePlan(this.inputs);
    return t;
  }

  /** Remember the person's own columns in the Leads view, keyed by post link. */
  private loadView(ws: ExcelJS.Worksheet | undefined): void {
    this.viewHeader = LEADS_VIEW.map((c) => c.h);
    this.viewExtras = new Map();
    if (!ws || isLegacyLeads(ws)) return;
    const header: string[] = [];
    ws.getRow(1).eachCell({ includeEmpty: true }, (cell, col) => { header[col - 1] = String(plain(cell.value) ?? '').trim(); });
    const ours = new Set(LEADS_VIEW.map((c) => c.h));
    this.viewHeader = [...header.filter(Boolean), ...LEADS_VIEW.map((c) => c.h).filter((h) => !header.includes(h))];
    this.loadExtras(ws);
  }

  /** The person's own cells in a lead view tab, keyed by post link + name + company. */
  private loadExtras(ws: ExcelJS.Worksheet | undefined): void {
    if (!ws || isLegacyLeads(ws)) return;
    const header: string[] = [];
    ws.getRow(1).eachCell({ includeEmpty: true }, (cell, col) => { header[col - 1] = String(plain(cell.value) ?? '').trim(); });
    const ours = new Set(LEADS_VIEW.map((c) => c.h));
    for (const h of header) if (h && !ours.has(h) && !this.viewHeader.includes(h)) this.viewHeader.push(h);
    ws.eachRow({ includeEmpty: false }, (row, n) => {
      if (n === 1) return;
      const raw: Raw = new Map();
      row.eachCell({ includeEmpty: false }, (cell, col) => { if (header[col - 1]) raw.set(header[col - 1], plain(cell.value)); });
      const extras: Raw = new Map([...raw].filter(([h]) => !ours.has(h)));
      if (extras.size) this.viewExtras.set(viewKey(raw.get('LinkedIn Post Link'), raw.get('Name'), raw.get('Company Name')), extras);
    });
  }

  /**
   * The lead views: "Leads" holds the leads whose post is at most LEAD_MAX_AGE_DAYS old (and
   * hand-pasted ones), buyers first, then job boards, newest first; "Older Leads" holds the
   * rest, so nothing is lost when a lead ages out. The person's own columns are kept on both.
   */
  private writeViews(fresh: ExcelJS.Worksheet, older: ExcelJS.Worksheet, t: Tables, idx: ReturnType<typeof indexCandidates>): void {
    const dup = new Set(t.fields.filter((f) => f.state === 'duplicate').map((f) => f.lead_id));
    const now = new Date();
    const maxAge = loadConfig().discovery.leadMaxAgeDays;
    const rows = t.leads.filter((l) => !dup.has(l.id)).map((l) => ({ l, v: leadView(l, t, idx, now) }))
      .sort((a, b) => String(a.v.priority || '1').localeCompare(String(b.v.priority || '1'))
        || String(b.l.posted_at ?? '').localeCompare(String(a.l.posted_at ?? '')) || b.l.id - a.l.id);
    const isFresh = (v: Record<string, unknown>) => maxAge <= 0 || v.age_days === null || (v.age_days as number) <= maxAge;
    this.writeView(fresh, rows.filter((r) => isFresh(r.v)).map((r) => r.v));
    this.writeView(older, rows.filter((r) => !isFresh(r.v)).map((r) => r.v));
  }

  private writeView(ws: ExcelJS.Worksheet, views: Record<string, unknown>[]): void {
    ws.columns = this.viewHeader.map((h) => ({ header: h, key: h, width: LEADS_VIEW.find((c) => c.h === h)?.width ?? 14 }));
    for (const vals of views) {
      const raw: Raw = new Map(this.viewExtras.get(viewKey(vals.post_url, vals.name, vals.company)) ?? []);
      for (const col of LEADS_VIEW) raw.set(col.h, toCell(vals[col.k]));
      ws.addRow(this.viewHeader.map((h) => toCell(raw.get(h))));
    }
    styleHeader(ws, this.viewHeader.length);
    ws.getColumn(this.viewHeader.indexOf('Content') + 1).alignment = { wrapText: true, vertical: 'top' };
    linkify(ws, this.viewHeader);
  }

  private toRecord(tab: TabName, cols: Col[], raw: Raw, t: Tables): object | null {
    const o: Record<string, any> = {};
    for (const col of cols) o[col.k] = parse(raw.get(col.h), col.t);
    if (tab === 'Lead Data') {
      if (!o.linkedin_url) return null; // a notes row, not a lead: kept as it is
      const { lead, fields } = valsToLead(o);
      t.leads.push(lead);
      t.fields.push(...fields);
      return lead;
    }
    if (tab === 'Attempts') t.attempts.push(o as AttemptRec);
    if (tab === 'Candidates') t.candidates.push(o as CandRec);
    if (tab === 'Spend') t.spend.push(o as SpendRec);
    if (tab === 'Posts') t.posts.push(o as PostRec);
    return o;
  }

  async save(t: Tables): Promise<void> {
    if (await this.openInExcel()) {
      throw new Error(`${basename(this.path)} is open in Excel. Close it and run again (saving now would overwrite what you have open).`);
    }
    const idx = indexCandidates(t);
    const lists: [TabName, object[], (r: any) => Record<string, unknown>][] = [
      ['Lead Data', t.leads, (l: LeadRec) => leadToVals(l, t)],
      ['Attempts', t.attempts, (a) => a],
      ['Candidates', t.candidates, (cr) => cr],
      ['Spend', t.spend, (s) => s],
      ['Posts', t.posts, (p) => p],
    ];

    const wb = new ExcelJS.Workbook();
    wb.creator = 'leadengine';
    const sheets = new Map<string, ExcelJS.Worksheet>();
    // Tab order in the file: what a person reads first.
    for (const name of ['Leads', OLDER_LEADS, 'Posts', 'Runs', 'Inputs', 'Lead Data', 'Attempts', 'Candidates', 'Spend']) {
      sheets.set(name, wb.addWorksheet(name, { views: [{ state: 'frozen', ySplit: 1 }] }));
    }

    for (const [tab, recs, toVals] of lists) {
      const cols = ENGINE_TABS.find((x) => x.name === tab)!.cols;
      const header = this.headers.get(tab)!;
      const entries = this.order.get(tab)!;
      // Records created this run go after the rows already in the file.
      for (const rec of recs) {
        if (!this.known.has(rec)) {
          const e: Entry = { rec, raw: new Map() };
          entries.push(e);
          this.known.set(rec, e);
        }
      }
      // Posts read newest first.
      if (tab === 'Posts') entries.sort((a, b) => String((b.rec as PostRec | null)?.posted_at ?? '').localeCompare(String((a.rec as PostRec | null)?.posted_at ?? '')));
      const live = new Set<object>(recs);
      const ws = sheets.get(tab)!;
      ws.columns = header.map((h) => ({ header: h, key: h, width: cols.find((c) => c.h === h)?.width ?? 14 }));
      for (const e of entries) {
        if (e.rec && !live.has(e.rec)) continue; // dropped by the engine
        if (e.rec) {
          const vals = toVals(e.rec);
          for (const col of cols) e.raw.set(col.h, toCell(vals[col.k]));
        }
        ws.addRow(header.map((h) => toCell(e.raw.get(h))));
      }
      styleHeader(ws, header.length);
      linkify(ws, header);
    }

    this.writeViews(sheets.get('Leads')!, sheets.get(OLDER_LEADS)!, t, idx);

    const runs = sheets.get('Runs')!;
    runs.columns = RUN_HEADERS.map((h) => ({ header: h, key: h, width: h.endsWith('At') ? 22 : 13 }));
    for (const r of [...this.runs, ...this.pendingRuns.map(runRow)]) runs.addRow(r);
    styleHeader(runs, RUN_HEADERS.length);

    const inputs = sheets.get('Inputs')!;
    inputs.columns = [{ header: 'Input', key: 'k', width: 14 }, { header: 'Value', key: 'v', width: 60 }];
    const kept = this.spec ? specRows(this.spec) : this.inputs.slice(1).filter((r) => !String(r[0] ?? '').startsWith('Plan '));
    const inputRows = [...kept, ...planRows(this.plan)];
    for (const r of inputRows) inputs.addRow(r);
    styleHeader(inputs, 2);

    await mkdir(dirname(this.path), { recursive: true });
    const tmp = join(dirname(this.path), `.${basename(this.path)}.tmp`);
    await wb.xlsx.writeFile(tmp);
    await rename(tmp, this.path).catch(async (e) => { await rm(tmp, { force: true }); throw e; });
    this.runs.push(...this.pendingRuns.map(runRow));
    this.pendingRuns = [];
  }
}

const viewKey = (post: unknown, name: unknown, company: unknown) => (post ? String(post) : `${name ?? ''}|${company ?? ''}`);

/** Workbooks made before the Leads view kept every lead column in "Leads". */
function isLegacyLeads(ws: ExcelJS.Worksheet): boolean {
  const first = ws.getRow(1).values as unknown[];
  return first.some((v) => plain(v) === 'Lead ID');
}

function sheetFor(wb: ExcelJS.Workbook, name: string): ExcelJS.Worksheet | undefined {
  const ws = wb.getWorksheet(name);
  if (ws || name !== 'Lead Data') return ws;
  const legacy = wb.getWorksheet('Leads');
  return legacy && isLegacyLeads(legacy) ? legacy : undefined;
}

function sheetRows(ws: ExcelJS.Worksheet | undefined): unknown[][] {
  const out: unknown[][] = [];
  ws?.eachRow({ includeEmpty: false }, (row) => {
    const vals: unknown[] = [];
    row.eachCell({ includeEmpty: true }, (cell, col) => { vals[col - 1] = plain(cell.value); });
    out.push(vals);
  });
  return out;
}

const runRow = (r: RunRec) => [r.started_at, r.finished_at, r.leads_added, r.fields_closed, r.still_open, Number(r.spend_usd.toFixed(4)), r.note];

function specRows(s: InputSpec): unknown[][] {
  return [
    ['Service', s.service ?? ''],
    ['Keywords', (s.keywords ?? []).join(', ')],
    ['Locations', (s.locations ?? []).join(', ')],
    ...(s.exclude_locations?.length ? [['Excluded Locations', s.exclude_locations.join(', ')]] : []),
  ];
}

function styleHeader(ws: ExcelJS.Worksheet, n: number): void {
  const row = ws.getRow(1);
  row.font = { bold: true };
  row.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE8EEF7' } };
  if (n > 0) ws.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: n } };
}

/** Clickable LinkedIn and WhatsApp links. Reading them back yields the plain text. */
function linkify(ws: ExcelJS.Worksheet, header: string[]): void {
  for (const h of ['LinkedIn Post Link', 'Last LinkedIn Post Link', 'LinkedIn URL', 'Post URL', 'Last Post URL', 'Author URL']) {
    const col = header.indexOf(h) + 1;
    if (col === 0) continue;
    ws.getColumn(col).eachCell((cell, rowNo) => {
      const v = cell.value;
      if (rowNo > 1 && typeof v === 'string' && /^https?:\/\//.test(v)) {
        cell.value = { text: v, hyperlink: v };
        cell.font = { color: { argb: 'FF1F5FBF' }, underline: true };
      }
    });
  }
}

// The plan lives in the Inputs tab as readable rows, one per query / target / negative term.
function planRows(p: Plan | null): unknown[][] {
  if (!p) return [];
  return [
    ...p.queries.map((q) => ['Plan Query', q]),
    ...p.terms.map((t) => ['Plan Term', t]),
    ...(p.roles ?? []).map((r) => ['Plan Role', r]),
    ...(p.pains ?? []).map((x) => ['Plan Pain', x]),
    ...p.targets.map((t) => ['Plan Target', t.city ? `${t.country} / ${t.city}` : t.country]),
    ...p.negatives.map((n) => ['Plan Negative', n]),
    ['Plan Made At', p.made_at],
  ];
}

function parsePlan(rows: unknown[][]): Plan | null {
  const get = (label: string) => rows.filter((r) => r[0] === label).map((r) => String(r[1] ?? '').trim()).filter(Boolean);
  const queries = get('Plan Query');
  if (queries.length === 0) return null;
  return {
    queries,
    terms: get('Plan Term'),
    roles: get('Plan Role'),
    pains: get('Plan Pain'),
    negatives: get('Plan Negative'),
    targets: get('Plan Target').map((s) => {
      const [country, city] = s.split('/').map((x) => x.trim());
      return { country: country.toUpperCase(), city: city || null };
    }),
    made_at: get('Plan Made At')[0] ?? '',
  };
}
