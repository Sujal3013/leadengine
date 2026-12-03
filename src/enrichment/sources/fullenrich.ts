// FullEnrich API v2 — https://docs.fullenrich.com/api/v2
// Fallback after BetterContact. It measures phone line type itself, so its
// phones skip the Twilio lookup.
import { SourceError, http } from '../../shared/retry.ts';
import type { Field, Found, Lead, LineType, PaidItem, PaidLeadResult, PaidSource } from '../../shared/types.ts';

const BASE = 'https://app.fullenrich.com/api/v2';

const EMAIL_VERIFIED = new Set(['DELIVERABLE']);
const EMAIL_KEEP = new Set(['DELIVERABLE', 'HIGH_PROBABILITY', 'CATCH_ALL']);
const LINE: Record<string, LineType> = { MOBILE: 'mobile', LANDLINE: 'landline', VOIP: 'voip' };

export function fullEnrich(opts: { apiKey: string; creditUsd: number; fetchImpl?: typeof fetch }): PaidSource {
  const headers = { authorization: `Bearer ${opts.apiKey}`, 'content-type': 'application/json' };
  const f = opts.fetchImpl ?? fetch;

  return {
    name: 'fullenrich',
    fields: ['email', 'phone'],
    maxBatch: 100,

    // A person's LinkedIn URL (/in/), or name + company. A company page is not a person.
    canTake: (lead: Lead) => Boolean(/linkedin\.com\/in\//i.test(lead.linkedin_url) || (lead.first_name && lead.last_name && (lead.company || lead.company_domain))),

    estimateUsd: (fields: Field[]) => opts.creditUsd * ((fields.includes('email') ? 1 : 0) + (fields.includes('phone') ? 10 : 0)),

    async submit(items: PaidItem[]): Promise<string> {
      const fields = items[0].fields;
      const { body } = await http(`${BASE}/contact/enrich/bulk`, {
        method: 'POST',
        headers,
        idempotent: false,
        body: JSON.stringify({
          name: `leadengine ${new Date().toISOString()}`,
          data: items.map(({ lead }) => ({
            ...(lead.first_name ? { first_name: lead.first_name } : {}),
            ...(lead.last_name ? { last_name: lead.last_name } : {}),
            ...(lead.company_domain ? { domain: lead.company_domain } : {}),
            ...(lead.company ? { company_name: lead.company } : {}),
            linkedin_url: lead.linkedin_url,
            enrich_fields: [
              ...(fields.includes('email') ? ['contact.work_emails'] : []),
              ...(fields.includes('phone') ? ['contact.phones'] : []),
            ],
            custom: { lead_id: String(lead.id) },
          })),
        }),
      }, f);
      if (!body?.enrichment_id) throw new Error(`fullenrich: no enrichment_id in ${JSON.stringify(body).slice(0, 200)}`);
      return String(body.enrichment_id);
    },

    async poll(externalId: string): Promise<Map<number, PaidLeadResult> | null> {
      let body: any;
      try {
        ({ body } = await http(`${BASE}/contact/enrich/bulk/${encodeURIComponent(externalId)}`, { headers }, f));
      } catch (e) {
        // "Enrichment not ready, try again in 30 seconds" comes back as a 400.
        if (e instanceof SourceError && e.kind === 'client' && e.message.includes('in_progress')) return null;
        throw e;
      }
      if (body?.status === 'CREATED' || body?.status === 'IN_PROGRESS') return null;
      if (body?.status === 'RATE_LIMIT') throw new SourceError('rate_limit', 'fullenrich RATE_LIMIT');
      if (body?.status !== 'FINISHED') throw new SourceError('client', `fullenrich status ${body?.status}`);

      const out = new Map<number, PaidLeadResult>();
      for (const r of body.data ?? []) {
        const id = Number(r.custom?.lead_id);
        if (!Number.isInteger(id)) continue;
        const ci = r.contact_info ?? {};
        const found: Found[] = [];
        let credits = 0;
        const em = ci.most_probable_work_email;
        if (em?.email && EMAIL_KEEP.has(em.status)) {
          found.push({ field: 'email', value: em.email, owner: 'self', verified: EMAIL_VERIFIED.has(em.status), status: em.status });
          credits += 1;
        }
        const seen = new Set<string>();
        for (const p of [ci.most_probable_phone, ...(ci.phones ?? [])]) {
          if (!p?.number || seen.has(p.number)) continue;
          seen.add(p.number);
          const lineType = LINE[p.line_type] ?? 'unknown';
          found.push({
            field: 'phone', value: p.number, owner: 'self', lineType,
            verified: lineType === 'mobile' && p.line_status !== 'INACTIVE',
            country: p.region, status: p.line_status,
          });
        }
        // Only mobiles are billed; a landline costs nothing.
        if (found.some((x) => x.field === 'phone' && x.lineType === 'mobile')) credits += 10;
        out.set(id, { found, costUsd: credits * opts.creditUsd });
      }
      return out;
    },
  };
}
