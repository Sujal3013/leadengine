// BetterContact async API v2 — https://doc.bettercontact.rocks/api-reference
// Submissions are NOT idempotent: resubmitting enriches (and bills) twice, so
// submit() is sent with idempotent:false and an uncertain failure is never retried.
import { http } from '../../shared/retry.ts';
import type { Field, Found, Lead, PaidItem, PaidLeadResult, PaidSource } from '../../shared/types.ts';

const BASE = 'https://app.bettercontact.rocks/api/v2';

// Statuses the docs call safe to send to. Everything else is dropped.
const SENDABLE = new Set(['deliverable', 'catch_all', 'catch_all_safe']);
const VERIFIED = new Set(['deliverable', 'catch_all_safe']);
// Catch-alls are not billed ("No charge for catch-alls whatsoever").
const BILLED = new Set(['deliverable']);

export function betterContact(opts: { apiKey: string; creditUsd: number; fetchImpl?: typeof fetch }): PaidSource {
  const headers = { 'X-API-Key': opts.apiKey, 'content-type': 'application/json' };
  const f = opts.fetchImpl ?? fetch;

  return {
    name: 'bettercontact',
    fields: ['email', 'phone'],
    maxBatch: 100,

    // first_name + last_name are required, plus company or company_domain.
    canTake: (lead: Lead) => Boolean(lead.first_name && lead.last_name && (lead.company || lead.company_domain)),

    estimateUsd: (fields: Field[]) => opts.creditUsd * ((fields.includes('email') ? 1 : 0) + (fields.includes('phone') ? 10 : 0)),

    async submit(items: PaidItem[]): Promise<string> {
      // Flags are per request, so the engine only batches leads asking for the same fields.
      const fields = items[0].fields;
      const { body } = await http(`${BASE}/async`, {
        method: 'POST',
        headers,
        idempotent: false,
        body: JSON.stringify({
          enrich_email_address: fields.includes('email'),
          enrich_phone_number: fields.includes('phone'),
          data: items.map(({ lead }) => ({
            first_name: lead.first_name,
            last_name: lead.last_name,
            ...(lead.company ? { company: lead.company } : {}),
            ...(lead.company_domain ? { company_domain: lead.company_domain } : {}),
            linkedin_url: lead.linkedin_url,
            custom_fields: { lead_id: String(lead.id) },
          })),
        }),
      }, f);
      if (!body?.id) throw new Error(`bettercontact: no request id in ${JSON.stringify(body).slice(0, 200)}`);
      return String(body.id);
    },

    async poll(externalId: string): Promise<Map<number, PaidLeadResult> | null> {
      const { body } = await http(`${BASE}/async/${encodeURIComponent(externalId)}`, { headers }, f);
      // Branch on status, not on the HTTP code (202 while running).
      if (body?.status !== 'terminated') return null;
      const out = new Map<number, PaidLeadResult>();
      for (const c of body.data ?? []) {
        const id = Number((c.custom_fields ?? []).find((x: any) => x.name === 'lead_id')?.value);
        if (!Number.isInteger(id)) continue;
        const found: Found[] = [];
        let credits = 0;
        if (c.enriched && c.contact_email_address && SENDABLE.has(c.contact_email_address_status)) {
          found.push({
            field: 'email', value: c.contact_email_address, owner: 'self',
            verified: VERIFIED.has(c.contact_email_address_status), status: c.contact_email_address_status,
          });
          if (BILLED.has(c.contact_email_address_status)) credits += 1;
        }
        if (c.enriched && c.contact_phone_number) {
          // No line type from BetterContact: the validator measures it.
          found.push({ field: 'phone', value: c.contact_phone_number, owner: 'self' });
          credits += 10;
        }
        out.set(id, {
          found,
          costUsd: credits * opts.creditUsd,
          updates: c.company_domain ? { company_domain: c.company_domain } : undefined,
        });
      }
      return out;
    },
  };
}
