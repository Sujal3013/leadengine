import type { Config } from '../config.ts';
import type { Field, Lead, LineType, Owner } from '../shared/types.ts';

const GENERIC_LOCAL = /^(info|contact|hello|hi|sales|support|admin|office|team|hr|careers|jobs|enquir(y|ies)|inquir(y|ies)|marketing|accounts|billing|help|mail|noreply|no-reply|booking|reception)$/;

/** Whose email is this? A provider's 'self' is kept unless the mailbox is obviously shared. */
export function emailOwner(email: string, lead: Lead, hint: Owner): Owner {
  const local = (email.split('@')[0] ?? '').toLowerCase();
  if (GENERIC_LOCAL.test(local)) return 'company';
  const letters = local.replace(/[^a-z]/g, '');
  const names = [lead.first_name, lead.last_name]
    .map((n) => (n ?? '').toLowerCase().replace(/[^a-z]/g, ''))
    .filter((n) => n.length >= 3);
  if (names.some((n) => letters.includes(n))) return 'self';
  return hint;
}

/** All candidate rows sharing one normalised value, collapsed. */
export interface Merged {
  ids: number[];
  field: Field;
  norm: string;
  value: string;
  owner: Owner;
  verified: boolean;
  lineType: LineType | null;
  country: string | null;
  sources: string[];
  sharedLeads: number;
}

export interface CandidateRow {
  id: number;
  field: Field;
  norm: string;
  value: string;
  source: string;
  owner: Owner;
  verified: boolean;
  line_type: LineType | null;
  country: string | null;
  shared: number;
}

const OWNER_RANK: Record<Owner, number> = { self: 2, unknown: 1, company: 0 };

export function merge(rows: CandidateRow[]): Merged[] {
  const by = new Map<string, Merged>();
  for (const r of rows) {
    const m = by.get(r.norm);
    if (!m) {
      by.set(r.norm, {
        ids: [r.id], field: r.field, norm: r.norm, value: r.value, owner: r.owner,
        verified: r.verified, lineType: r.line_type, country: r.country,
        sources: [r.source], sharedLeads: r.shared,
      });
      continue;
    }
    m.ids.push(r.id);
    if (OWNER_RANK[r.owner] > OWNER_RANK[m.owner]) m.owner = r.owner;
    m.verified ||= r.verified;
    m.lineType ??= r.line_type;
    m.country ??= r.country;
    if (!m.sources.includes(r.source)) m.sources.push(r.source);
    m.sharedLeads = Math.max(m.sharedLeads, r.shared);
  }
  return [...by.values()];
}

export function score(m: Merged, lead: Lead): number {
  let s = m.owner === 'self' ? 40 : m.owner === 'unknown' ? 25 : 10;
  if (m.verified) s += 35;
  if (m.sources.length >= 2) s += 20;              // two independent sources agree
  if (m.field === 'phone') {
    if (lead.country && m.country === lead.country) s += 15;
    if (m.lineType === 'mobile') s += 10;
    if (m.lineType === 'landline') s -= 15;
  } else if (m.owner === 'company') {
    s -= 15;                                       // shared inbox
  }
  if (m.sharedLeads >= 3) s -= 35;                 // switchboard / agency line, not a person
  return Math.max(0, Math.min(99, s));
}

export function best(rows: CandidateRow[], lead: Lead): { m: Merged; score: number } | null {
  const ranked = merge(rows)
    .map((m) => ({ m, score: score(m, lead) }))
    .sort((a, b) => b.score - a.score || Number(b.m.verified) - Number(a.m.verified) || b.m.sources.length - a.m.sources.length);
  return ranked[0] ?? null;
}

/** Good enough to stop asking more sources. Anything less keeps the hunt going. */
export function isDone(b: { m: Merged; score: number }, cfg: Config): boolean {
  return b.m.verified && b.m.owner !== 'company' && b.score >= cfg.doneScore;
}
