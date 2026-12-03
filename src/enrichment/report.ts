// What a person reads: the best email and phone per lead, the alternates, and what
// was tried. Used for the result columns of the Leads tab and by `cli.ts show`.
import { isJunkEmail } from '../shared/extract.ts';
import { candidateRows, indexCandidates, triedSummary, type CandidateIndex } from './engine.ts';
import { merge, score } from './score.ts';
import type { FieldRec, LeadRec, Tables } from '../storage/store.ts';
import type { Field } from '../shared/types.ts';

export interface FieldView {
  state: string;
  reason: string;
  value: string;
  verified: boolean | null;
  owner: string;
  source: string;
  lineType: string;
  country: string;
  all: string;
  tried: string;
}

export function fieldView(t: Tables, lead: LeadRec, field: Field, f: FieldRec | undefined, idx?: CandidateIndex): FieldView {
  const merged = merge(candidateRows(t, lead.id, field, idx))
    .map((m) => ({ m, s: score(m, lead) }))
    .sort((a, b) => b.s - a.s);
  // A closed field shows the value it closed on; an open one shows the current leader.
  const chosen = merged.find((x) => f?.best_candidate_id != null && x.m.ids.includes(f.best_candidate_id)) ?? merged[0];
  return {
    state: f?.state ?? '',
    reason: f?.closed_reason ?? '',
    value: chosen?.m.value ?? '',
    verified: chosen ? chosen.m.verified : null,
    owner: chosen?.m.owner ?? '',
    source: chosen?.m.sources.join('+') ?? '',
    lineType: chosen?.m.lineType ?? '',
    country: chosen?.m.country ?? '',
    all: merged.map((x) => `${x.m.norm} (${x.m.owner}, ${x.s})`).join('; '),
    tried: f ? triedSummary(t, lead.id, field) : '',
  };
}

/** wa.me link only for a confirmed mobile: WhatsApp does not exist on a landline. */
export function whatsapp(v: FieldView): string {
  return v.value && v.lineType === 'mobile' ? `https://wa.me/${v.value.replace(/\D/g, '')}` : '';
}

export function leadViews(t: Tables, lead: LeadRec, idx = indexCandidates(t)) {
  const fields = t.fields.filter((f) => f.lead_id === lead.id);
  return {
    email: fieldView(t, lead, 'email', fields.find((f) => f.field === 'email'), idx),
    phone: fieldView(t, lead, 'phone', fields.find((f) => f.field === 'phone'), idx),
  };
}

/**
 * Every email / phone found for a lead, best first, for the Leads tab:
 * "sara@glowlab.ae (verified), info@glowlab.ae". Phones carry their line type.
 */
export function valueList(t: Tables, lead: LeadRec, field: Field, idx?: CandidateIndex, max = Infinity): string {
  return merge(candidateRows(t, lead.id, field, idx).filter((c) => field !== 'email' || !isJunkEmail(c.norm)))
    .map((m) => ({ m, s: score(m, lead) }))
    .sort((a, b) => b.s - a.s)
    .slice(0, max)
    .map(({ m }) => {
      const tags = [field === 'phone' && m.lineType && m.lineType !== 'unknown' ? m.lineType : '', m.verified ? 'verified' : ''].filter(Boolean);
      return tags.length ? `${m.value} (${tags.join(', ')})` : m.value;
    })
    .join(', ');
}
