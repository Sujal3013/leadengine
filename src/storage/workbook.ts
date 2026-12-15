// Which Excel file a run writes to.
//
// The search criteria (service + keywords + locations) decide the file:
//   same criteria  -> same workbook: new leads are appended, old rows updated
//   new criteria   -> a new workbook
// Order and case do not matter: ["Dubai","UAE"] and ["uae","dubai"] are the same search.
// The leads in the input are data for the workbook, not part of its identity.
import { createHash } from 'node:crypto';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { NewLead } from '../enrichment/engine.ts';

export interface InputSpec {
  service?: string;
  keywords?: string[];
  locations?: string[];
  /** Countries to leave out; anywhere else counts (e.g. ["India", "Pakistan"]). */
  exclude_locations?: string[];
  /** Exact phrases to search, each quoted as one phrase. Replace the planner's queries; not part of the workbook's identity. */
  queries?: string[];
  /**
   * Fewer posts for chosen phrases: phrase (as in "queries") -> most posts it may bring, below the
   * usual DISCOVERY_GLOBAL_MAX_POSTS. For broad openings that fill up with other trades. Not part
   * of the workbook's identity.
   */
  query_max_posts?: Record<string, number>;
  /**
   * Words of which a post must carry at least one, for chosen broad phrases: phrase (as in
   * "queries") -> e.g. ["ads", "marketing"]. Searched as "phrase" AND ("ads" OR "marketing"), so
   * posts about other trades are never bought. Not part of the workbook's identity.
   */
  query_with_any?: Record<string, string[]>;
  leads?: NewLead[];
  /** LinkedIn Jobs search (src/jobs/run.ts). Not part of the workbook's identity. */
  jobs?: {
    keywords?: string[];
    /** Market name -> LinkedIn geoId ("Worldwide": "92000000"). */
    markets?: Record<string, string>;
    /** Jobs asked for per keyword and market. */
    per_keyword?: number;
  };
}

export function criteria(spec: InputSpec) {
  const list = (a?: string[]) => [...new Set((a ?? []).map((s) => s.trim().toLowerCase().replace(/\s+/g, ' ')).filter(Boolean))].sort();
  return {
    service: (spec.service ?? '').trim().toLowerCase().replace(/\s+/g, ' '),
    keywords: list(spec.keywords),
    locations: list(spec.locations),
    // Only when given, so workbooks made before this field keep their signature.
    ...(spec.exclude_locations?.length ? { exclude: list(spec.exclude_locations) } : {}),
  };
}

export function signature(spec: InputSpec): string {
  return createHash('sha256').update(JSON.stringify(criteria(spec))).digest('hex').slice(0, 8);
}

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 30) || 'x';

export function validateSpec(spec: InputSpec): void {
  const c = criteria(spec);
  if (!c.service && c.keywords.length === 0 && c.locations.length === 0) {
    throw new Error('input needs at least one of "service", "keywords" or "locations": they decide which Excel file the run goes to');
  }
  for (const l of spec.leads ?? []) if (!l?.linkedin_url) throw new Error(`every lead needs "linkedin_url": ${JSON.stringify(l).slice(0, 120)}`);
  for (const [q, n] of Object.entries(spec.query_max_posts ?? {})) {
    if (!Number.isInteger(n) || n < 1) throw new Error(`query_max_posts: "${q}" needs a whole number of posts (1 or more), got ${JSON.stringify(n)}`);
  }
  for (const [q, words] of Object.entries(spec.query_with_any ?? {})) {
    if (!Array.isArray(words) || !words.length || words.some((w) => typeof w !== 'string' || !/[a-z0-9]/i.test(w))) {
      throw new Error(`query_with_any: "${q}" needs a list of words, e.g. ["ads", "marketing"], got ${JSON.stringify(words)}`);
    }
  }
}

/** output/<keyword>_<location>_<sig>.xlsx — an existing file with the same signature wins. */
export async function resolveWorkbook(outputDir: string, spec: InputSpec): Promise<{ path: string; isNew: boolean }> {
  const sig = signature(spec);
  let files: string[] = [];
  try { files = await readdir(outputDir); } catch { /* folder created on first save */ }
  const existing = files.find((f) => f.endsWith(`_${sig}.xlsx`) && !f.startsWith('~$') && !f.startsWith('.'));
  if (existing) return { path: join(outputDir, existing), isNew: false };
  const first = (a?: string[]) => (a ?? []).map((s) => s.trim()).find(Boolean);
  const name = `${slug(first(spec.keywords) ?? spec.service ?? 'leads')}_${slug(first(spec.locations) ?? 'any')}_${sig}.xlsx`;
  return { path: join(outputDir, name), isNew: true };
}
