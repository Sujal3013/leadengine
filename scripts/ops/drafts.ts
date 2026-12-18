// First email + LinkedIn drafts for every lead of a run, written into the Google Sheet's lead rows.
//   node scripts/ops/drafts.ts --workbook=<run workbook.xlsx> --since=<ISO> [--no-sheet]
// Leads: the workbook's leads whose post was fetched since --since, and the LinkedIn job leads
// judged since then (output/jobs-leads.json). Drafts are kept in output/drafts.json by lead key,
// so a lead is never paid for twice. Only the draft columns are written to the sheet; the team's
// columns and Status stay. Nothing is sent to any lead.
import { readFile, writeFile } from 'node:fs/promises';
import { loadConfig } from '../../src/config.ts';
import { ClaudeLlm } from '../../src/discovery/llm.ts';
import { indexCandidates } from '../../src/enrichment/engine.ts';
import type { JobsState } from '../../src/jobs/rules.ts';
import { writeDrafts, type Drafts, type LeadContext } from '../../src/outreach/drafts.ts';
import { AGENCY_TAB, HIRING_TAB, JOB_BOARD_TAB, jobLeadKey, ONE_TAB_FROM, upsertTab } from '../../src/sheet/gsheet.ts';
import { HIRING_PRIORITY } from '../../src/storage/layout.ts';
import { leadView } from '../../src/storage/layout.ts';
import { XlsxStore } from '../../src/storage/xlsx.ts';

try { process.loadEnvFile('.env'); } catch { /* env vars only */ }
const arg = (k: string) => process.argv.find((a) => a.startsWith(`--${k}=`))?.slice(k.length + 3);
const workbook = arg('workbook');
const since = arg('since') ?? '1970-01-01';
if (!workbook) throw new Error('usage: --workbook=<xlsx> --since=<ISO> [--no-sheet]');
const CACHE = 'output/drafts.json';
const JOBS_TAB = 'Jobs - Freelance & Contract';
export const DRAFT_HEADERS = ['Email To', 'Email Subject', 'Email Draft', 'LinkedIn Note', 'LinkedIn DM'] as const;

const cfg = loadConfig();
const llm = new ClaudeLlm(process.env.ANTHROPIC_API_KEY);
const model = process.env.DRAFT_MODEL ?? cfg.discovery.plannerModel;
const cache: Record<string, Drafts> = await readFile(CACHE, 'utf8').then(JSON.parse).catch(() => ({}));

interface Item { key: string; tab: string; keyCol: 'Lead Key' | 'Job Key'; email: string; ctx: LeadContext; sheetKey?: string }
// Since 18 Dec 2026 job board, in-house and job leads are rows of the Leads tab (src/sheet/gsheet.ts
// ONE_TAB_FROM); the ones found before are in their old tabs.
const before = (at: string | undefined) => !!at && Date.parse(at) < Date.parse(ONE_TAB_FROM);
const items: Item[] = [];

// Post leads: the lead's qualifying post, fetched in this run.
const t = await new XlsxStore({ path: workbook }).load();
const idx = indexCandidates(t);
const runPosts = new Set(t.posts.filter((p) => p.fetched_at >= since && p.lead_id).map((p) => p.post_url));
for (const l of t.leads.filter((x) => runPosts.has(x.post_url ?? ''))) {
  const v = leadView(l, t, idx);
  const p = t.posts.find((x) => x.post_url === l.post_url);
  const tab = v.lead_type === 'agency_partnership' && v.priority !== '2 - Job board' && v.priority !== HIRING_PRIORITY ? AGENCY_TAB
    : !before(l.created_at) ? 'Leads' : v.priority === '2 - Job board' ? JOB_BOARD_TAB : v.priority === HIRING_PRIORITY ? HIRING_TAB : 'Leads';
  items.push({
    key: l.post_url || l.linkedin_url, tab, keyCol: 'Lead Key', email: String(v.emails ?? '').split(/[,\n]/)[0].trim(),
    ctx: { source: 'post', name: l.full_name ?? '', company: l.company, country: l.country, headline: p?.headline ?? null, leadType: (v.lead_type as string) ?? null, lookingFor: (v.looking_for as string) ?? null, need: p?.need ?? null, text: l.post_text ?? '' },
  });
}
// Job leads judged in this run.
const jobs: JobsState = await readFile('output/jobs-leads.json', 'utf8').then(JSON.parse).catch(() => ({ jobs: {} }));
for (const j of Object.values(jobs.jobs).filter((x) => x.verdict === 'keep' && x.row && x.at >= since)) {
  const r = j.row as Record<string, any>;
  items.push({
    key: j.id, ...(before(j.at) ? { tab: JOBS_TAB, keyCol: 'Job Key' as const } : { tab: 'Leads', keyCol: 'Lead Key' as const, sheetKey: jobLeadKey(r) }), email: String(r['Email (in job post)'] ?? '').split(',')[0].trim(),
    ctx: { source: 'job', name: j.raw?.jobPosterName ?? `the hiring team at ${r.Company}`, company: r.Company, country: r.Country, leadType: `freelance / contract job (${r.Engagement})`, lookingFor: null, need: r.Need, jobTitle: r['Job Title'], text: String(j.raw?.descriptionText ?? '') },
  });
}

// Write what is missing, four at a time.
let usd = 0;
let made = 0;
let next = 0;
const todo = items.filter((i) => !cache[i.key]);
await Promise.all(Array.from({ length: 4 }, async () => {
  while (next < todo.length) {
    const it = todo[next++];
    try {
      const r = await writeDrafts(llm, model, it.ctx);
      cache[it.key] = r.data;
      usd += r.usd;
      made++;
    } catch (e: any) {
      console.log(`  drafts failed for ${it.ctx.name}: ${String(e?.message ?? e).slice(0, 120)}`);
    }
  }
}));
await writeFile(CACHE, JSON.stringify(cache, null, 1));
console.log(`drafts: ${items.length} leads, ${made} written now, ${items.length - todo.length} from earlier | AI $${usd.toFixed(3)} (${model})`);

// Into the sheet: only the draft columns, by the row's key, the new-row highlight left alone.
const sheet = process.env.SHEET_WEBAPP_URL && process.env.SHEET_SECRET ? { url: process.env.SHEET_WEBAPP_URL, secret: process.env.SHEET_SECRET } : null;
if (sheet && !process.argv.includes('--no-sheet')) {
  const byTab = new Map<string, Item[]>();
  for (const it of items.filter((i) => cache[i.key])) byTab.set(it.tab, [...(byTab.get(it.tab) ?? []), it]);
  for (const [tab, list] of byTab) {
    const keyCol = list[0].keyCol;
    const rows = list.map((it) => {
      const d = cache[it.key];
      return { [keyCol]: it.sheetKey ?? it.key, 'Email To': it.email, 'Email Subject': d.email_subject, 'Email Draft': d.email_body, 'LinkedIn Note': d.linkedin_note, 'LinkedIn DM': d.linkedin_dm };
    });
    const r = await upsertTab(sheet, tab, keyCol, [keyCol, ...DRAFT_HEADERS], rows, [], false);
    console.log(`google sheet <- "${tab}": drafts on ${r.updated} rows${r.added ? `, ${r.added} rows were missing and were added` : ''}`);
  }
}
