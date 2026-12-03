import { extractEmails, extractPhones, isLinkService } from '../../shared/extract.ts';
import { SourceError } from '../../shared/retry.ts';
import type { Found, FreeSource, Lead } from '../../shared/types.ts';

const PAGES = ['', '/contact', '/contact-us', '/about', '/about-us'];
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/124 Safari/537.36';

/** The lead's own site: its website, else its company domain. Link-in-bio and social hosts do not count. */
export function siteBase(lead: Lead): string | null {
  for (const raw of [lead.website, lead.company_domain]) {
    if (!raw) continue;
    try {
      const u = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`);
      if (!isLinkService(u.hostname)) return u.origin;
    } catch { /* not a URL: try the next one */ }
  }
  return null;
}

/**
 * The company website crawl. Without a site it tries to find one from the company name
 * (see findCompanySite): on 27 Nov 2026, 15 of the 17 current leads had a company name but
 * no website, so the crawl never ran for them. A site found that way is written to the
 * lead (company_domain), which also gives the paid providers a domain to search on.
 */
export function websiteSource(fetchImpl: typeof fetch = fetch): FreeSource {
  return {
    name: 'website',
    fields: ['email', 'phone'],
    inputKey: (lead) => siteBase(lead) ?? (domainGuesses(lead.company, lead.country).length ? `guess:${lead.company}|${lead.country ?? ''}` : null),
    async run(lead: Lead): Promise<Found[]> {
      let base = siteBase(lead);
      let via = 'site';
      if (!base) {
        const found = await findCompanySite(lead.company ?? '', lead.country, fetchImpl);
        if (!found) return [];
        // `lead` is the engine's own record, so this is saved with the workbook.
        lead.company_domain = new URL(found).hostname.replace(/^www\./, '');
        base = found;
        via = 'guessed-site';
      }
      const out: Found[] = [];
      let reached = 0;
      let lastErr = '';
      for (const path of PAGES) {
        try {
          const res = await fetchImpl(base + path, {
            headers: { 'user-agent': UA },
            redirect: 'follow',
            signal: AbortSignal.timeout(15_000),
          });
          reached++;
          if (!res.ok) continue;
          const html = await res.text();
          for (const e of extractEmails(html)) {
            if (ownSiteEmail(e, base)) out.push({ field: 'email', value: e, owner: 'company', note: `${via}${path || '/'}` });
          }
          for (const p of extractPhones(html)) out.push({ field: 'phone', value: p.value, owner: 'company', note: `${via}${path || '/'}:${p.via}` });
        } catch (e: any) {
          lastErr = String(e?.name ?? e);
        }
      }
      // Not one page answered: the site (or our network) is down, which is worth a retry.
      if (reached === 0) throw new SourceError(lastErr === 'TimeoutError' ? 'timeout' : 'network', `${base} unreachable: ${lastErr}`);
      return out;
    },
  };
}

// ------------------------------------------------------------------ finding the site

// Legal forms and filler that are not part of a company's domain name.
const LEGAL = new Set(['llc', 'l.l.c', 'ltd', 'limited', 'inc', 'incorporated', 'corp', 'corporation', 'co', 'company', 'gmbh', 'ag', 'sa', 'srl', 'bv', 'pty', 'plc', 'llp', 'pvt', 'private', 'fz', 'fzllc', 'fze', 'fzco', 'dmcc', 'group', 'holding', 'holdings', 'the', 'and']);
// Not a company anyone can look up.
const GENERIC = /^(self[- ]?employed|freelanc\w*|independent|confidential|stealth[\w -]*|various|startup|consultant|none|n\/?a)$/i;
// Countries whose companies use a second-level domain (.co.uk, not .uk).
const SECOND_LEVEL: Record<string, string> = { GB: 'co.uk', AU: 'com.au', NZ: 'co.nz', ZA: 'co.za', BR: 'com.br', SG: 'com.sg', JP: 'co.jp', MX: 'com.mx', TR: 'com.tr', IL: 'co.il', KR: 'co.kr', MY: 'com.my', AR: 'com.ar', HK: 'com.hk' };
const PARKED = /domain (is )?for sale|buy this domain|this domain (may be|is) for sale|parked (free|domain)|sedoparking|hugedomains|dan\.com|afternic|godaddy\.com\/domainsearch/i;

/**
 * Domains worth trying for a company name: the name joined and hyphenated, on the lead's
 * country domain first, then .com. At most 4, so a lead costs at most 4 homepage fetches.
 */
export function domainGuesses(company: string | null | undefined, country: string | null | undefined): string[] {
  const words = nameWords(company);
  const joined = words.join('');
  if (joined.length < 4) return [];
  const slugs = [...new Set([joined, words.join('-')])];
  const cc = country?.toUpperCase();
  const tlds = [...new Set([cc && cc !== 'US' ? SECOND_LEVEL[cc] ?? cc.toLowerCase() : null, 'com'].filter((x): x is string => !!x))];
  return tlds.flatMap((t) => slugs.map((s) => `${s}.${t}`)).slice(0, 4);
}

/** "Natura Labs L.L.C." -> ["natura", "labs"]: the name's own words, legal forms dropped. */
function nameWords(company: string | null | undefined): string[] {
  const clean = (company ?? '').normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase().trim();
  if (!clean || GENERIC.test(clean)) return [];
  return clean.replace(/&/g, ' ').split(/\s+/)
    .map((w) => w.replace(/\./g, '').replace(/[^a-z0-9-]+/g, '').replace(/^-+|-+$/g, ''))
    .filter((w) => w && !LEGAL.has(w.replace(/-/g, '')))
    .map((w) => w.replace(/-/g, ''));
}

const squash = (s: string) => s.normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '');

/**
 * The company's website, found by name: a guessed domain counts only when its homepage
 * answers, is not a parked or link page, and shows the company name (title or text), so
 * a same-name domain of someone else is unlikely to pass. Returns the site's origin
 * (after redirects) or null. Throws only when no guess could be reached at all for a
 * reason other than "no such domain", i.e. our network is down: worth a retry.
 */
export async function findCompanySite(company: string, country: string | null, fetchImpl: typeof fetch = fetch): Promise<string | null> {
  const name = nameWords(company).join('');
  let answered = 0;
  let lastErr = '';
  for (const host of domainGuesses(company, country)) {
    try {
      const res = await fetchImpl(`https://${host}/`, { headers: { 'user-agent': UA }, redirect: 'follow', signal: AbortSignal.timeout(10_000) });
      answered++;
      if (!res.ok) continue;
      const finalUrl = new URL(res.url || `https://${host}/`);
      if (isLinkService(finalUrl.hostname)) continue;
      const html = (await res.text()).slice(0, 300_000);
      if (PARKED.test(html)) continue;
      if (name.length >= 4 && squash(html).includes(name)) return finalUrl.origin;
    } catch (e: any) {
      const code = e?.cause?.code ?? e?.code;
      if (code === 'ENOTFOUND') answered++; // the domain does not exist: a real answer
      lastErr = String(code ?? e?.name ?? e);
    }
  }
  if (answered === 0 && lastErr) throw new SourceError(lastErr === 'TimeoutError' ? 'timeout' : 'network', `no guessed site for ${company} reachable: ${lastErr}`);
  return null;
}

// ------------------------------------------------------------------ whose email is it

const FREEMAIL = /^(gmail|googlemail|yahoo|outlook|hotmail|live|icloud|proton|protonmail|aol|zoho|yandex)\./i;

/**
 * An email on a company's website belongs to that company only when it is on the site's
 * own domain (or a free mailbox the company uses). Others are the web designer's credit,
 * a partner, or a client logo: veravista.ae's footer gave info@weblegrafik.com on a live run.
 */
export function ownSiteEmail(email: string, siteBase: string): boolean {
  const domain = (email.split('@')[1] ?? '').toLowerCase();
  let host = '';
  try { host = new URL(siteBase).hostname.toLowerCase().replace(/^www\./, ''); } catch { return true; }
  if (FREEMAIL.test(domain)) return true;
  const root = (h: string) => h.split('.').slice(-2).join('.');
  return domain === host || domain.endsWith(`.${host}`) || host.endsWith(`.${domain}`) || root(domain) === root(host) && root(host).split('.')[0].length > 3;
}
