export type Field = 'email' | 'phone';
export type Owner = 'self' | 'company' | 'unknown';
export type LineType = 'mobile' | 'landline' | 'voip' | 'unknown';

export interface Lead {
  id: number;
  linkedin_url: string;
  full_name: string | null;
  first_name: string | null;
  last_name: string | null;
  company: string | null;
  company_domain: string | null;
  website: string | null;
  country: string | null; // ISO2, from the location resolver
  score: number;          // from the semantic gate
  about: string | null;
  post_text: string | null;
  post_url: string | null;       // the LinkedIn post that qualified this lead
  posted_at: string | null;      // when that post was published
  last_post_url: string | null;  // the person's most recent LinkedIn post
}

/** One contact value as a source reported it, before normalisation. */
export interface Found {
  field: Field;
  value: string;
  owner: Owner;
  verified?: boolean;   // the source itself vouches for it (deliverable email, confirmed mobile)
  status?: string;      // provider's own status string, kept for the audit trail
  lineType?: LineType;  // only when the provider measured it; otherwise the validator fills it
  country?: string;
  note?: string;
}

/** Free, synchronous, per-lead. Runs in parallel with every other free source. */
export interface FreeSource {
  name: string;
  fields: Field[];
  /** What this source needs from the lead, as a stable key; null = input missing. */
  inputKey(lead: Lead): string | null;
  run(lead: Lead): Promise<Found[]>;
}

export interface PaidItem { lead: Lead; fields: Field[] }

export interface PaidLeadResult {
  found: Found[];
  costUsd: number;
  /** Facts the provider learned that unlock other sources (e.g. a domain for the website crawl). */
  updates?: { company_domain?: string; website?: string };
}

/** Paid, asynchronous, batched. Tried one at a time, in order, until a field is done. */
export interface PaidSource {
  name: string;
  fields: Field[];
  maxBatch: number;
  canTake(lead: Lead): boolean;
  /** Worst-case cost, checked against the spend caps before submitting. */
  estimateUsd(fields: Field[]): number;
  /** Returns the provider's request id. */
  submit(items: PaidItem[]): Promise<string>;
  /** null while the provider is still working. Keyed by lead id. */
  poll(externalId: string): Promise<Map<number, PaidLeadResult> | null>;
}

export interface PhoneValidator {
  name: string;
  costUsd: number;
  validate(e164: string): Promise<{ lineType: LineType; country: string | null }>;
}
