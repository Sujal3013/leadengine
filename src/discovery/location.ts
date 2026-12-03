// Step 4: where is this author really? No single field is trusted: every signal votes
// for a country with a weight, and the result carries a confidence and the evidence.
//
// Learned with the old tool: a company page usually has no location, so the website's
// country domain has to stand in; and "our Dubai clients" in a post from Lahore is not a
// Dubai lead, which is why only the AI's "author is based in" answer counts from the text.
import { extractPhones } from '../shared/extract.ts';
import { normalizePhone } from '../shared/phone.ts';
import type { Post } from './apify.ts';

export interface Signal { country: string; weight: number; source: string; city?: string | null }

export interface Resolved {
  country: string | null;
  city: string | null;
  confidence: number;     // 0..1
  evidence: string;       // "profile:AE(0.6) · website:.ae(0.3)"
  match: boolean | null;  // null = no location signal at all
}

// Country-code domains that are used worldwide as generic ones: no location meaning.
const GENERIC_TLDS = new Set(['io', 'ai', 'co', 'me', 'tv', 'fm', 'gg', 'ly', 'to', 'cc', 'ws', 'so', 'is', 'it', 'sh', 'ac', 'vc', 'la']);

export function tldCountry(website: string | null): string | null {
  if (!website) return null;
  let host: string;
  try { host = new URL(/^https?:\/\//i.test(website) ? website : `https://${website}`).hostname.toLowerCase(); } catch { return null; }
  const tld = host.split('.').pop() ?? '';
  if (tld.length !== 2 || GENERIC_TLDS.has(tld)) return null;
  return tld === 'uk' ? 'GB' : tld.toUpperCase();
}

/** Signals that cost nothing: profile, company offices, website domain, phone codes in the text. */
export function structuredSignals(post: Post): Signal[] {
  const a = post.author;
  const out: Signal[] = [];
  if (a.countryCode) out.push({ country: a.countryCode, weight: 0.6, source: 'profile', city: a.city });
  // A post from the UAE index of LinkedIn: as strong as a company HQ.
  if (a.indexCountry) out.push({ country: a.indexCountry, weight: 0.5, source: 'index_geo' });
  a.offices.forEach((o, i) => out.push({ country: o.country.toUpperCase(), weight: o.hq || i === 0 ? 0.5 : 0.15, source: o.hq ? 'company_hq' : 'company_office', city: o.city }));
  const tld = tldCountry(a.website);
  if (tld) out.push({ country: tld, weight: 0.3, source: 'website' });
  for (const p of extractPhones(post.text)) {
    const n = normalizePhone(p.value);
    if (n?.country) out.push({ country: n.country, weight: 0.4, source: 'phone_in_post' });
  }
  return out;
}

export function resolve(signals: Signal[], targets: { country: string }[]): Resolved {
  if (signals.length === 0) return { country: null, city: null, confidence: 0, evidence: 'no location signal', match: null };
  const by = new Map<string, number>();
  for (const sg of signals) by.set(sg.country, (by.get(sg.country) ?? 0) + sg.weight);
  const total = [...by.values()].reduce((a, b) => a + b, 0);
  const [country, top] = [...by].sort((x, y) => y[1] - x[1])[0];
  // Share of the vote, discounted when the winner rests on one weak signal only.
  const confidence = Math.round((top / total) * Math.min(1, top / 0.5) * 100) / 100;
  const city = signals.find((sg) => sg.country === country && sg.city)?.city ?? null;
  const evidence = signals.map((sg) => `${sg.source}:${sg.source === 'website' ? '.' + sg.country.toLowerCase() : sg.country}(${sg.weight})`).join(' · ');
  const match = targets.length === 0 ? true : targets.some((t) => t.country === country);
  return { country, city, confidence, evidence, match };
}

/** "India", "Sri Lanka", "IN" -> ISO alpha-2 codes. Names it does not know are left out. */
export function countryCodes(names: string[]): string[] {
  const dn = new Intl.DisplayNames(['en'], { type: 'region' });
  const byName = new Map<string, string>([['usa', 'US'], ['uae', 'AE'], ['uk', 'GB']]);
  for (let a = 65; a <= 90; a++) for (let b = 65; b <= 90; b++) {
    const code = String.fromCharCode(a, b);
    const n = dn.of(code);
    if (n && n !== code) byName.set(n.toLowerCase(), code);
  }
  return [...new Set(names.flatMap((s) => {
    const k = s.trim().toLowerCase();
    const c = byName.get(k) ?? (/^[a-z]{2}$/.test(k) && byName.has((dn.of(k.toUpperCase()) ?? '').toLowerCase()) ? k.toUpperCase() : undefined);
    return c ? [c] : [];
  }))];
}

export interface Place { name: string; country: string; city: string | null }

/**
 * The names a post may use for the target places: the user's own location words, the
 * planner's cities, and each country's English name ("United Arab Emirates").
 */
export function targetPlaces(locations: string[], targets: { country: string; city: string | null }[]): Place[] {
  const names = new Intl.DisplayNames(['en'], { type: 'region' });
  const out = new Map<string, Place>();
  const add = (name: string | null | undefined, country: string, city: string | null) => {
    const n = name?.trim();
    if (n && n.length >= 3 && !out.has(n.toLowerCase())) out.set(n.toLowerCase(), { name: n, country, city });
  };
  for (const t of targets) {
    add(t.city, t.country, t.city);
    add(names.of(t.country), t.country, null);
  }
  // The user's words ("UAE", "Dubai"): tied to the target whose city or country name they
  // match, else to the first target.
  for (const l of locations) {
    const hit = targets.find((t) => t.city?.toLowerCase() === l.trim().toLowerCase()) ?? targets[0];
    if (hit) add(l, hit.country, hit.city?.toLowerCase() === l.trim().toLowerCase() ? hit.city : null);
  }
  return [...out.values()];
}

/** The first target place the text names as a whole word ("Dubai", "UAE"), if any. */
export function mentionedTarget(text: string, places: Place[]): Place | null {
  for (const p of places) {
    const re = new RegExp(`(^|[^\\p{L}])${p.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}($|[^\\p{L}])`, 'iu');
    if (re.test(text)) return p;
  }
  return null;
}
