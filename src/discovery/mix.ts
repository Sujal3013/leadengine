// The country mix of the leads (owner, 16 Dec 2026: "40% India and 60% foreign leads while keeping
// the count above 10"). In the three runs of 15-16 Dec, 14 of the 21 leads were Indian.
//
// India (HOME_COUNTRY) may fill HOME_MAX_SHARE of a run's leads. The count comes first: with too few
// leads from abroad, Indian ones fill the run up to LEADS_MIN_PER_RUN. Indian leads past that are
// not lost: they wait as "over_share" in the Posts tab, and the next run takes them first while they
// are fresh enough. No rule here makes foreign leads; finding more of them is the search's work
// (abroad searches and lead values in memory.ts, the phrases in the input file).
//
// HOME_MAX_SHARE=0 (owner, 17 Dec 2026: the team finds Indian leads by hand): no Indian lead at all,
// not even to reach LEADS_MIN_PER_RUN. Mostly the location check has dropped them already; this
// catches the rest, the posts that show the business is in India while the profile says elsewhere.
import type { PostRec } from '../storage/store.ts';

/** Places and money words only a post about work in India carries. */
const IN_INDIA = /\b(mumbai|navi mumbai|delhi|ncr|noida|gurgaon|gurugram|bengaluru|bangalore|hyderabad|pune|chennai|kolkata|ahmedabad|jaipur|indore|lakhs?|lpa|inr)\b|₹|\+91[\s-]?\d/i;

/**
 * A lead from the home country: its author is there, or the post itself shows the business is
 * (15 Dec 2026: a Noida estate agent whose profile says Canada was counted as a Canadian lead).
 * The bare word "India" decides only when the author's country is unknown: a US brand may name it.
 */
export function isHomeLead(home: string, rec: Pick<PostRec, 'country' | 'text'>): boolean {
  if (rec.country === home) return true;
  if (home !== 'IN') return false;
  return IN_INDIA.test(rec.text) || (!rec.country && /\bindia\b/i.test(rec.text));
}

/**
 * The ask itself, to see the same one posted twice: the Noida estate agent of 15 Dec 2026 posted it
 * as a person and as the company page, and became two leads. Null = too short to tell asks apart.
 */
export function askKey(text: string | null | undefined): string | null {
  const t = (text ?? '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
  return t.length >= 120 ? t.slice(0, 300) : null;
}

export interface MixRules { home: string; maxShare: number; minLeads: number }
export interface Mix { abroad: number; unknown: number; home: number; waiting: number; hold: Set<PostRec>; drop: Set<PostRec> }

/** Best first: a buyer's own ask before a recruiter's post, then buying signals, then the newest. */
const better = (a: PostRec, b: PostRec) =>
  Number(b.verdict === 'keep') - Number(a.verdict === 'keep') || b.intent_points - a.intent_points || b.buyer_score - a.buyer_score || b.posted_at.localeCompare(a.posted_at);

/** Which of a run's new leads have to wait. `recs` = posts of authors who are not leads yet. */
export function mixLeads(recs: PostRec[], r: MixRules): Mix {
  // Counted by author: two posts of one person make one lead.
  const people = new Map<string, PostRec[]>();
  for (const p of recs) people.set(p.author_url.toLowerCase(), [...(people.get(p.author_url.toLowerCase()) ?? []), p]);
  const home: PostRec[][] = [];
  let abroad = 0, unknown = 0;
  for (const posts of people.values()) {
    if (posts.some((p) => isHomeLead(r.home, p))) home.push([...posts].sort(better));
    else if (posts.some((p) => p.country)) abroad++;
    else unknown++;
  }
  if (r.maxShare <= 0) return { abroad, unknown, home: 0, waiting: 0, hold: new Set(), drop: new Set(home.flat()) };
  // A lead with no known country fills the count, but is not claimed as a foreign one.
  const byShare = r.maxShare >= 1 ? Infinity : Math.floor((abroad * r.maxShare) / (1 - r.maxShare) + 1e-9);
  const allowed = Math.max(byShare, r.minLeads - abroad - unknown, 0);
  home.sort((a, b) => better(a[0], b[0]));
  const over = home.slice(allowed);
  return { abroad, unknown, home: home.length - over.length, waiting: over.length, hold: new Set(over.flat()), drop: new Set() };
}
