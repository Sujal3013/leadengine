// One Apify actor run: start it, wait for it, read its dataset, and say what it cost.
//
// Learned on 3 Dec 2026: three jobs runs finished on Apify ($2.46) while our side gave up on a
// 2-minute timeout, so their jobs were never read and their cost never counted: the run budget
// thought $0.93 had been spent when $3.49 had. Run-sync calls also stop after 5 minutes, and
// a week of posts takes longer. So:
//   - the start is the only call that spends money: it is never repeated;
//   - waiting and reading are free and safe to repeat: each is retried;
//   - the run's own final cost (usageTotalUsd) is reported, also when the run fails;
//   - a run that cannot be read is reported with its id, so its dataset can be read later.
import { SourceError, http } from './retry.ts';

export interface ApifyRunResult { items: any[]; usd: number; runId: string; datasetId: string }

/** A run that failed after it started: what it cost, and where its data is. */
export class ApifyRunError extends SourceError {
  readonly usd: number;
  readonly runId: string | null;
  readonly datasetId: string | null;
  constructor(message: string, usd: number, runId: string | null, datasetId: string | null) {
    super('client', message);
    this.usd = usd;
    this.runId = runId;
    this.datasetId = datasetId;
  }
}

const API = 'https://api.apify.com/v2';
const TERMINAL = new Set(['SUCCEEDED', 'FAILED', 'ABORTED', 'TIMED-OUT']);

export interface ApifyRunOpts {
  token: string;
  fetchImpl?: typeof fetch;
  /** How long to wait for the run to finish. */
  maxWaitMs?: number;
  /** Items per dataset page. */
  pageSize?: number;
  now?: () => number;
}

async function retried<T>(call: () => Promise<T>, tries = 4): Promise<T> {
  let last: unknown;
  for (let i = 0; i < tries; i++) {
    try { return await call(); } catch (e: any) {
      last = e;
      if (!(e instanceof SourceError) || !['timeout', 'network', 'server', 'rate_limit'].includes(e.kind)) throw e;
      await new Promise((r) => setTimeout(r, Math.min(30_000, 2_000 * 2 ** i)));
    }
  }
  throw last;
}

export async function apifyRun(actor: string, input: unknown, opts: ApifyRunOpts): Promise<ApifyRunResult> {
  const headers = { authorization: `Bearer ${opts.token}`, 'content-type': 'application/json' };
  const now = opts.now ?? Date.now;
  // The one call that spends money: never repeated (an uncertain failure stays uncertain).
  const { body: started } = await http(`${API}/acts/${actor}/runs?waitForFinish=30`, {
    method: 'POST', headers, body: JSON.stringify(input), timeoutMs: 90_000, idempotent: false,
  }, opts.fetchImpl);
  let run = started?.data;
  if (!run?.id) throw new SourceError('client', `apify ${actor}: no run started: ${JSON.stringify(started).slice(0, 200)}`);
  const get = (path: string, timeoutMs = 90_000) => retried(() => http(`${API}${path}`, { headers, timeoutMs }, opts.fetchImpl)).then((r) => r.body);

  const until = now() + (opts.maxWaitMs ?? 30 * 60_000);
  while (!TERMINAL.has(run.status) && now() < until) run = (await get(`/actor-runs/${run.id}?waitForFinish=60`)).data ?? run;
  const usd = Number(run.usageTotalUsd) || 0;
  if (run.status !== 'SUCCEEDED') {
    throw new ApifyRunError(`apify ${actor}: run ${run.id} ${run.status}${TERMINAL.has(run.status) ? '' : ' (still running when we stopped waiting)'}`, usd, run.id, run.defaultDatasetId ?? null);
  }
  try {
    const items = await readDataset(run.defaultDatasetId, opts);
    return { items, usd, runId: run.id, datasetId: run.defaultDatasetId };
  } catch (e: any) {
    throw new ApifyRunError(`apify ${actor}: run ${run.id} finished but its dataset could not be read (${e?.message ?? e})`, usd, run.id, run.defaultDatasetId);
  }
}

/** Every item of a dataset, page by page. Reading costs nothing and is safe to repeat. */
export async function readDataset(datasetId: string, opts: ApifyRunOpts): Promise<any[]> {
  const headers = { authorization: `Bearer ${opts.token}` };
  const size = opts.pageSize ?? 250;
  const out: any[] = [];
  for (let offset = 0; ; offset += size) {
    const { body } = await retried(() => http(`${API}/datasets/${datasetId}/items?clean=true&offset=${offset}&limit=${size}`, { headers, timeoutMs: 120_000 }, opts.fetchImpl));
    if (!Array.isArray(body)) throw new SourceError('client', `dataset ${datasetId}: ${JSON.stringify(body).slice(0, 200)}`);
    out.push(...body);
    if (body.length < size) return out;
  }
}
