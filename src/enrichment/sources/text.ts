import { extractEmails, extractPhones } from '../../shared/extract.ts';
import type { Found, FreeSource, Lead } from '../../shared/types.ts';

/**
 * Contacts the lead wrote themselves. The About section is theirs; a post often
 * carries someone else's (a hiring post's hr@), so post contacts start as 'unknown'
 * and only earn 'self' through the name match in score.ts.
 */
export const textSource: FreeSource = {
  name: 'text',
  fields: ['email', 'phone'],
  inputKey: (lead: Lead) => (lead.about || lead.post_text ? 'text' : null),
  async run(lead: Lead): Promise<Found[]> {
    const out: Found[] = [];
    for (const [text, owner, where] of [
      [lead.about ?? '', 'self', 'about'],
      [lead.post_text ?? '', 'unknown', 'post'],
    ] as const) {
      for (const e of extractEmails(text)) out.push({ field: 'email', value: e, owner, note: where });
      for (const p of extractPhones(text)) out.push({ field: 'phone', value: p.value, owner, note: `${where}:${p.via}` });
    }
    return out;
  },
};
