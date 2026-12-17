// What the search learned from its earlier runs (owner, 15 Dec 2026: "learn from the previous runs
// to enhance the search"). Until then a run remembered its posts, but searched the same phrases
// the same way every time, whatever they had brought.
//
//   before a run   phrases that make leads are searched first and deeper, dry ones shallower
//   after a run    each search's result is added up; trial phrases are promoted or retired; broad
//                  phrases get a topic word when the stored posts show it costs no lead
//   once a day     Claude reads how real buyers worded their asks and proposes new phrases. Each is
//                  first checked against every stored post (free), then searched on a small trial
//
// Code decides everything that costs money; the AI only proposes. The memory sits next to the
// workbook (<workbook>.memory.json), so GitHub Actions carries it in the encrypted state. It holds
// phrases and counts only, never a name: learned phrases show on the public Actions page.
import { readFile, rename, writeFile } from 'node:fs/promises';
import * as z from 'zod';
import type { PostRec } from '../storage/store.ts';
import type { Llm } from './llm.ts';
import { isHomeLead } from './mix.ts';

export interface SearchLog {
  runs: number;
  empty: number;
  /** Posts this search returned that were new to the run, also when another phrase found them too. */
  posts: number;
  leads: number;
  value: number;
  /** The last search returned as many posts as it was allowed: there may be more. */
  full: boolean;
  last_at: string;
  last_lead_at?: string;
}
export interface LearnedPhrase { phrase: string; why: string; state: 'trial' | 'proven' | 'retired'; added_at: string; note?: string }
export interface SearchMemory {
  version: 1;
  runs: number;
  updated_at: string;
  suggested_at?: string;
  /** By search as sent: "\"hiring a freelance\" AND (\"ads\" OR \"marketing\")". */
  searches: Record<string, SearchLog>;
  learned: LearnedPhrase[];
  /** Topic words the stored posts taught for a broad phrase (the input's query_with_any wins). */
  narrowed: Record<string, { words: string[]; at: string; why: string }>;
  /** LinkedIn answered a narrowed search with posts on the topic: learned narrowing may be used. */
  narrowing_works?: boolean;
  /** Phrases searched without the home country's words, because its posts filled their cap. */
  abroad?: Record<string, { at: string; why: string }>;
  /** LinkedIn honours NOT (...): true / false once seen live. Until then one phrase tries it. */
  abroad_works?: boolean;
  /** The values in `searches` count a home lead as half (they counted it full before 16 Dec 2026). */
  home_weighted?: boolean;
  /** Home leads were taken out of `searches` when they stopped counting (forgetHome, 17 Dec 2026). */
  home_forgotten?: boolean;
}
export interface MemoryFile { data: SearchMemory; save(): Promise<void> }

export const emptyMemory = (): SearchMemory => ({ version: 1, runs: 0, updated_at: '', searches: {}, learned: [], narrowed: {} });

/** Reads the memory; none yet = empty. A damaged file is set aside, never overwritten, and never stops a run. */
export async function openMemory(path: string): Promise<MemoryFile> {
  let data = emptyMemory();
  try {
    data = { ...data, ...JSON.parse(await readFile(path, 'utf8')) };
  } catch (e: any) {
    if (e?.code !== 'ENOENT') await rename(path, `${path}.bad`).catch(() => {});
  }
  return {
    data,
    async save() {
      await writeFile(`${path}.tmp`, JSON.stringify(data, null, 1));
      await rename(`${path}.tmp`, path);
    },
  };
}

// ------------------------------------------------------------------ words, as LinkedIn matches them

const DROPPED = new Set(['a', 'an', 'the', 'to', 'for', 'our', 'is', 'are', 'we']);
/**
 * LinkedIn matches word stems and skips small words: on 12-15 Dec 2026 "hiring a digital marketer"
 * returned "Hiring: Digital Marketing Executive". Rough, and enough to compare phrases.
 */
export function stems(text: string): string[] {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim().split(' ').filter((w) => w && !DROPPED.has(w)).map((w) => {
    for (const end of ['ings', 'ing', 'ers', 'er', 'ed', 's']) if (w.endsWith(end) && w.length - end.length >= 4) return w.slice(0, -end.length);
    return w;
  });
}
/** `part` stands in `whole` as one run of words. */
export const within = (part: string[], whole: string[]): boolean =>
  part.length > 0 && whole.some((_, i) => i + part.length <= whole.length && part.every((w, j) => whole[i + j] === w));

const plain = (q: string) => q.replace(/ (AND|NOT) \(.+\)$/, '').replace(/"/g, '').replace(/\s+/g, ' ').trim().toLowerCase();

// ------------------------------------------------------------------ what a search was worth

/**
 * A buyer's ask counts full; a job board post, a known author's new ask and an in-house hire count
 * less. So does a lead from the home country (home_lead, over_share): counted alike, the search kept
 * moving its money to the phrases Indian buyers use (owner, 16 Dec 2026: 60% of the leads from abroad).
 */
const VALUE: Record<string, number> = { keep: 1, job_board: 0.5, repeat_author: 0.5, home_lead: 0.5, over_share: 0.5, hiring_lead: 0.25 };
export const valueOf = (verdict: string): number => VALUE[verdict] ?? 0;
/** Not judged (yet): says nothing about the phrase. */
export const UNREAD = new Set(['unclassified', 'needs_ai', 'needs_profile']);

/**
 * The record a search is kept under: as sent, less its NOT (...) part. Since 17 Dec 2026 every phrase
 * leaves out the India words (HOME_MAX_SHARE=0); keyed as sent, each would have started over with no
 * record, and the dry phrases held back for weeks would have been bought in full again.
 */
export const recordKey = (sent: string): string => sent.replace(/ NOT \(.+\)$/, '');

export interface Yield { posts: number; leads: number; value: number }
/** Stored posts (first finder only) and the memory (every finder), whichever knows more. */
export function recordOf(sent: string, history: Map<string, Yield>, mem: SearchMemory | undefined): Yield {
  const h = history.get(recordKey(sent)), m = mem?.searches[recordKey(sent)];
  return { posts: Math.max(h?.posts ?? 0, m?.posts ?? 0), leads: Math.max(h?.leads ?? 0, m?.leads ?? 0), value: Math.max(h?.value ?? 0, m?.value ?? 0) };
}

/** Expected value per post. A phrase with no record starts between the proven and the dry ones. */
export const promise = (r: Yield): number => (r.value + 0.5) / (r.posts + 20);

const DEEPER_MAX = 100;
/** Twice the posts for a phrase that makes leads (2+, one per 20 posts) and filled its cap last time. */
export const deeper = (cap: number, r: Yield, log: SearchLog | undefined): number =>
  log?.full && r.value >= 2 && r.value / r.posts >= 0.05 ? Math.max(cap, Math.min(cap * 2, DEEPER_MAX)) : cap;

/** The learned phrases to search now, quoted like the input's. */
export const activeLearned = (mem: SearchMemory): LearnedPhrase[] => mem.learned.filter((l) => l.state !== 'retired');

// ------------------------------------------------------------------ after a run

export interface RunSearch { sent: string; verdicts: string[]; returned: number; full: boolean }

/** Adds a run's searches to the memory and settles the trials. Returns what changed, in plain words. */
export function rememberRun(mem: SearchMemory, searches: RunSearch[], now: Date): string[] {
  const at = now.toISOString();
  const news: string[] = [];
  mem.runs++;
  mem.updated_at = at;
  for (const s of searches) {
    const log = (mem.searches[recordKey(s.sent)] ??= { runs: 0, empty: 0, posts: 0, leads: 0, value: 0, full: false, last_at: at });
    const read = s.verdicts.filter((v) => !UNREAD.has(v));
    const value = read.reduce((a, v) => a + valueOf(v), 0);
    log.runs++;
    if (s.returned === 0) log.empty++;
    log.posts += read.length;
    log.leads += read.filter((v) => valueOf(v) > 0).length;
    log.value += value;
    log.full = s.full;
    log.last_at = at;
    if (value > 0) log.last_lead_at = at;
  }
  for (const l of mem.learned) {
    const log = mem.searches[`"${l.phrase}"`];
    if (l.state !== 'trial' || !log) continue;
    if (log.value >= 0.5) {
      Object.assign(l, { state: 'proven', note: `${log.leads} leads from ${log.posts} posts` });
      news.push(`"${l.phrase}" proved itself (${l.note}): searched in full from now on`);
    } else if (log.posts >= 30 || log.runs >= 14) {
      Object.assign(l, { state: 'retired', note: `${log.leads} leads from ${log.posts} posts in ${log.runs} runs` });
      news.push(`"${l.phrase}" dropped (${l.note})`);
    }
  }
  return news;
}

// ------------------------------------------------------------------ topic words for broad phrases

/**
 * A broad phrase (40+ read posts, 60%+ about something else) gets two topic words when the stored
 * posts say they would have kept every lead it made and bought at most half the posts. Only once
 * a live narrowed search has worked; one phrase's words are learned once.
 */
export function learnNarrowing(mem: SearchMemory, posts: PostRec[], words: string[], own: Set<string>, now: Date): string[] {
  if (!mem.narrowing_works) return [];
  const news: string[] = [];
  const by = new Map<string, PostRec[]>();
  for (const p of posts) if (p.query.startsWith('"') && !p.query.includes(' AND ') && !UNREAD.has(p.verdict)) by.set(p.query, [...(by.get(p.query) ?? []), p]);
  for (const [q, all] of by) {
    const key = plain(q);
    if (own.has(key) || mem.narrowed[key] || all.length < 40 || all.filter((p) => p.verdict === 'off_topic').length < all.length * 0.6) continue;
    const texts = all.map((p) => ({ s: stems(p.text), v: valueOf(p.verdict) }));
    const total = texts.reduce((a, t) => a + t.v, 0);
    let best: { pair: string[]; n: number } | null = null;
    for (let i = 0; i < words.length; i++) for (let j = i + 1; j < words.length; j++) {
      const pair = [words[i], words[j]];
      const hit = texts.filter((t) => pair.some((w) => within(stems(w), t.s)));
      if (hit.reduce((a, t) => a + t.v, 0) < total - 1e-9 || hit.length === 0 || hit.length > all.length / 2) continue;
      if (!best || hit.length < best.n) best = { pair, n: hit.length };
    }
    if (!best) continue;
    const why = `${best.n} of ${all.length} stored posts, every lead kept`;
    mem.narrowed[key] = { words: best.pair, at: now.toISOString(), why };
    news.push(`"${key}" now needs "${best.pair.join('" or "')}" in the post (${why})`);
  }
  return news;
}

// ------------------------------------------------------------------ searches without the home country

/**
 * India words for NOT (...). On the stored posts of Nov-Dec 2026 these five are in about 29% of the
 * Indian authors' posts and in 1% of the others'. Few on purpose: LinkedIn may refuse long queries.
 */
export const HOME_WORDS: Record<string, string[]> = { IN: ['India', 'Mumbai', 'Delhi', 'Noida', 'Bengaluru'] };
const hasAny = (text: string, words: string[]) => words.some((w) => new RegExp(`\\b${w}\\b`, 'i').test(text));

/**
 * The search with the home country's words ruled out: for every phrase when no lead from there is
 * wanted (`every`, HOME_MAX_SHARE=0), else when the memory says so for this phrase. `trial` = the
 * phrase that tries the form while LinkedIn has not been seen to take it.
 */
export function abroadQuery(sent: string, mem: SearchMemory | undefined, home: string, every = false, trial?: string): string {
  const words = HOME_WORDS[home];
  const key = plain(sent);
  if (!mem || !words || mem.abroad_works === false || (!every && !mem.abroad?.[key])) return sent;
  // Not seen live yet: only one phrase tries it, so a refusal costs one search, not many.
  if (!mem.abroad_works && (Object.keys(mem.abroad ?? {})[0] ?? trial) !== key) return sent;
  return `${sent} NOT (${words.map((w) => `"${w}"`).join(' OR ')})`;
}

/**
 * A phrase that filled its cap while a quarter or more of its posts name India is searched without
 * those words from then on: the cap then reaches posts from abroad it was cut off from. A phrase
 * below its cap already returns everything, so there it would only lose Indian leads.
 */
export function learnAbroad(mem: SearchMemory, searches: { sent: string; full: boolean; texts: string[] }[], home: string, now: Date): string[] {
  const words = HOME_WORDS[home];
  if (!words) return [];
  const news: string[] = [];
  const tried = searches.filter((s) => s.sent.includes(' NOT ('));
  const texts = tried.flatMap((s) => s.texts);
  if (texts.length >= 5) {
    const works = texts.filter((t) => hasAny(t, words)).length <= texts.length * 0.1;
    if (works !== mem.abroad_works) news.push(works ? 'searching without India words works on LinkedIn: used for every phrase that fills up with posts from India' : 'LinkedIn ignores the "without India words" part: no longer used');
    mem.abroad_works = works;
  }
  if (mem.abroad_works === false) return news;
  for (const s of searches) {
    const key = plain(s.sent);
    if (!s.full || s.texts.length < 8 || mem.abroad?.[key]) continue;
    const n = s.texts.filter((t) => hasAny(t, words)).length;
    if (n < s.texts.length * 0.25) continue;
    (mem.abroad ??= {})[key] = { at: now.toISOString(), why: `${n} of ${s.texts.length} posts named India and the search was full` };
    news.push(`"${key}" is searched without India words next time (${mem.abroad[key].why})`);
  }
  return news;
}

/**
 * Once, when home leads stop counting (HOME_MAX_SHARE=0, 17 Dec 2026): the records searched without
 * the home words join their phrase's record, and the home leads in each record are taken out
 * (`home` = per record key, what the stored posts show of them). Otherwise a phrase that found only
 * Indian leads would keep its money and its place at the front.
 */
export function forgetHome(mem: SearchMemory, home: Map<string, { leads: number; value: number }>): void {
  if (mem.home_forgotten) return;
  for (const [sent, log] of Object.entries(mem.searches)) {
    const key = recordKey(sent);
    if (key === sent) continue;
    const to = mem.searches[key];
    if (to) {
      Object.assign(to, { runs: to.runs + log.runs, empty: to.empty + log.empty, posts: to.posts + log.posts, leads: to.leads + log.leads, value: to.value + log.value });
      if (log.last_at >= to.last_at) Object.assign(to, { full: log.full, last_at: log.last_at });
      if ((log.last_lead_at ?? '') > (to.last_lead_at ?? '')) to.last_lead_at = log.last_lead_at;
    } else mem.searches[key] = log;
    delete mem.searches[sent];
  }
  for (const [key, h] of home) {
    const log = mem.searches[key];
    if (!log) continue;
    log.leads = Math.max(0, log.leads - h.leads);
    log.value = Math.max(0, log.value - h.value);
  }
  mem.home_forgotten = true;
}

/** Once: values recorded before home leads counted half are recounted from the stored posts. */
export function weighHome(mem: SearchMemory, history: Map<string, Yield>): void {
  if (mem.home_weighted) return;
  for (const [sent, log] of Object.entries(mem.searches)) log.value = Math.min(log.value, Math.max(history.get(sent)?.value ?? 0, log.leads * 0.5));
  mem.home_weighted = true;
}

// ------------------------------------------------------------------ the same posts bought twice

const asWritten = (t: string) => t.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim().split(' ').filter((w) => w && w !== 'a');

/**
 * Phrases a shorter one already answers: "looking for a meta ads" returns every post of "looking for a
 * meta ads specialist", and Apify bills them again. Skipped only while the shorter search came back
 * below its cap the last time; once it fills up, the longer one can reach further and is searched again.
 * In no run of Nov-Dec 2026 did the longer one add a post. Words are compared as written, without stems:
 * "looking for a performance marketer" brought 101 posts with those words and 3 with "marketing", so
 * neither answers the other, nor does "freelance" answer "freelancer" (0 of 133 posts).
 */
export function answeredByShorter(queries: string[], mem: SearchMemory, sentAs: (q: string) => string, wordsOf: (q: string) => string[] | undefined): Set<string> {
  const all = queries.map((q) => {
    const sent = sentAs(q), log = mem.searches[recordKey(sent)];
    return { q, s: asWritten(plain(q)), words: wordsOf(q), not: sent.includes(' NOT ('), complete: Boolean(log?.runs) && !log.full };
  });
  // A shorter search without the home words does not answer a longer one that still wants them.
  return new Set(all.filter((x) => all.some((k) => k.complete && (!k.not || x.not) && k.s.length < x.s.length && within(k.s, x.s) &&
    (!k.words?.length || k.words.some((w) => within(asWritten(w), x.s))))).map((x) => x.q));
}

// ------------------------------------------------------------------ new phrases

const SuggestSchema = z.object({
  phrases: z.array(z.object({
    phrase: z.string().describe('3-6 words, exactly as a buyer would write them in a row'),
    why: z.string().describe('max 12 words: what in the posts suggests it; no names'),
  })).describe('up to 8 new phrases, best first'),
});

const SUGGEST = `You improve the LinkedIn post searches of a Meta ads freelancer / agency that looks for BUYERS: people or companies asking for an outside freelancer or agency.

How the search works: each phrase is searched as one quoted phrase. LinkedIn matches the words in a row, by word stem ("marketer" = "marketing"), and ignores "a" and "the". Every post returned costs money, so a phrase must be one that buyers write and that sellers, recruiters and job seekers rarely write.

You get the asks of posts that became leads, and what each searched phrase has brought so far. Propose NEW phrases:
- taken from how these buyers word their ask, or a close variation another buyer would write
- 3-6 words in a row, plain English, specific enough to bring only people who need ads or marketing done by someone outside
- not a phrase already searched, not one that only adds words to a searched phrase, not a retired one
- never a person, company, brand, city or country name, no hashtags, no numbers
- no salaried-job wording ("executive", "intern", "full-time")
- at least two of three from how buyers in the US, UK, Canada, Australia, the Gulf or Europe ask: most leads so far are from India, and more are wanted from abroad. Each ask starts with its country
Fewer good phrases are better than many weak ones.`;

/** HOME_MAX_SHARE=0 (17 Dec 2026): the team finds Indian leads by hand; the search is for the rest of the world only. */
const ABROAD_ONLY = SUGGEST.replace(/^- at least two of three .*$/m,
  '- every phrase from how buyers outside India ask (the US, UK, Canada, Australia, the Gulf, Europe): leads from India are no longer wanted at all, so avoid wording mostly Indian posts use. Each ask starts with its country');

export interface SuggestInput {
  service: string;
  /** Phrases searched today (input + learned), unquoted. */
  phrases: string[];
  posts: PostRec[];
  history: Map<string, Yield>;
  max: number;
  /** Leads from here are shown as such; asks from abroad come first. */
  home?: string;
  /** No lead from `home` is wanted (HOME_MAX_SHARE=0): its asks are left out, every phrase is for abroad. */
  homeOff?: boolean;
}

const clip = (t: string) => t.replace(/https?:\/\/\S+|\S+@\S+|\+?\d[\d\s().-]{7,}\d/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 350);

/** Asks Claude for new phrases and keeps those that pass vet(); they start as trials. */
export async function suggestPhrases(llm: Llm, model: string, mem: SearchMemory, d: SuggestInput, now: Date): Promise<{ news: string[]; usd: number; refused: string[] }> {
  const asks = d.posts.filter((p) => (p.verdict === 'keep' || p.verdict === 'repeat_author' || p.verdict === 'job_board') && !(d.homeOff && d.home && isHomeLead(d.home, p)))
    .sort((a, b) => Number(a.country === d.home) - Number(b.country === d.home) || b.fetched_at.localeCompare(a.fetched_at)).slice(0, 30);
  // With almost nothing to learn from, the answer would be a guess that costs money to check.
  if (asks.length < 3) return { news: [], usd: 0, refused: [] };
  const rows = d.phrases.map((q) => {
    const sent = Object.keys(mem.searches).find((s) => plain(s) === q) ?? `"${q}"`;
    const r = recordOf(sent, d.history, mem);
    return `${q} | ${r.posts} posts | ${r.leads} leads`;
  });
  const user = [
    `Service: ${d.service}`, '', 'Posts that became leads:', ...asks.map((p) => `- [${p.country ?? '?'}] ${clip(p.text)}`), '',
    'Searched today (phrase | posts read | leads):', ...rows, '',
    `Retired: ${mem.learned.filter((l) => l.state === 'retired').map((l) => l.phrase).join(', ') || '(none)'}`,
  ].join('\n');
  const { data, usd } = await llm.json({ model, system: d.homeOff ? ABROAD_ONLY : SUGGEST, user, schema: SuggestSchema, effort: 'medium', maxTokens: 4000 });
  const news: string[] = [], refused: string[] = [];
  const texts = d.posts.filter((p) => !UNREAD.has(p.verdict)).map((p) => ({ s: stems(p.text), v: valueOf(p.verdict) }));
  const names = nameWords(d.posts);
  for (const s of data.phrases) {
    if (news.length >= d.max) break;
    const phrase = plain(s.phrase).replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim();
    const no = vet(phrase, [...d.phrases, ...mem.learned.map((l) => l.phrase)], mem, texts, names);
    if (no) { refused.push(`"${phrase}": ${no}`); continue; }
    mem.learned.push({ phrase, why: s.why.slice(0, 120), state: 'trial', added_at: now.toISOString() });
    news.push(`new phrase on trial: "${phrase}"`);
  }
  mem.suggested_at = now.toISOString();
  return { news, usd, refused };
}

/** Why a proposed phrase is not worth a trial, or null. Costs nothing: the stored posts answer. */
export function vet(phrase: string, known: string[], mem: SearchMemory, texts: { s: string[]; v: number }[], names: Set<string>): string | null {
  const n = phrase.split(' ').length;
  if (n < 2 || n > 6 || /\d/.test(phrase)) return 'not 2-6 plain words';
  // The count only: the word itself may be a person's name and this ends up in a log.
  if (phrase.split(' ').some((w) => names.has(w))) return 'holds a word seen only in names';
  const s = stems(phrase);
  for (const k of known) {
    const ks = stems(k);
    if (ks.join(' ') === s.join(' ')) return `same search as "${k}"`;
    // A longer version finds nothing new while the shorter one is returned completely.
    if (within(ks, s) && !Object.entries(mem.searches).some(([sent, l]) => plain(sent) === plain(k) && l.full)) return `already covered by "${k}"`;
  }
  const hit = texts.filter((t) => within(s, t.s));
  if (hit.length >= 8 && !hit.some((t) => t.v > 0)) return `${hit.length} stored posts have it, none a lead`;
  return null;
}

/** Words of author and company names that posts rarely use: never part of a phrase (it would be shown publicly). */
export function nameWords(posts: PostRec[]): Set<string> {
  const used = new Map<string, number>();
  const split = (t: string) => t.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length >= 3);
  for (const p of posts) for (const w of new Set(split(p.text))) used.set(w, (used.get(w) ?? 0) + 1);
  const out = new Set<string>();
  for (const p of posts) for (const w of split(`${p.author_name} ${p.company ?? ''}`)) if ((used.get(w) ?? 0) < 10) out.add(w);
  return out;
}
