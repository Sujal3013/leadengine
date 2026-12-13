// First-contact drafts for a lead: an email and two LinkedIn messages (connection note, first DM),
// written from the lead's own words. Drafts only: nothing here sends anything (the owner asked for
// drafts on 12 Dec 2026; sending stays with the team).
import * as z from 'zod';
import type { Llm } from '../discovery/llm.ts';

export const DraftSchema = z.object({
  email_subject: z.string().describe('a short, specific subject line (at most 8 words) that names their project or need; no clickbait, no emoji'),
  email_body: z.string().describe(
    'a plain-text first email, 80 to 130 words: greet them by first name, name ONE concrete detail of their post or job, ' +
    'say in one sentence how the sender would approach it, ask one easy question, sign off as "[Your Name]\\n[Agency]"'),
  linkedin_note: z.string().describe('a LinkedIn connection request note, at most 280 characters, naming their post or need, no pitch, no link'),
  linkedin_dm: z.string().describe('the first LinkedIn message after they accept: 2 to 4 short sentences, one concrete detail of their post, one easy question'),
});
export type Drafts = z.infer<typeof DraftSchema>;

/** What the drafts are written from. */
export interface LeadContext {
  source: 'post' | 'job';
  name: string;
  company: string | null;
  country: string | null;
  headline?: string | null;
  /** buyer | referral | agency_partnership | job board | freelance job ... */
  leadType: string | null;
  lookingFor: string | null;
  need: string | null;
  text: string;
  jobTitle?: string | null;
}

const SYSTEM = `You write first-contact drafts for a performance marketing team based in India that runs Meta (Facebook and Instagram) ads for clients worldwide, as freelancers or as an agency.
The reader posted on LinkedIn that they need this kind of help. Write as a real specialist would: warm, specific, short, in English.
Rules:
- Use ONE concrete detail from their post or job (their product, market, goal, launch, budget, timeline) so it is clearly written for them.
- One easy question that is simple to answer, about their situation.
- No prices, no guarantees, no "I came across your post", no "I hope this finds you well", no hype words (game-changer, skyrocket, 10x), no emoji, no links.
- Never invent results, clients or numbers. Use the placeholders [Your Name] and [Agency]; do not make up a name.
- If they ask on behalf of a client (referral), offer to help their client. If an agency wants a media buyer for its clients, offer white-label support. If it is a freelance or contract job, apply for it as a freelancer or small team, briefly.`;

export async function writeDrafts(llm: Llm, model: string, c: LeadContext): Promise<{ data: Drafts; usd: number }> {
  const first = c.name.trim().split(/\s+/)[0] ?? c.name;
  const user = [
    `Lead: ${c.name} (first name: ${first})${c.company ? `, ${c.company}` : ''}${c.country ? `, ${c.country}` : ''}`,
    c.headline ? `Headline: ${c.headline}` : '',
    c.jobTitle ? `Job title: ${c.jobTitle}` : '',
    `Kind: ${c.source === 'job' ? 'a LinkedIn job listing' : 'a LinkedIn post'}${c.leadType ? `, ${c.leadType}` : ''}${c.lookingFor ? `, wants: ${c.lookingFor}` : ''}`,
    c.need ? `Their need in one line: ${c.need}` : '',
    '',
    c.source === 'job' ? 'Job description:' : 'Their post:',
    c.text.slice(0, 3500),
  ].filter((l) => l !== '').join('\n');
  const r = await llm.json({ model, system: SYSTEM, user, schema: DraftSchema, effort: 'low', maxTokens: 1200 });
  r.data.linkedin_note = fitNote(r.data.linkedin_note);
  return r;
}

/** LinkedIn's connection note holds 300 characters: cut at the last sentence end that fits. */
export function fitNote(note: string, max = 280): string {
  const t = note.replace(/\s+/g, ' ').trim();
  if (t.length <= max) return t;
  const cut = t.slice(0, max);
  const end = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('? '), cut.lastIndexOf('! '));
  return (end > 80 ? cut.slice(0, end + 1) : cut.replace(/\s+\S*$/, '')).trim();
}
