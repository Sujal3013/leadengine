import { CircuitBreaker } from '../src/shared/breaker.ts';
import { loadConfig, type Config } from '../src/config.ts';
import { addLeads, tick, type Engine, type NewLead } from '../src/enrichment/engine.ts';
import { MemoryStore, type Store, type Tables } from '../src/storage/store.ts';
import type { Field, Found, FreeSource, Lead, PaidItem, PaidLeadResult, PaidSource, PhoneValidator } from '../src/shared/types.ts';

export function clock(start = Date.now()) {
  let t = start;
  return { now: () => new Date(t), advance: (ms: number) => { t += ms; } };
}

export type TestEngine = Engine & { advance: (ms: number) => void; tables: () => Promise<Tables>; add: (l: NewLead) => Promise<number> };

export function engine(parts: Partial<Omit<Engine, 'cfg'>> & { cfg?: Partial<Config>; store?: Store } = {}): TestEngine {
  const c = clock();
  const cfg = { ...loadConfig(), ...parts.cfg };
  const store = parts.store ?? new MemoryStore();
  return {
    store,
    free: parts.free ?? [],
    paid: parts.paid ?? [],
    validator: parts.validator,
    breaker: parts.breaker ?? new CircuitBreaker(cfg.breaker),
    now: c.now,
    cfg,
    advance: c.advance,
    tables: () => store.load(),
    add: async (l) => (await addLeads(store, [l], c.now()))[0],
  };
}

/** Tick, then move the clock, until nothing is open or maxTicks runs out. */
export async function drain(e: TestEngine, stepMs = 5 * 60_000, maxTicks = 100) {
  for (let i = 0; i < maxTicks; i++) {
    const r = await tick(e);
    if (r.open === 0) return i + 1;
    e.advance(stepMs);
  }
  throw new Error(`still open after ${maxTicks} ticks`);
}

export function freeSource(name: string, fields: Field[], fn: (lead: Lead, call: number) => Found[] | Promise<Found[]>, needs: (l: Lead) => string | null = () => 'x'): FreeSource & { calls: number } {
  const s = {
    name, fields, calls: 0,
    inputKey: needs,
    async run(lead: Lead) { s.calls++; return fn(lead, s.calls); },
  };
  return s;
}

/**
 * A fake async provider. `answer` decides what each lead gets; `readyAfterPolls`
 * how many polls return "still working" first.
 */
export function paidSource(name: string, opts: {
  answer?: (item: PaidItem) => PaidLeadResult;
  readyAfterPolls?: number;
  submitError?: () => Error;
  canTake?: (l: Lead) => boolean;
} = {}): PaidSource & { submits: PaidItem[][]; polls: number } {
  const batches = new Map<string, { items: PaidItem[]; polls: number }>();
  const s = {
    name,
    fields: ['email', 'phone'] as Field[],
    maxBatch: 100,
    submits: [] as PaidItem[][],
    polls: 0,
    canTake: opts.canTake ?? (() => true),
    estimateUsd: (f: Field[]) => 0.049 * ((f.includes('email') ? 1 : 0) + (f.includes('phone') ? 10 : 0)),
    async submit(items: PaidItem[]) {
      s.submits.push(items);
      if (opts.submitError) throw opts.submitError();
      const id = `${name}-${s.submits.length}`;
      batches.set(id, { items, polls: 0 });
      return id;
    },
    async poll(id: string) {
      s.polls++;
      const b = batches.get(id)!;
      b.polls++;
      if (b.polls <= (opts.readyAfterPolls ?? 0)) return null;
      const out = new Map<number, PaidLeadResult>();
      for (const it of b.items) out.set(it.lead.id, opts.answer?.(it) ?? { found: [], costUsd: 0 });
      return out;
    },
  };
  return s;
}

export function fakeValidator(types: Record<string, 'mobile' | 'landline'>): PhoneValidator & { calls: number } {
  const v = {
    name: 'fake-twilio', costUsd: 0.008, calls: 0,
    async validate(e164: string) { v.calls++; return { lineType: types[e164] ?? 'unknown', country: null }; },
  };
  return v as any;
}

export async function fieldState(e: TestEngine, leadId: number, field: Field) {
  const t = await e.tables();
  const f = t.fields.find((x) => x.lead_id === leadId && x.field === field)!;
  const c = t.candidates.find((x) => x.id === f.best_candidate_id);
  return { state: f.state, closed_reason: f.closed_reason, value: c?.value ?? null, source: c?.source ?? null };
}

export async function attempt(e: TestEngine, leadId: number, field: Field, source: string) {
  const t = await e.tables();
  return t.attempts.find((a) => a.lead_id === leadId && a.field === field && a.source === source)!;
}

export async function candidates(e: TestEngine, leadId: number, field: Field): Promise<string[]> {
  const t = await e.tables();
  return t.candidates.filter((c) => c.lead_id === leadId && c.field === field).map((c) => c.norm).sort();
}

/**
 * A fake Apify API for src/shared/apify-run.ts: a run starts finished, its dataset holds what
 * `items(actor, input)` returns. Counts the runs started per actor.
 */
export function fakeApify(items: (actor: string, input: any) => any[], usdPerItem = 0.002) {
  const datasets = new Map<string, any[]>();
  const started: { actor: string; input: any }[] = [];
  const f = (async (url: string, init?: RequestInit) => {
    const json = (b: unknown) => new Response(JSON.stringify(b), { status: 200, headers: { 'content-type': 'application/json' } });
    const start = url.match(/\/acts\/([^/]+)\/runs/);
    if (start && init?.method === 'POST') {
      const input = JSON.parse(String(init.body));
      const out = items(start[1], input);
      const id = `d${started.push({ actor: start[1], input })}`;
      datasets.set(id, out);
      return json({ data: { id: `run-${id}`, status: 'SUCCEEDED', defaultDatasetId: id, usageTotalUsd: out.length * usdPerItem } });
    }
    const ds = url.match(/\/datasets\/([^/]+)\/items\?.*offset=(\d+)&limit=(\d+)/);
    if (ds) return json((datasets.get(ds[1]) ?? []).slice(Number(ds[2]), Number(ds[2]) + Number(ds[3])));
    return new Response('not found', { status: 404 });
  }) as typeof fetch;
  return Object.assign(f, { started });
}
