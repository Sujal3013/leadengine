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
//   status <input.json | file.xlsx>    counts per field and state, spend
//   show <input.json | file.xlsx> <id> best email + phone for one lead, and what was tried
//   list                               every workbook in output/ and the search it belongs to
//   sheet-setup                        make the Google Sheet script (output/sheet-webapp.gs) + its secret
//   sync [input.json | file.xlsx]      push every workbook (or one) to the Google Sheet; `run` does this itself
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
import { addLead, nextDueAt, tick } from './enrichment/engine.ts';
import { searchLabel, syncWorkbook, type SheetConfig } from './sheet/gsheet.ts';
import { leadViews } from './enrichment/report.ts';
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
    return (await readdir(OUTPUT)).filter((f) => f.endsWith('.xlsx') && !f.startsWith('~$') && !f.startsWith('.')).sort().map((f) => join(OUTPUT, f));
  } catch { return []; }
}

/** Push workbooks to the Google Sheet and say where the new rows are. */
async function syncSheet(cfg: SheetConfig, paths: string[]): Promise<void> {
  for (const [i, path] of paths.entries()) {
    const store = new XlsxStore({ path });
    const t = await store.load();
    const search = searchLabel(store.savedInputs, path.split('/').pop()!.replace(/\.xlsx$/, ''));
    const r = await syncWorkbook(cfg, t, search, { first: i === 0 });
    console.log(`google sheet <- ${search}: Leads ${r.newLeads} new${r.leadRows ? ` (rows ${r.leadRows})` : ''}, ${r.updatedLeads} updated | Posts ${r.newPosts} new${r.postRows ? ` (rows ${r.postRows})` : ''}`);
  }
  console.log('google sheet: new rows are at the bottom of each tab, highlighted yellow; the "Sync Log" tab lists the row numbers of every sync');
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
        await store.save(t);
        console.log(`leads: ${added} new, ${before} already in the workbook${(spec.leads?.length ?? 0) - added > 0 ? `, ${(spec.leads?.length ?? 0) - added} skipped as duplicates` : ''}`);

        // Discovery: search LinkedIn for buyers of the input's service in its locations.
        const env = process.env;
        const wantsSearch = Boolean(spec.service || spec.keywords?.length);
        if (flags.has('--no-discover') || !wantsSearch) {
          if (wantsSearch) console.log('discovery: skipped (--no-discover)');
        } else if (!env.APIFY_TOKEN || !env.ANTHROPIC_API_KEY) {
          console.warn('discovery: skipped, needs APIFY_TOKEN and ANTHROPIC_API_KEY in .env');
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
              fetchIndexPosts: sandhiveFetcher({ token: env.APIFY_TOKEN, postedLimit: cfg.discovery.postedLimit, maxPosts: cfg.discovery.indexMaxPosts }),
              log: (m) => console.log(`  ${m}`),
            });
            added += r.kept;
            const v = Object.entries(r.verdicts).map(([k, n]) => `${k} ${n}`).join(', ');
            console.log(`discovery: ${r.queries} queries, ${r.fetched} posts (${r.fresh} new), ${r.kept} new leads, $${r.usd.toFixed(3)}${v ? ` | ${v}` : ''}`);
          } catch (err: any) {
            // Whatever was bought before the failure is already saved; the leads that are
            // in the workbook still get enriched.
            console.error(`discovery failed: ${err?.message ?? err}. Continuing with enrichment.`);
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
        const sheet = sheetConfig();
        if (sheet) {
          try { await syncSheet(sheet, [path]); } catch (err: any) { console.error(`${err?.message ?? err}. The Excel file is saved; run "node src/cli.ts sync" to retry.`); }
        }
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
      const cfg = sheetConfig();
      if (!cfg) throw new Error('set SHEET_WEBAPP_URL and SHEET_SECRET in .env first (node src/cli.ts sheet-setup)');
      const paths = arg1 ? [await target(arg1)] : await workbooks();
      if (paths.length === 0) throw new Error(`no workbooks in ${OUTPUT}/ yet`);
      await syncSheet(cfg, paths);
      break;
    }

    default:
      console.log('commands: run <input.json> [--once] | status <input.json|file.xlsx> | show <input.json|file.xlsx> <lead_id> | list | sheet-setup | sync [input.json|file.xlsx]');
  }
}

main().catch((e) => {
  console.error(`error: ${e?.message ?? e}`);
  process.exit(1);
});
