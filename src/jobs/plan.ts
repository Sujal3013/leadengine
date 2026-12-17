// Which LinkedIn Jobs searches a run pays for, and how deep (owner, 17 Dec 2026: Rs 10 a lead, with
// no loss of quality). LinkedIn's job search is an AI search now: it dropped the contract / part-time
// filter and returns jobs that do not carry the keyword (1,348 of the 2,919 jobs since 3 Dec), so more
// words in the search do not save money. What does is not paying again for searches that never made a
// lead. Like QUERY_YIELD for posts: such a search shrinks, it never ends, so it can still prove itself.
import type { JobsState } from './rules.ts';

/** Judged jobs with no lead before a search counts as dry. High on purpose: a good one makes 1-3 per 100. */
export const DRY_AFTER = 300;
const DRY_LIMIT = 10;
/** A search with fewer judged jobs than this is on trial. */
const TRIAL_UNTIL = 40;
const TRIAL_LIMIT = 25;
const REMEMBER_DAYS = 30;

export interface JobSearch { market: string; geo: string; keywords: string[]; limit: number; kind: 'full' | 'trial' | 'dry' }

const params = (url: unknown): { geo: string; keyword: string } | null => {
  try {
    const p = new URL(String(url)).searchParams;
    return { geo: p.get('geoId') ?? '', keyword: (p.get('keywords') ?? '').replace(/"/g, '').trim().toLowerCase() };
  } catch { return null; }
};

/** One entry per market and depth (the actor takes one limit per run): proven searches first. */
export function planJobSearches(state: JobsState, markets: Record<string, string>, keywords: string[], perKeyword: number, now = new Date()): JobSearch[] {
  const since = now.getTime() - REMEMBER_DAYS * 86_400_000;
  const seen = new Map<string, { jobs: number; leads: number }>();
  for (const j of Object.values(state.jobs)) {
    if (j.verdict === 'unjudged' || j.verdict === 'unclassified' || !(Date.parse(j.at) >= since)) continue;
    const p = params(j.raw?.inputUrl);
    if (!p) continue;
    const s = seen.get(`${p.geo}|${p.keyword}`) ?? { jobs: 0, leads: 0 };
    s.jobs++;
    // Another job of a company already in the list: the search works, the company is just known.
    if (j.verdict === 'keep' || j.verdict === 'repeat_company') s.leads++;
    seen.set(`${p.geo}|${p.keyword}`, s);
  }
  const kindOf = (geo: string, k: string): JobSearch['kind'] => {
    const s = seen.get(`${geo}|${k.trim().toLowerCase()}`) ?? { jobs: 0, leads: 0 };
    return s.leads ? 'full' : s.jobs >= DRY_AFTER ? 'dry' : s.jobs < TRIAL_UNTIL ? 'trial' : 'full';
  };
  const limits = { full: perKeyword, trial: Math.min(perKeyword, TRIAL_LIMIT), dry: Math.min(perKeyword, DRY_LIMIT) };
  const out: JobSearch[] = [];
  for (const kind of ['full', 'trial', 'dry'] as const) for (const [market, geo] of Object.entries(markets)) {
    const mine = keywords.filter((k) => kindOf(geo, k) === kind);
    if (mine.length) out.push({ market, geo, keywords: mine, kind, limit: limits[kind] });
  }
  return out;
}
