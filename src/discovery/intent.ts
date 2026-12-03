// Buyer intent, in two parts:
//   prefilter  free word rules that drop the posts nobody needs an AI to read: job
//              seekers, recruiters' CV requests, sellers pitching, courses. Runs before
//              the AI call, so they cost nothing.
//   points     the AI answers a yes/no checklist about the post; the points are added up
//              here, in code, so the score is the same every time and shows its reasons.
//
// The checklist and the weights come from a review of real client posts (Nov 2026):
// the best prospects are owners describing their own business and a concrete need,
// asking for OUTSIDE help, often with a budget, a date or an invitation to talk.

// ------------------------------------------------------------------ prefilter

export interface Prefiltered { verdict: 'pre_job' | 'pre_seller' | 'pre_training'; reason: string }

// A buyer's ask anywhere in the post sends it to the AI whatever else it says:
// "hiring a freelance media buyer", "looking for someone to run our ads".
const ASK = /\b(looking for|need(ed|s)?|seeking|searching for|hiring|recommend(ations?)?|anyone know|suggest)\b[^.?!\n]{0,60}\b(freelancers?|agency|agencies|media buyers?|experts?|specialists?|consultants?|someone|somebody|marketers?|partners?|managers?|help)\b/i;
// Outside work, not a salaried job: "Apply now: freelance Meta ads specialist" is a buyer.
const OUTSIDE = /\b(freelance|freelancer|agency|retainer|contract basis|project[- ]basis|per project|part[- ]time consultant)\b/i;

const JOB_SEEKER = /#?\bopen ?to ?work\b|\bseeking (a )?(new )?(job|employment|role|position)\b|\bactively looking for (a )?(new )?(job|role|work|position|opportunit)/i;
const RECRUITER = /\b(send|share|drop|email) (us |me )?(your|ur) (updated )?(cv|resume|résumé)\b|\bctc\b|\bsalary package\b|\bwalk[- ]?in (interview|drive)\b|\bimmediate joiners?\b|\bjob (vacancy|vacancies|opening)\b|\byears of experience required\b/i;
const SELLER = /\b(i|we) (offer|provide) (meta|facebook|fb|instagram|digital|performance|paid|marketing|ads?|social|media buying|lead gen)|\b(i|we) help (brands|businesses|companies|founders|clients|coaches|e-?commerce|d2c|you)\b|\bdm me (for|to get|to book)\b|\bbook (a|your) (free )?(call|audit|consultation|strategy call|discovery call)\b|\blooking for (new )?clients\b|\b(seeking|taking on) new clients\b|\bavailable for (freelance )?(new )?(work|projects)\b|\bopen for (new )?(projects|clients)\b/i;
const TRAINING = /\b(meta|facebook|fb|instagram|google)? ?ads (course|masterclass|bootcamp|training|cohort)\b|\b(marketing|media buying) (course|masterclass|bootcamp|cohort)\b|\benrol+(ment)? (now|today|open)\b|\bjoin (my|our) (free )?(webinar|masterclass|cohort|workshop|bootcamp)\b/i;
// "Are you getting clicks but no sales? ... DM me": a seller's hook, written to the reader.
const HOOK = /\b(are you|is your|do you|struggling (with|to)|tired of)\b[^?]{0,120}\?/i;
const CTA = /\b(dm me|message me|comment ["“]?\w+["”]?|link in (bio|comments)|book a|let'?s talk|reach out to me|inbox me)\b/i;

/** A post the word rules can drop on their own, or null to let the AI read it. */
export function prefilter(text: string): Prefiltered | null {
  const t = text.replace(/\s+/g, ' ');
  if (ASK.test(t)) return null;
  if (JOB_SEEKER.test(t)) return { verdict: 'pre_job', reason: `job seeker: "${hit(t, JOB_SEEKER)}"` };
  if (RECRUITER.test(t) && !OUTSIDE.test(t)) return { verdict: 'pre_job', reason: `salaried job post: "${hit(t, RECRUITER)}"` };
  if (TRAINING.test(t)) return { verdict: 'pre_training', reason: `course or training: "${hit(t, TRAINING)}"` };
  if (SELLER.test(t)) return { verdict: 'pre_seller', reason: `seller offering services: "${hit(t, SELLER)}"` };
  if (HOOK.test(t.slice(0, 300)) && CTA.test(t)) return { verdict: 'pre_seller', reason: `seller hook to the reader + call to action: "${hit(t, CTA)}"` };
  return null;
}

const hit = (t: string, re: RegExp) => t.match(re)?.[0].trim() ?? '';

// ------------------------------------------------------------------ points

export const CHECKLIST = [
  { key: 'wants_outside_help', points: 4, label: 'wants outside help', ask: 'The author wants an OUTSIDE freelancer, agency or consultant (not a salaried employee) to do paid ads / media buying for them or their business.' },
  { key: 'decision_maker', points: 3, label: 'decision-maker', ask: 'The author is a founder, co-founder, owner, CEO, director or head of the business that needs the work (post or headline).' },
  { key: 'own_business', points: 2, label: 'describes own business', ask: 'The post describes the author\'s OWN brand, store, product or company ("our skincare brand", "my Shopify store").' },
  { key: 'paid_engagement', points: 2, label: 'paid engagement', ask: 'It mentions freelance, project-based, retainer, contract, part-time, monthly fee or other paid outside work.' },
  { key: 'specific_problem', points: 2, label: 'specific problem or goal', ask: 'The author names a concrete problem or goal in THEIR OWN ads or growth (ROAS dropped, clicks but no sales, poor lead quality, scaling, agency not delivering).' },
  { key: 'budget_or_timing', points: 2, label: 'budget / timing', ask: 'It gives a budget, ad spend, fee, start date, launch date or urgency ("start immediately", "launching next month").' },
  { key: 'invites_contact', points: 2, label: 'invites contact', ask: 'The author invites a DM, call, meeting, proposal or comments from providers.' },
  { key: 'asks_for_proof', points: 1, label: 'asks for proof', ask: 'The author asks providers for case studies, portfolio, results, ROAS/CPL, rates or commercials.' },
  { key: 'service_match', points: 1, label: 'Meta ads match', ask: 'The work named is Meta / Facebook / Instagram ads (or media buying that includes them). False for paid ads in general, and for LinkedIn Ads, Google Ads or TikTok work.' },
] as const;

export type CheckKey = (typeof CHECKLIST)[number]['key'];
export type Checks = Partial<Record<CheckKey, boolean>>;
export const MAX_POINTS = CHECKLIST.reduce((a, c) => a + c.points, 0);

export const LEAD_TYPES = ['brand_buyer', 'problem_advertiser', 'new_launch', 'agency_partnership', 'referral', 'recruitment', 'seller', 'other'] as const;
export type LeadType = (typeof LEAD_TYPES)[number];

export type Tier = 'hot' | 'strong' | 'review' | 'low';

export function score(checks: Checks | null | undefined, leadType?: string | null): { points: number; tier: Tier; signals: string } {
  const yes = CHECKLIST.filter((c) => checks?.[c.key] === true);
  const points = yes.reduce((a, c) => a + c.points, 0);
  let tier: Tier = points >= 12 ? 'hot' : points >= 8 ? 'strong' : points >= 5 ? 'review' : 'low';
  // Someone asking on behalf of another person: worth a look, never top of the list.
  if (leadType === 'referral' && (tier === 'hot' || tier === 'strong')) tier = 'review';
  return { points, tier, signals: yes.map((c) => `${c.label} +${c.points}`).join(' · ') };
}
