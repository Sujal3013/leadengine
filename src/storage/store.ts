// All state lives in five tables. The engine loads them at the start of a tick,
// works in memory, and saves them back. Where they are kept is the Store's job:
//   XlsxStore    a local Excel workbook in output/        (see xlsx.ts)
//   MemoryStore  in memory                                 (tests)
import type { Field, Lead, LineType, Owner } from '../shared/types.ts';

export type FieldState = 'pending' | 'found_verified' | 'found_partial' | 'exhausted' | 'duplicate';
export type Status = 'pending' | 'submitted' | 'error' | 'no_input' | 'ok' | 'empty' | 'failed' | 'skipped';

export interface LeadRec extends Lead {
  created_at: string;
}

/** One per lead x field. A field only closes when this says so. */
export interface FieldRec {
  lead_id: number;
  field: Field;
  state: FieldState;
  best_candidate_id: number | null;
  closed_reason: string | null;
  opened_at: string;
  closed_at: string | null;
}

/** One per lead x field x source, so nothing is ever skipped silently. */
export interface AttemptRec {
  lead_id: number;
  field: Field;
  source: string;
  status: Status;
  tries: number;
  polls: number;
  next_try_at: string | null;
  external_id: string | null;
  input_key: string | null;
  cost_usd: number;
  last_error: string | null;
  updated_at: string;
}

/** Every value any source returned. The scorer picks the best per lead x field. */
export interface CandRec {
  id: number;
  lead_id: number;
  field: Field;
  value: string;
  norm: string;
  source: string;
  owner: Owner;
  verified: boolean;
  status: string | null;
  line_type: LineType | null; // null = waiting for the validator
  lib_type: string | null;
  country: string | null;
  validated_by: string | null;
  validate_tries: number;
  next_validate_at: string | null;
  note: string | null;
  created_at: string;
}

/** Money actually spent, for the per-lead and per-day caps. */
export interface SpendRec {
  at: string;
  lead_id: number;
  source: string;
  usd: number;
}

/** A LinkedIn post the discovery step bought, and what the gates decided about it. */
export interface PostRec {
  post_id: string;
  post_url: string;
  posted_at: string;
  query: string;
  author_name: string;
  author_url: string;
  author_type: string;
  headline: string | null;
  text: string;
  verdict: string;
  buyer_score: number;
  relevance_score: number;
  author_role: string | null;
  signal: string | null;
  provider_sought: string | null;
  matched_phrase: string | null;
  need: string | null;
  engagement: string | null;
  urgency: string | null;
  company: string | null;
  country: string | null;
  city: string | null;
  location_confidence: number;
  location_evidence: string | null;
  reason: string | null;
  /** Buyer-intent points from the AI checklist (intent.ts), and what they add up to. */
  intent_points: number;
  tier: string | null;
  lead_type: string | null;
  signals: string | null;
  evidence: string | null;
  first_dm: string | null;
  lead_id: number;
  fetched_at: string;
}

export interface Tables {
  leads: LeadRec[];
  fields: FieldRec[];
  attempts: AttemptRec[];
  candidates: CandRec[];
  spend: SpendRec[];
  posts: PostRec[];
}

export interface Store {
  load(): Promise<Tables>;
  save(t: Tables): Promise<void>;
  describe(): string;
}

export const emptyTables = (): Tables => ({ leads: [], fields: [], attempts: [], candidates: [], spend: [], posts: [] });

export class MemoryStore implements Store {
  private data = emptyTables();
  async load() { return structuredClone(this.data); }
  async save(t: Tables) { this.data = structuredClone(t); }
  describe() { return 'memory'; }
}

