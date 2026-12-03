// Step 1: turn the search (service + keywords + locations) into LinkedIn post queries
// and target countries. Made once per workbook and saved in its Inputs tab, so every
// later run of the same search uses the same queries.
//
// LinkedIn post search matches words, not meaning. So the meaning is put into the
// queries: the planner lists the INDUSTRY ALTERNATIVES for the service (media buyer ->
// paid social specialist, performance marketer, PPC expert, Meta ads manager...) and the
// ways a buyer asks (need / looking for / recommend / hiring), and every alternative gets
// its own query. The buyer gate then judges meaning on what comes back, with the same
// list of alternatives in hand.
//
// Measured on live runs (31 Oct 2026, Dubai/UAE, one month):
//   quoted exact phrase + place          -> 0 posts (18 of 20 queries)
//   OR-groups of terms, with or without place -> 0 posts
//   unquoted keywords + ("Dubai" OR "UAE") -> 10 posts each, newest first, ~40% UAE authors
// So every query is ONE short unquoted keyword set, optionally + the place group.
//
// Two kinds of query, because LinkedIn cannot filter posts by the author's location:
//   place-bound    "need media buyer AND ("Dubai" OR "UAE")"   posts that name a target
//                  place; the most UAE leads per dollar on live runs, so they run first
//   location-free  "need media buyer"   posts found by meaning from anywhere; the author's
//                  PROFILE location decides (no AI call when the author is clearly
//                  elsewhere and the post names no target place). ~3% UAE on a live run.
// Plus the sandhive index (apify.ts), which CAN filter by LinkedIn country.
//
// Buyers ask for a company (agency) OR an individual (freelancer, consultant, expert), so
// the industry terms always cover both kinds, alternating.
import * as z from 'zod';
import type { InputSpec } from '../storage/workbook.ts';
import type { Llm } from './llm.ts';

export interface Plan {
  queries: string[];
  /** Industry alternatives for the service, used by the buyer gate too. */
  terms: string[];
  /** Job titles companies hire for this work in-house (hiring signal). */
  roles: string[];
  /** Problems the service solves, in a business owner's words (pain signal). */
  pains: string[];
  negatives: string[];
  targets: { country: string; city: string | null }[];
  made_at: string;
}

const PlanSchema = z.object({
  service_terms: z.array(z.object({
    term: z.string().describe('1-4 words'),
    provider: z.enum(['company', 'freelancer']).describe('company = an agency or firm; freelancer = an individual expert, consultant, specialist or freelancer'),
  })).describe('industry names for who delivers the service, most used first, about half of each provider kind'),
  intents: z.array(z.string()).describe('1-3 word ways a buyer asks: "need", "looking for", "recommend", "hiring", "anyone know"'),
  phrases: z.array(z.object({
    of: z.string().describe('the user phrase this rewrites'),
    text: z.string().describe("2-5 keywords a buyer's post would contain; no quotes, no Boolean operators, no place names"),
    voice: z.enum(['individual', 'company']),
  })).describe('extra keyword sets in a buyer\'s words, best first'),
  hiring_roles: z.array(z.string()).describe('job titles a company hires in-house to do this work, 1-4 words, most common first'),
  pain_phrases: z.array(z.string()).describe("2-5 keyword sets a business OWNER writes about their own problem that this service solves; no place names"),
  negatives: z.array(z.string()).describe('short phrases that mark a post as a seller advertising themselves'),
  targets: z.array(z.object({
    country: z.string().describe('ISO 3166-1 alpha-2 code, upper case'),
    city: z.string().nullable().describe('city if the user named one, else null'),
  })),
});

const SYSTEM = `You write LinkedIn post search phrases that find BUYERS: people or companies asking, right now, for a service.

LinkedIn post search finds posts containing ALL the given keywords, anywhere in the post. Quotes and OR-groups return nothing, so every search is a short plain keyword set.

service_terms: the names the industry uses for whoever delivers this service, in BOTH provider kinds, because buyers ask for either:
- company: an agency or firm ("meta ads agency", "digital marketing agency", "performance marketing agency", "social media agency")
- freelancer: an individual ("freelance media buyer", "facebook ads expert", "paid social specialist", "ppc consultant", "performance marketer", "meta ads freelancer", "growth marketer")
Cover the real variety the industry uses, even if the user only named one kind. 1-4 words each, most used first, 12-16 terms, about half of each kind.

intents: how a buyer asks, in both voices: "need", "looking for", "recommend", "hiring", "anyone know", "seeking". 1-3 words each.

phrases: extra 2-5 word keyword sets in a buyer's own words, individual voice ("need help with facebook ads") and company voice ("looking for agency partner"). Keep the buyer's side: "looking for an agency", never "agency looking for clients". No place names.

hiring_roles: the job titles companies post when they hire someone in-house to do this work: "digital marketing manager", "paid media specialist", "seo specialist", "social media manager", "performance marketing manager", "media buyer". 6-10 titles. A company hiring for these needs the work done and may outsource it instead.

pain_phrases: what a business owner writes about THEIR OWN problem that this service solves, before they ask anyone: "our ads not converting", "facebook ads stopped working", "cost per lead too high", "website not getting leads", "need more customers", "wasting money on ads". 2-5 words each, 6-10 sets, first person or "our".

Negatives: short phrases only a seller advertising their own services would write ("i help brands", "dm me for", "book a free audit", "we offer").

Targets: every country the user's locations cover, as ISO alpha-2 codes. A city maps to its country and keeps the city name. A region ("GCC", "Europe") expands to its countries.`;

export interface QueryLimits { placeBound: number; locationFree: number }

export async function makePlan(llm: Llm, spec: InputSpec, model: string, limits: QueryLimits, now: Date): Promise<{ plan: Plan; usd: number }> {
  const own = clean(spec.keywords ?? []);
  const user = [
    `Service: ${spec.service ?? '(not given)'}`,
    `User phrases:\n${own.map((k) => `- ${k}`).join('\n') || '(none: derive from the service)'}`,
    `Target locations: ${(spec.locations ?? []).join(', ') || '(anywhere)'}`,
  ].join('\n');
  const { data, usd } = await llm.json({ model, system: SYSTEM, user, schema: PlanSchema, effort: 'medium', maxTokens: 8000 });

  const targets = data.targets
    .map((t) => ({ country: t.country.trim().toUpperCase(), city: t.city?.trim() || null }))
    .filter((t) => /^[A-Z]{2}$/.test(t.country));
  // Freelancer and company terms alternate, so a query limit never cuts one kind out.
  const terms = interleave(
    clean(data.service_terms.filter((s) => s.provider === 'freelancer').map((s) => s.term.toLowerCase())),
    clean(data.service_terms.filter((s) => s.provider === 'company').map((s) => s.term.toLowerCase())),
  );
  const roles = clean(data.hiring_roles.map((s) => s.toLowerCase()));
  const pains = clean(data.pain_phrases.map((s) => s.toLowerCase()));
  const askSets = semanticSets(own, terms, clean(data.intents.map((s) => s.toLowerCase())), data.phrases.map((p) => p.text));
  const keywordSets = signalSets(askSets, roles, pains);
  const plan: Plan = {
    queries: buildQueries(keywordSets, spec.locations ?? [], limits),
    terms,
    roles,
    pains,
    negatives: clean(data.negatives.map((n) => n.toLowerCase())),
    targets,
    made_at: now.toISOString(),
  };
  if (plan.queries.length === 0) throw new Error('the planner produced no queries');
  return { plan, usd };
}

const MAX_PLACES = 2;

function clean(a: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const s of a.map((x) => x.replace(/["()]/g, '').replace(/\b(AND|OR|NOT)\b/g, ' ').replace(/\s+/g, ' ').trim()).filter(Boolean)) {
    if (!seen.has(s.toLowerCase())) { seen.add(s.toLowerCase()); out.push(s); }
  }
  return out;
}

/**
 * The keyword sets to search, in order:
 *   1. the user's own phrases, as given
 *   2. one set per industry alternative, each paired with a different way of asking
 *      ("need" + "paid social specialist", "looking for" + "performance marketer"...),
 *      so every alternative is searched at least once
 *   3. the planner's extra phrases
 */
export function semanticSets(own: string[], terms: string[], intents: string[], phrases: string[]): string[] {
  const asks = intents.length ? intents : ['need', 'looking for', 'recommend', 'hiring'];
  const combos = terms.map((term, i) => `${asks[i % asks.length]} ${term}`);
  return clean([...own, ...combos, ...phrases]);
}

export function interleave<T>(a: T[], b: T[]): T[] {
  const out: T[] = [];
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    if (i < a.length) out.push(a[i]);
    if (i < b.length) out.push(b[i]);
  }
  return out;
}

/**
 * Place-bound queries first: on live runs they brought the most target-country leads per
 * dollar. Then location-free queries, found by meaning from anywhere, where the author's
 * profile location decides (only ~3% UAE authors on a live run, so fewer of them).
 * Place names stay quoted so "Abu Dhabi" is one term.
 */
export function buildQueries(sets: string[], locations: string[], limits: QueryLimits): string[] {
  const kw = clean(sets);
  const places = clean(locations).slice(0, MAX_PLACES);
  if (places.length === 0) return kw.slice(0, limits.placeBound + limits.locationFree);
  const where = ` AND (${places.map((p) => `"${p}"`).join(' OR ')})`;
  return [...kw.slice(0, limits.placeBound).map((k) => k + where), ...kw.slice(0, limits.locationFree)];
}

/** The plain keyword sets behind a plan's queries, place group removed. */
export const keywordSetsOf = (queries: string[]) => [...new Set(queries.map((q) => q.replace(/ AND \(".+"\)$/, '')))];

/** A place-bound query names the target places; the others search everywhere. */
export const isPlaceBound = (q: string) => / AND \(".+"\)$/.test(q);

/**
 * The three kinds of buyer signal, mixed so any query limit keeps all three:
 *   ask     "need freelance media buyer"         asking for an agency or freelancer
 *   hiring  "hiring paid media specialist"       a company hiring for this work in-house
 *   pain    "our ads not converting"             an owner describing the problem
 * Asks lead (two of every four), then hiring and pain take turns.
 */
export function signalSets(asks: string[], roles: string[], pains: string[]): string[] {
  const hiring = roles.map((r) => `hiring ${r}`);
  const out: string[] = [];
  let a = 0, h = 0, p = 0;
  while (a < asks.length || h < hiring.length || p < pains.length) {
    if (a < asks.length) out.push(asks[a++]);
    if (a < asks.length) out.push(asks[a++]);
    if (h < hiring.length) out.push(hiring[h++]);
    if (p < pains.length) out.push(pains[p++]);
  }
  return clean(out);
}
