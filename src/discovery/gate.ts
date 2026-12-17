// Step 3: read each WHOLE post the way a person would.
//   - What is the post about, and how close is that to the service and the user's
//     phrases (counting the industry's other names for it)?        -> relevance_score
//   - Who is the author: a buyer, a company hiring for itself, a job board / recruiter
//     reposting someone else's job, a seller, a job seeker?          -> author_role
//   - Do they want an agency, a freelancer, either, or an employee?  -> provider_sought
//   - How strong and current is the ask?                             -> buyer_score
//   - Where is the author based, and where is the work needed now?   -> countries
// Replaces the old tool's regex gates, which matched words, not meaning.
import * as z from 'zod';
import type { Post } from './apify.ts';
import { CHECKLIST, LEAD_TYPES, type CheckKey } from './intent.ts';
import type { Llm } from './llm.ts';

export const AUTHOR_ROLES = ['buyer', 'hiring_company', 'job_board_or_recruiter', 'seller', 'job_seeker', 'other'] as const;

export const GateSchema = z.object({
  is_english: z.boolean().describe('the post is written in English'),
  relevance_score: z.number().describe('0-100: how closely the WHOLE post is about this service (or one of its industry names) and the user phrases, regardless of who wrote it'),
  author_role: z.enum(AUTHOR_ROLES).describe(
    'buyer = the author (a person or their own company) wants the service done for them; ' +
    'hiring_company = the author hires for their OWN company; ' +
    'job_board_or_recruiter = a jobs page, recruiter or agency posting a role for ANOTHER company; ' +
    'seller = advertising their own services; job_seeker = offering themselves for work; other'),
  signal: z.enum(['ask', 'hiring', 'pain', 'none']).describe('ask = asks for an agency, freelancer or recommendation; hiring = the author\x27s OWN company hires in-house for this work; pain = a business owner describes their OWN current problem this service solves; none'),
  provider_sought: z.enum(['agency', 'freelancer', 'either', 'employee', 'none']).describe('who they want to do the work'),
  is_buyer: z.boolean().describe('author_role is buyer or hiring_company and they want this service'),
  self_promo: z.boolean().describe('the author is advertising their own services (a seller)'),
  fulltime_job: z.boolean().describe('a salaried in-house job advert'),
  post_kind: z.enum(['request', 'tips_or_opinion', 'self_promotion', 'job_ad', 'announcement', 'other']).describe(
    'what the post IS: request = the author asks for someone or something; tips_or_opinion = advice, lessons, a hot take or ' +
    'engagement bait written for an audience (an influencer or marketer sharing tips), with nobody being asked for; ' +
    'self_promotion = selling own services; job_ad = a job advert; announcement = news about the author or company; other'),
  large_company: z.boolean().describe('the company that is hiring or buying is a large corporation, multinational or big agency network (Dentsu, WPP, Publicis, a Fortune 500 brand, 1,000+ staff)'),
  employment_contract: z.boolean().describe('the role is a salaried EMPLOYEE position on fixed-term, temporary, contract or cover terms with that company, not freelance, project or agency work'),
  local_provider_required: z.boolean().describe(
    'true when the post requires the provider (person or agency) to be in a given place: based in / located in / from a city, ' +
    'country or region ("agency based in Cairo", "Egyptian agency", "local agency", "based in the US, CA or EU", "LATAM only"), or to work ' +
    'on-site, hybrid or in person, or to live in a certain time zone. false when remote work from anywhere is fine, or when the place ' +
    'named is only where the CLIENT\'s business or market is ("our Dubai store", "campaigns for the Saudi market"). Also false when the place is only ' +
    'a wish ("local preferred", "ideally London based"), or when EXPERIENCE of a market or its rules is asked for ("experience running ads in Australia")'),
  required_place: z.string().nullable().describe('the place the provider must be in, in a few words, when local_provider_required; else null'),
  required_country: z.string().nullable().describe('ISO alpha-2 country of required_place when it is one country (e.g. "IN" for "an agency in Gurgaon"); null for a region or several countries, or when nothing is required'),
  languages_required: z.array(z.string()).describe(
    'ISO 639-1 codes of the languages the provider MUST speak or write ("Arabic-speaking", "fluent Spanish", "native German", ' +
    '"Bahasa required"); empty when none is required. Include "en" only when English is explicitly required'),
  hire_type: z.enum(['freelance_or_project', 'agency_or_partner', 'employee_permanent', 'employee_contract', 'unclear']).describe(
    'how the work would be given: freelance_or_project = a freelancer, contractor or consultant paid per project, retainer or hour; ' +
    'agency_or_partner = an agency or partner firm; employee_permanent = a salaried employee joining the team (full-time or part-time, ' +
    '"join our team", monthly salary, working hours, benefits); employee_contract = a salaried employee on a fixed-term or temporary ' +
    'contract; unclear = the post does not say'),
  restricted_business: z.enum(['none', 'gambling', 'illegal', 'mixed_includes_gambling', 'high_risk']).describe(
    'the business the ads work is FOR: gambling = casino, betting, sportsbook, iGaming, poker, lottery, sweepstakes casino; ' +
    'illegal = scams, fake or counterfeit goods, drugs, weapons, piracy, or a scheme the post itself shows to be unlicensed or fraudulent; ' +
    'mixed_includes_gambling = an agency or employer whose named clients or sectors include gambling among others; ' +
    'high_risk = legal but high-risk sectors: forex, CFD, crypto or futures trading, binary options, nutra / COD supplements (NOT gambling, NOT illegal); ' +
    'none otherwise'),
  other_platform_only: z.boolean().describe('true when the ads work asked for is ONLY on platforms other than Meta (LinkedIn Ads, Google Ads, TikTok, Amazon, programmatic, SEO) and Facebook / Instagram / Meta is not part of it; false when Meta is included or the platform is not named'),
  matched_phrase: z.string().nullable().describe('the user phrase this post matches IN MEANING (copy it exactly), or null if none does'),
  buyer_score: z.number().describe('0-100: how strong and current the buying intent is for this service'),
  need: z.string().describe('one short line: what they need'),
  // .catch: a word outside the list ("agency or freelance") used to fail the whole answer, and the post
  // was lost as "AI could not judge": two good asks of 3 Dec 2026, found again in the team's own list.
  engagement: z.enum(['agency', 'freelance', 'fulltime', 'advice', 'unclear']).catch('unclear'),
  urgency: z.enum(['high', 'medium', 'low']),
  company: z.string().nullable().describe("the author's company name, if the post or headline shows it"),
  author_country: z.string().nullable().describe('ISO alpha-2 country where the AUTHOR or their company is based, only if the text says so'),
  post_country: z.string().nullable().describe('ISO alpha-2 country where the work, business or job is NOW. Not a place of future plans, expansion or a client list.'),
  reason: z.string().describe('one sentence explaining the decision'),
  checks: z.object(Object.fromEntries(CHECKLIST.map((c) => [c.key, z.boolean().describe(c.ask)])) as Record<CheckKey, z.ZodBoolean>)
    .describe('yes/no buying signals, each true only when the post or headline clearly shows it'),
  lead_type: z.enum(LEAD_TYPES).describe(
    'brand_buyer = a business wants this work done for itself; problem_advertiser = already advertising and unhappy with results or the current provider; ' +
    'new_launch = a new brand, store or product launching that needs ads; agency_partnership = an agency or consultant wants a freelance media buyer or white-label partner for THEIR clients; ' +
    'referral = asking on behalf of someone else, or recommending a provider; recruitment = a salaried job; seller = promoting their own services; other'),
  evidence: z.string().describe('the 1-3 short phrases from the post that prove the true checks, quoted, separated by " | "; empty if none'),
  first_dm: z.string().describe('only for a buyer (wants_outside_help or a problem_advertiser): a 1-2 sentence first LinkedIn message in English from a Meta ads specialist that names one concrete detail of THIS post and asks one easy question. No hype, no prices, no "I came across your post". Else empty.'),
});
export type GateResult = z.infer<typeof GateSchema>;

const SYSTEM = (service: string, phrases: string[], terms: string[], sellerHints: string[], roles: string[], pains: string[]) => `You screen LinkedIn posts for someone who sells this service: ${service}.
The buyer phrases they search for:
${phrases.map((p) => `- ${p}`).join('\n') || '- (none given: judge against the service)'}
The service goes by other names in the industry, for agencies and for freelancers alike; treat them as the same thing:
${terms.join(', ') || '(none listed)'}

Read the WHOLE post, not single words.

relevance_score (0-100): how closely the whole post is about this service or one of its names, whoever wrote it. 80+ squarely about this service, including hiring someone in-house to do exactly this work ("hiring a performance marketing specialist"); 50-79 this service is a clear part of the post (a marketing hire whose job includes running paid ads); 30-49 a neighbouring marketing service (PR, design, SEO, content only); 0-29 another topic (sales jobs, construction, AI tools...).

author_role:
- buyer: a founder, owner, manager or individual who wants the service done for them or their own business ("I need someone to run our Facebook ads", "can anyone recommend a performance marketing agency?").
- hiring_company: the author hires for their OWN company ("we're hiring a media buyer to join our team").
- job_board_or_recruiter: a jobs page, recruiter or staffing agency posting a role at ANOTHER company ("XYZ is hiring", "Apply here", "UAE jobs"). These are not buyers.
- seller: advertising their own services, results or availability, including agencies looking for clients.
- job_seeker: offering themselves for work.
Same words, opposite sides: "looking for a media buyer" from a brand is a buyer; from a jobs page it is a job board.
Phrases sellers often use (a hint, not proof: job posts also say "we offer"): ${sellerHints.join(", ") || "(none)"}.

provider_sought: agency, freelancer, either, employee (an in-house hire), or none. Freelancers and agencies are equally valid buyers' asks.

signal: the kind of buying signal, if any.
- ask: the author asks for an agency, a freelancer, a consultant or a recommendation.
- hiring: the author's OWN company is hiring in-house for this work (job titles such as: ${roles.join(", ") || "(none listed)"}). They need the work done and may outsource it. Never set it for recruiters or job boards.
- pain: a business owner or manager describes a CURRENT problem in THEIR OWN business that this service solves (such as: ${pains.join(", ") || "(none listed)"}), e.g. "our Facebook ads stopped converting this month". A seller writing about other people's problems ("most business owners' ads fail…") is a seller, not pain.
- none: no buying signal.

buyer_score: 80-100 explicit, current ask for an agency or freelancer; 60-79 a softer ask, or the author's own company hiring for exactly this work; 50-65 an owner's clear, current pain this service fixes; 40-59 indirect; 0-39 no buying signal.
matched_phrase: the user phrase whose meaning this post matches best (an industry name counts), copied exactly, or null.
author_country is where the author is based. post_country is where the work, business or job is NOW: "agency in Abu Dhabi" or "our Dubai store" count; "future expansion into Dubai" and "clients across the GCC" do not.

checks: answer each one strictly from the post and headline; when unsure, false. A seller's post gets false everywhere, even if it says "DM me" or names problems: those are about other people's ads, not their own. A salaried in-house job is never wants_outside_help.
lead_type: an agency asking for a media buyer to serve its clients is agency_partnership, not brand_buyer.
The seller wants freelance, project or agency work, never a job: hire_type is employee_permanent or employee_contract whenever someone would join the team as an employee, whatever words the post uses ("hiring", "position", "role").
The seller never takes gambling (casino, betting, iGaming, sweepstakes) or illegal work: set restricted_business from the business the ads are for, also when the post only says "gambling" in its title or names gambling among an agency's client sectors. Forex, CFD, crypto or futures trading and nutra / COD supplements are high_risk, never gambling or illegal unless the post shows fraud.
The seller works remotely from India, in English and Hindi. local_provider_required is about where the PROVIDER must be ("agency based in Cairo", "on-site in Dubai", "LATAM only"), not where the client's business or market is ("our Dubai store", "ads for the Saudi market" are fine). languages_required lists only languages the provider must use ("Arabic-speaking media buyer"); the language the post is written in is not a requirement.
first_dm: write it as the specialist would, warm and specific, e.g. "Congrats on the upcoming launch of the candle store. Are you planning to start with Instagram or Facebook first?"`;

export async function classify(llm: Llm, post: Post, service: string, phrases: string[], terms: string[], model: string, sellerHints: string[] = [], roles: string[] = [], pains: string[] = []): Promise<{ data: GateResult; usd: number }> {
  const a = post.author;
  const user = [
    `Author: ${a.name} (${a.type === 'company' ? 'company page' : 'person'})`,
    a.headline ? `Headline: ${a.headline}` : '',
    a.companyName ? `Current company (from profile): ${a.companyName}` : '',
    a.locationText ? `Profile location: ${a.locationText}` : '',
    post.postedAt ? `Posted: ${post.postedAt}` : '',
    '',
    'Post:',
    post.text.slice(0, 6000),
  ].filter((l) => l !== '').join('\n');
  const r = await llm.json({ model, system: SYSTEM(service, phrases, terms, sellerHints, roles, pains), user, schema: GateSchema, effort: 'low', maxTokens: 2048 });
  const iso = (v: string | null) => v?.trim().toUpperCase().match(/^[A-Z]{2}$/)?.[0] ?? null;
  const pct = (n: number) => Math.max(0, Math.min(100, Math.round(n)));
  r.data.buyer_score = pct(r.data.buyer_score);
  r.data.relevance_score = pct(r.data.relevance_score);
  r.data.author_country = iso(r.data.author_country);
  r.data.post_country = iso(r.data.post_country);
  r.data.matched_phrase = r.data.matched_phrase?.trim() || null;
  r.data.checks ??= {} as GateResult['checks'];
  r.data.evidence = r.data.evidence?.trim() ?? '';
  r.data.first_dm = r.data.first_dm?.trim() ?? '';
  return r;
}
