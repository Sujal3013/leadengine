// node src/cli.ts <command>
//   run <input.json> [--once]          find buyers on LinkedIn for the input's search, add them
//                                      (and the input's own leads) to its workbook, enrich them
//        --no-discover                 skip the LinkedIn search; enrich the given leads only
//        --replan                      make a fresh query plan instead of reusing the saved one
//        --rejudge                     judge again the stored posts that were dropped (AI cost only)
//        --rejudge-only                the same, and search nothing new (no Apify cost)
//        --no-fetch                    search nothing new; only finish posts waiting for their
//                                      author's profile (needs_profile)
//        --no-enrich                   find and judge posts only: no email / phone lookups (no BetterContact / FullEnrich cost)
//        --no-sync                     do not write the database / Google Sheet at the end (scripts/ops/run.sh syncs once, after the jobs step)
//   status <input.json | file.xlsx>    counts per field and state, spend
//   show <input.json | file.xlsx> <id> best email + phone for one lead, and what was tried
//   list                               every workbook in output/ and the search it belongs to
//   sheet-setup                        make the Google Sheet script (output/sheet-webapp.gs) + its secret
//   sync [input.json | file.xlsx]      every workbook (or one) and the job leads to the Sheet's local copy
//                                      (output/google-sheet-copy.xlsx, always), the database (DATABASE_URL)
//                                      and the Google Sheet; `run` does this itself
//        --full                        send every Sheet row again, not only new / changed ones
//        --no-db | --no-sheet          leave one of the two out (the local copy is always written)
//        --no-jobs                     no job rows to the Google Sheet (the Mac's job history was never
//                                      recorded as sent: a full sync there would add ~4,000 old rows)
//   db-setup                           create / update the database's leads table and say how many rows it has
//
// Same service + keywords + locations -> same workbook (appended). New ones -> new workbook.
import { randomBytes } from 'node:crypto';
import { appendFile, chmod, mkdir, open, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { buildEngine } from './enrichment/build.ts';
import { loadConfig } from './config.ts';
import { apifyFetcher, apifyLatestPosts, apifyProfiles, sandhiveFetcher } from './discovery/apify.ts';
import { RunBudget } from './shared/budget.ts';
import { discover } from './discovery/discover.ts';
import { ClaudeLlm } from './discovery/llm.ts';
import { openMemory } from './discovery/memory.ts';
import { addLead, indexCandidates, nextDueAt, tick } from './enrichment/engine.ts';
import { jobLeadRows, PgLeadsDb, postLeadRows, syncLeadsDb, type LeadRow } from './db/leads-db.ts';
import { marksToSend, type JobsState } from './jobs/rules.ts';
import { SHEET_COPY, SheetCopy } from './sheet/copy.ts';
import { AGENCY_TAB, type SyncResult, headersOf, JOB_KEEP, JOB_KEY, JOBS_FILTERED_TAB, JOBS_TAB, jobRows, jobsInLeads, jobTabs, LEAD_HEADERS, leadHeaders, leadTabs, LEAD_KEEP, POST_HEADERS, POST_KEEP, searchLabel, SENT_FILE, SentLog, stamp, syncJobs, syncWorkbook, workbookRows, type SheetConfig } from './sheet/gsheet.ts';
import { leadViews } from './enrichment/report.ts';
import type { DiscoverReport } from './discovery/discover.ts';
import { leadView } from './storage/layout.ts';
import { addToReport, spendSince } from './shared/run-report.ts';
import type { Tables } from './storage/store.ts';
import { resolveWorkbook, validateSpec, type InputSpec } from './storage/workbook.ts';
import { XlsxStore } from './storage/xlsx.ts';

try { process.loadEnvFile('.env'); } catch { /* no .env: env vars only */ }

const OUTPUT = process.env.OUTPUT_DIR ?? 'output';
const args = process.argv.slice(2);
const cmd = args[0];
const flags = new Set(args.filter((a) => a.startsWith('--')));
const [arg1, arg2] = args.slice(1).filter((a) => !a.startsWith('--'));

async function readSpec(path: string): Promise<InputSpec> {
  const spec = JSON.parse(await readFile(path, 'utf8')) as InputSpec;
  validateSpec(spec);
  return spec;
}

/** An .xlsx path is used as is; an input file is mapped to its workbook. */
async function target(arg: string | undefined): Promise<string> {
  if (!arg) throw new Error('give an input .json or a workbook .xlsx');
  if (arg.endsWith('.xlsx')) return arg;
  const { path, isNew } = await resolveWorkbook(OUTPUT, await readSpec(arg));
  if (isNew) throw new Error(`no workbook yet for ${arg}: run it first (node src/cli.ts run ${arg})`);
  return path;
}

/** One run per workbook at a time: two writers would overwrite each other. */
async function lock(path: string): Promise<() => Promise<void>> {
  const file = `${path}.lock`;
  for (let i = 0; i < 2; i++) {
    try {
      const h = await open(file, 'wx');
      await h.writeFile(String(process.pid));
      await h.close();
      const release = () => rm(file, { force: true });
      process.once('SIGINT', async () => { await release(); console.log('\nstopped; run again to continue where it left off'); process.exit(130); });
      return release;
    } catch (e: any) {
      if (e?.code !== 'EEXIST') throw e;
      const age = Date.now() - (await stat(file)).mtimeMs;
      if (age < 6 * 3_600_000) throw new Error(`another run is using ${path} (lock ${file}). Wait for it, or delete the lock if no run is going.`);
      await rm(file, { force: true }); // stale lock from a crashed run
    }
  }
  throw new Error(`cannot lock ${path}`);
}

function sheetConfig(): SheetConfig | null {
  const { SHEET_WEBAPP_URL: url, SHEET_SECRET: secret } = process.env;
  return url && secret ? { url, secret } : null;
}

async function workbooks(): Promise<string[]> {
  try {
    // The Sheet's local copy is not a search workbook.
    return (await readdir(OUTPUT)).filter((f) => f.endsWith('.xlsx') && f !== SHEET_COPY && !f.startsWith('~$') && !f.startsWith('.')).sort().map((f) => join(OUTPUT, f));
  } catch { return []; }
}

// LinkedIn job leads live next to the workbooks, written by src/jobs/run.ts.
const JOBS_STATE = 'output/jobs-leads.json';
const readJobs = (): Promise<JobsState> => readFile(JOBS_STATE, 'utf8').then(JSON.parse).catch(() => ({ jobs: {} }));
const label = (store: XlsxStore, path: string) => searchLabel(store.savedInputs, path.split('/').pop()!.replace(/\.xlsx$/, ''));

/** Push workbooks and job leads to the Google Sheet and say where the new rows are. Only new / changed rows go, unless `full`. */
async function syncSheet(cfg: SheetConfig, paths: string[], full = false, jobs = true) {
  const sent = await SentLog.load(join(OUTPUT, SENT_FILE), full);
  const out: { workbooks: (SyncResult & { search: string })[]; jobs: { keeps: number; filtered: number } | null } = { workbooks: [], jobs: null };
  for (const [i, path] of paths.entries()) {
    const store = new XlsxStore({ path });
    const t = await store.load();
    const search = label(store, path);
    const r = await syncWorkbook(cfg, t, search, { first: i === 0, sent });
    out.workbooks.push({ search, ...r });
    const tabs = Object.entries(r.tabs).map(([tab, x]) => ` | ${tab} ${x.added} new (rows ${x.rows})`).join('');
    console.log(`google sheet <- ${search}: Leads ${r.newLeads} new${r.leadRows ? ` (rows ${r.leadRows})` : ''}, ${r.updatedLeads} updated${tabs} | Posts ${r.newPosts} new${r.postRows ? ` (rows ${r.postRows})` : ''}`);
  }
  // Job rows go here too (not only from the jobs step), so the ones a failed Sheet call left out arrive now.
  if (jobs) {
    out.jobs = await syncJobs(cfg, await readJobs(), sent);
    console.log(`google sheet <- jobs: job leads ${out.jobs.keeps} new (Leads), "${JOBS_FILTERED_TAB}" ${out.jobs.filtered} new`);
  } else console.log('google sheet: job rows left out (--no-jobs)');
  console.log('google sheet: new rows are at the bottom of each tab, highlighted yellow; the "Sync Log" tab lists the row numbers of every sync');
  return out;
}

/** An error for the public run report: no URLs (the Sheet's web app, the database host) and no email addresses. */
const publicError = (e: any) => String(e?.message ?? e).replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, '<url>').replace(/\S+@\S+/g, '<email>').slice(0, 300);

/**
 * The posts step for the run report: the funnel, each phrase's posts and leads, the new leads
 * without who they are (kind, tier, country, age, whether a contact was found) and the money.
 */
function postsReport(t: Tables, started: Date, r: DiscoverReport | null, error: string, window: string) {
  const since = started.toISOString();
  const phrases = new Map<string, { posts: number; leads: number }>();
  for (const p of t.posts) {
    if (String(p.fetched_at) < since) continue;
    const q = String(p.query ?? '').replace(/"/g, '');
    const x = phrases.get(q) ?? { posts: 0, leads: 0 };
    x.posts++;
    if (p.lead_id) x.leads++;
    phrases.set(q, x);
  }
  const idx = indexCandidates(t);
  const leads = t.leads.filter((l) => String(l.created_at) >= since).map((l) => {
    const v = leadView(l, t, idx, new Date());
    return {
      priority: v.priority ?? '', lead_type: v.lead_type ?? '', tier: v.tier ?? '', country: v.country ?? '',
      looking_for: v.looking_for ?? '', intent: v.intent_points ?? null, age_days: v.age_days ?? null,
      email: Boolean(v.emails), phone: Boolean(v.phones),
    };
  });
  return {
    window, error: error || undefined,
    queries: r?.queries ?? 0, fetched: r?.fetched ?? 0, fresh: r?.fresh ?? 0, kept: r?.kept ?? 0, note: r?.note || undefined,
    verdicts: r?.verdicts ?? {}, learned: r?.learned ?? [],
    phrases: [...phrases].map(([q, x]) => ({ q, ...x })).sort((a, b) => b.leads - a.leads || b.posts - a.posts),
    leads, spend: spendSince(t.spend, started),
  };
}

const COPY_LOG = ['Synced At', 'New Leads', 'New Posts', 'New Job Leads', 'New Filtered Jobs', 'Updated Rows', 'Workbooks'];

/**
 * Every row of every workbook and every job into output/google-sheet-copy.xlsx (src/sheet/copy.ts):
 * the same tabs as the Google Sheet, filled whatever happens to the Google call.
 */
async function syncCopy(paths: string[]) {
  const now = new Date();
  const copy = await SheetCopy.open(join(OUTPUT, SHEET_COPY));
  const n = { leads: 0, posts: 0, jobs: 0, filtered: 0, updated: 0 };
  const put = (tab: string, key: string, headers: string[], rows: Record<string, unknown>[], keep: string[]) => {
    const r = copy.upsert(tab, key, headers, rows, keep);
    n.updated += r.updated;
    return r.added;
  };
  // The rows each old tab had before this sync (read once: asked for every row).
  const had = new Map<string, Set<string>>();
  const keysOf = (tab: string, key: string) => {
    let s = had.get(tab);
    if (!s) had.set(tab, s = new Set(copy.keys(tab, key)));
    return s;
  };
  for (const path of paths) {
    const store = new XlsxStore({ path });
    const w = workbookRows(await store.load(), label(store, path), now, 'found');
    // As in the Google Sheet: job board and in-house rows found since 18 Dec 2026 go to Leads,
    // the older ones stay in their tabs (ONE_TAB_FROM).
    const tabs = leadTabs(w, (tab, k) => keysOf(tab, 'Lead Key').has(k));
    n.leads += put('Leads', 'Lead Key', LEAD_HEADERS, tabs.leads, LEAD_KEEP);
    n.leads += put(AGENCY_TAB, 'Lead Key', LEAD_HEADERS, w.agency, LEAD_KEEP);
    for (const [tab, rows] of tabs.old) n.leads += put(tab, 'Lead Key', LEAD_HEADERS, rows, LEAD_KEEP);
    n.posts += put('Posts', 'Post URL', POST_HEADERS, w.posts, POST_KEEP);
  }
  const state = await readJobs();
  const j = jobRows(state);
  const jt = jobTabs(state, j.keeps, (k) => keysOf(JOBS_TAB, JOB_KEY).has(k), now);
  n.jobs += put(JOBS_TAB, JOB_KEY, headersOf(jt.old), jt.old, JOB_KEEP);
  n.jobs += put('Leads', 'Lead Key', leadHeaders(jt.leads), jt.leads, LEAD_KEEP);
  n.filtered += put(JOBS_FILTERED_TAB, JOB_KEY, headersOf(j.filtered), j.filtered, JOB_KEEP);
  // Job leads a later re-check dropped stay, marked, as in the Google Sheet: "Fit" in their old
  // tab, "Tier" in Leads.
  const marks = marksToSend(copy.keys(JOBS_TAB, JOB_KEY), state.jobs).map((m) => ({ [JOB_KEY]: m.id, Fit: m.fit }));
  put(JOBS_TAB, JOB_KEY, [JOB_KEY, 'Fit'], marks, []);
  const leadKeys = new Set(copy.keys('Leads', 'Lead Key'));
  const inLeads = jobsInLeads(state, (k) => leadKeys.has(k));
  const leadMarks = marksToSend(inLeads.keys(), state.jobs).map((m) => ({ 'Lead Key': inLeads.get(m.id), Tier: m.fit }));
  put('Leads', 'Lead Key', ['Lead Key', 'Tier'], leadMarks, []);
  copy.log(COPY_LOG, [stamp(now), n.leads, n.posts, n.jobs, n.filtered, n.updated, paths.length]);
  await copy.save();
  console.log(`sheet copy <- ${copy.path}: ${n.leads} new leads, ${n.posts} new posts, ${n.jobs} new job leads, ${n.filtered} new filtered jobs, ${n.updated} rows updated`);
  return n;
}

/** Every lead of the given workbooks plus the LinkedIn job leads, into the database's leads table. */
async function syncDb(url: string, paths: string[]) {
  const rows: LeadRow[] = [];
  for (const path of paths) {
    const store = new XlsxStore({ path });
    const t = await store.load();
    rows.push(...postLeadRows(t, searchLabel(store.savedInputs, path.split('/').pop()!.replace(/\.xlsx$/, ''))));
  }
  rows.push(...jobLeadRows(await readJobs()));
  const db = await PgLeadsDb.connect(url);
  try {
    const r = await syncLeadsDb(db, rows);
    console.log(`database <- leads: ${r.added} new, ${r.updated} updated, ${r.total} leads in this sync`);
    return r;
  } finally {
    await db.close();
  }
}

/**
 * After a run: the Sheet's local copy first (no network, so the rows are safe whatever follows),
 * then the database (the leads' home on the server), then the Google Sheet. Each failure is
 * reported and the others still run. Any failure makes the command fail (exit 1), so run.sh tries
 * the sync again after 15 min (free: nothing is bought) and alerts when that fails too. Until
 * 13 Dec 2026 a Sheet failure did not count, and a wrong secret would have left the Sheet
 * silently stale while every run showed green.
 */
async function publish(paths: string[], opts: { db?: boolean; sheet?: boolean; full?: boolean; jobs?: boolean } = {}): Promise<void> {
  // What each target received, for the run report ("off" = not set up, error = failed).
  const rep: Record<string, unknown> = { copy: 'off', database: 'off', sheet: 'off' };
  try { rep.copy = await syncCopy(paths); } catch (err: any) {
    console.error(`sheet copy failed: ${err?.message ?? err}`);
    rep.copy = { error: publicError(err) };
    process.exitCode = 1;
  }
  const url = process.env.DATABASE_URL;
  if (opts.db !== false && url) {
    try { rep.database = await syncDb(url, paths); } catch (err: any) {
      console.error(`database sync failed: ${err?.message ?? err}. The Excel files are saved; run "node src/cli.ts sync" to retry.`);
      rep.database = { error: publicError(err) };
      process.exitCode = 1;
    }
  }
  const sheet = sheetConfig();
  if (opts.sheet !== false && sheet) {
    try { rep.sheet = await syncSheet(sheet, paths, opts.full, opts.jobs !== false); } catch (err: any) {
      console.error(`${err?.message ?? err}. Every row is in ${join(OUTPUT, SHEET_COPY)}; the next "node src/cli.ts sync" sends what the Sheet is missing.`);
      rep.sheet = { error: publicError(err) };
      process.exitCode = 1;
    }
  }
  await addToReport('sync', rep);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const hhmm = (t: number) => new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

async function main(): Promise<void> {
  switch (cmd) {
    case 'run': {
      if (!arg1) throw new Error('usage: run <input.json> [--once]');
      const spec = await readSpec(arg1);
      const { path, isNew } = await resolveWorkbook(OUTPUT, spec);
      const store = new XlsxStore({ path, spec });
      if (await store.openInExcel()) throw new Error(`${path} is open in Excel. Close it first.`);
      await mkdir(OUTPUT, { recursive: true });
      const release = await lock(path);
      const started = new Date();
      try {
        console.log(`${isNew ? 'new workbook' : 'appending to'}: ${path}`);
        const t = await store.load();
        const before = t.leads.length;
        for (const l of spec.leads ?? []) addLead(t, l, started);
        let added = t.leads.length - before;
        // For the run report (scripts/ops/run-summary.ts): what the search did, or why it did not.
        let found: DiscoverReport | null = null;
        let searchError = '';
        await store.save(t);
        console.log(`leads: ${added} new, ${before} already in the workbook${(spec.leads?.length ?? 0) - added > 0 ? `, ${(spec.leads?.length ?? 0) - added} skipped as duplicates` : ''}`);

        // Discovery: search LinkedIn for buyers of the input's service in its locations.
        const env = process.env;
        const wantsSearch = Boolean(spec.service || spec.keywords?.length);
        if (flags.has('--no-discover') || !wantsSearch) {
          if (wantsSearch) console.log('discovery: skipped (--no-discover)');
        } else if (!env.APIFY_TOKEN || !env.ANTHROPIC_API_KEY) {
          console.warn('discovery: skipped, needs APIFY_TOKEN and ANTHROPIC_API_KEY in .env');
          process.exitCode = 3; // nothing was searched: the server's run.sh must report a failed run
        } else {
          const cfg = loadConfig();
          console.log('discovery: searching LinkedIn ...');
          try {
            const r = await discover({
              store, spec, cfg, llm: new ClaudeLlm(env.ANTHROPIC_API_KEY), now: () => new Date(), replan: flags.has('--replan'), rejudge: flags.has('--rejudge') || flags.has('--rejudge-only'), fetch: !flags.has('--rejudge-only') && !flags.has('--no-fetch'),
              fetchPosts: apifyFetcher({ token: env.APIFY_TOKEN, maxPosts: cfg.discovery.maxPostsPerQuery, postedLimit: cfg.discovery.postedLimit, profileMode: cfg.discovery.profileMode }),
              fetchLatestPosts: apifyLatestPosts({ token: env.APIFY_TOKEN }),
              fetchProfiles: apifyProfiles({ token: env.APIFY_TOKEN }),
              budget: RunBudget.fromEnv(),
              memory: await openMemory(path.replace(/\.xlsx$/, '.memory.json')),
              fetchIndexPosts: sandhiveFetcher({ token: env.APIFY_TOKEN, postedLimit: cfg.discovery.postedLimit, maxPosts: cfg.discovery.indexMaxPosts }),
              log: (m) => console.log(`  ${m}`),
            });
            added += r.kept;
            found = r;
            const v = Object.entries(r.verdicts).map(([k, n]) => `${k} ${n}`).join(', ');
            console.log(`discovery: ${r.queries} queries, ${r.fetched} posts (${r.fresh} new), ${r.kept} new leads, $${r.usd.toFixed(3)}${v ? ` | ${v}` : ''}`);
          } catch (err: any) {
            // Whatever was bought before the failure is already saved; the leads that are
            // in the workbook still get enriched. The run still ends with exit 3, so the server's
            // run.sh reports the run as failed (its 12 hours may need a catch-up run).
            console.error(`discovery failed: ${err?.message ?? err}. Continuing with enrichment.`);
            searchError = publicError(err);
            process.exitCode = 3;
          }
        }

        const e = buildEngine(store);
        if (!e.cfg.enrichPaid) console.log('enrichment: free sources only (ENRICH_PAID=off)');
        else if (e.paid.length === 0) console.warn('no paid source configured (BETTERCONTACT_API_KEY / FULLENRICH_API_KEY): free sources only');
        else console.log(`enrichment: paid lookups only for tiers ${e.cfg.enrichPaidTiers.join(', ')} (ENRICH_PAID_TIERS)`);
        if (!e.validator && e.cfg.enrichPaid) console.warn('no Twilio keys: phone line type falls back to libphonenumber');

        // Paid providers answer asynchronously (results polled at +2, +15, +60 min), so a
        // run keeps going until every lead is closed. --once does a single pass instead.
        const deadline = started.getTime() + e.cfg.leadTimeBudgetMs + 10 * 60_000;
        let closed = 0;
        if (flags.has('--no-enrich')) console.log('enrichment: skipped (--no-enrich); run again without it to find emails and phones');
        while (!flags.has('--no-enrich')) {
          const r = await tick(e);
          closed += r.closed;
          console.log(`pass done: ${r.closed} fields closed, ${r.open} still open`);
          if (r.open === 0 || flags.has('--once')) break;
          const due = nextDueAt(await store.load()) ?? Date.now() + 60_000;
          if (due > deadline) { console.log('the rest is due after this run\'s time limit: run again later to continue'); break; }
          const wait = Math.max(5_000, due - Date.now());
          console.log(`waiting for provider results: next check ${hhmm(Date.now() + wait)} (Ctrl+C is safe; run again to resume)`);
          await sleep(wait);
        }

        const end = await store.load();
        const spend = end.spend.filter((s) => Date.parse(s.at) >= started.getTime()).reduce((a, s) => a + s.usd, 0);
        const open = end.fields.filter((f) => f.state === 'pending').length;
        store.logRun({
          started_at: started.toISOString(), finished_at: new Date().toISOString(), leads_added: added,
          fields_closed: closed, still_open: open, spend_usd: spend, note: flags.has('--once') ? 'single pass' : '',
        });
        await store.save(end);
        console.log(`done: ${path}  (spend this run $${spend.toFixed(3)}${open ? `, ${open} fields still open` : ''})`);
        if (found || searchError) await addToReport('posts', postsReport(end, started, found, searchError, loadConfig().discovery.postedLimit));
        if (!flags.has('--no-sync')) await publish([path]);
      } finally {
        await release();
      }
      break;
    }

    case 'status': {
      const store = new XlsxStore({ path: await target(arg1) });
      const t = await store.load();
      console.log(`${store.path}: ${t.leads.length} leads, ${store.runCount} runs`);
      const counts = new Map<string, number>();
      for (const f of t.fields) counts.set(`${f.field}|${f.state}`, (counts.get(`${f.field}|${f.state}`) ?? 0) + 1);
      console.table([...counts].map(([k, n]) => ({ field: k.split('|')[0], state: k.split('|')[1], n })));
      const spend = new Map<string, number>();
      for (const s of t.spend) spend.set(s.source, (spend.get(s.source) ?? 0) + s.usd);
      if (spend.size) console.table([...spend].map(([source, usd]) => ({ source, usd: Number(usd.toFixed(3)) })));
      break;
    }

    case 'show': {
      const store = new XlsxStore({ path: await target(arg1) });
      const t = await store.load();
      const lead = t.leads.find((l) => l.id === Number(arg2));
      if (!lead) throw new Error(`no lead ${arg2} in ${store.path}`);
      console.log(`${lead.full_name ?? [lead.first_name, lead.last_name].filter(Boolean).join(' ')}  ${lead.linkedin_url}`);
      for (const [field, v] of Object.entries(leadViews(t, lead))) {
        console.log(`${field}: ${v.value || '—'}  [${v.state}${v.reason ? ', ' + v.reason : ''}]  ${v.source} ${v.owner} ${v.verified ? 'verified' : ''} ${v.lineType}`);
        console.log(`  tried: ${v.tried}`);
      }
      break;
    }

    case 'list': {
      const files = (await workbooks()).map((p) => p.split('/').pop()!);
      if (files.length === 0) { console.log(`no workbooks in ${OUTPUT}/ yet`); break; }
      const rows = [];
      for (const f of files) {
        const store = new XlsxStore({ path: join(OUTPUT, f) });
        const t = await store.load();
        const inp = Object.fromEntries(store.savedInputs);
        rows.push({ file: f, service: inp.Service ?? '', keywords: inp.Keywords ?? '', locations: inp.Locations ?? '', leads: t.leads.length, runs: store.runCount });
      }
      console.table(rows);
      break;
    }

    case 'sheet-setup': {
      let secret = process.env.SHEET_SECRET;
      if (!secret) {
        secret = randomBytes(24).toString('hex');
        await appendFile('.env', `\n# Google Sheet sync (made by "node src/cli.ts sheet-setup"; the same value is inside the sheet's script)\nSHEET_SECRET=${secret}\nSHEET_WEBAPP_URL=\n`);
        await chmod('.env', 0o600);
        console.log('SHEET_SECRET added to .env');
      }
      await mkdir(OUTPUT, { recursive: true });
      const out = join(OUTPUT, 'sheet-webapp.gs');
      const script = (await readFile('src/sheet/sheet-webapp.gs', 'utf8')).replace("'__SECRET__'", JSON.stringify(secret));
      await writeFile(out, script, { mode: 0o600 });
      console.log(`script with your secret: ${out}`);
      console.log('next: Google Sheet -> Extensions -> Apps Script -> paste that file -> Deploy -> New deployment -> Web app (Execute as: Me, Who has access: Anyone) -> copy the /exec URL into .env as SHEET_WEBAPP_URL');
      break;
    }

    case 'sync': {
      const db = !flags.has('--no-db') && Boolean(process.env.DATABASE_URL);
      const sheet = !flags.has('--no-sheet') && Boolean(sheetConfig());
      if (!db && !sheet) console.log(`no DATABASE_URL / SHEET_WEBAPP_URL + SHEET_SECRET: only the local copy (${join(OUTPUT, SHEET_COPY)}) is written`);
      const paths = arg1 ? [await target(arg1)] : await workbooks();
      // No workbook yet (a first run whose posts step was skipped): the job leads still go out.
      if (paths.length === 0) console.log(`no workbooks in ${OUTPUT}/ yet: job leads only`);
      await publish(paths, { db, sheet, full: flags.has('--full'), jobs: !flags.has('--no-jobs') });
      break;
    }

    case 'db-setup': {
      const url = process.env.DATABASE_URL;
      if (!url) throw new Error('set DATABASE_URL in .env first (any Postgres URL; Supabase: Project Settings -> Database -> Connection string, with ?sslmode=require)');
      const db = await PgLeadsDb.connect(url);
      try {
        await db.ensureSchema();
        console.log(`database ready: table "leads", ${(await db.hashes()).size} rows`);
      } finally {
        await db.close();
      }
      break;
    }

    default:
      console.log('commands: run <input.json> [--once] [--no-sync] | status <input.json|file.xlsx> | show <input.json|file.xlsx> <lead_id> | list | sheet-setup | sync [input.json|file.xlsx] [--full] [--no-db] [--no-sheet] | db-setup');
  }
}

main().catch((e) => {
  console.error(`error: ${e?.message ?? e}`);
  process.exit(1);
});
