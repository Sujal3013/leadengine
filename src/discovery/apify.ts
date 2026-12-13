// Step 2: LinkedIn post search through Apify (harvestapi/linkedin-post-search).
// No LinkedIn cookies are used, so no LinkedIn account is at risk.
//
// Learned with the old tool:
// - Billed per post RETURNED; an empty run costs nothing.
// - The free plan's 10-items-per-run cap comes back as HTTP 200 with an error object
//   inside the array, not as an HTTP error.
// - profileScraperMode "main" is the only cheap way to get the author's location.
import { apifyRun } from '../shared/apify-run.ts';
import { SourceError, http } from '../shared/retry.ts';

export interface PostAuthor {
  type: 'profile' | 'company';
  name: string;
  url: string;
  headline: string | null;
  firstName: string | null;
  lastName: string | null;
  about: string | null;
  website: string | null;
  countryCode: string | null;
  city: string | null;
  locationText: string | null;
  /** Current employer, from the profile's experience. */
  companyName: string | null;
  /** Offices of a company page (HQ first). */
  offices: { country: string; city: string | null; hq: boolean }[];
  /** Country of the LinkedIn index the post came from (sandhive "geo"), when known. */
  indexCountry?: string | null;
  /** The author's profile (location, company) was fetched. Unset for posts in "short" mode. */
  profiled?: boolean;
}

export interface Post {
  id: string;
  url: string;
  postedAt: string;
  text: string;
  query: string;
  author: PostAuthor;
}

export type FetchPosts = (query: string, maxPosts?: number) => Promise<Post[]>;

export function apifyFetcher(opts: { token: string; maxPosts: number; postedLimit: string; profileMode: string; fetchImpl?: typeof fetch }): FetchPosts {
  return async (query, maxPosts) => {
    // Started and waited for, not run-sync: a week of posts can take over the 5 minutes a
    // run-sync call allows (3 of 69 phrases on 3 Dec 2026). Posts are billed as returned, so
    // the start is never repeated.
    const { items: body, usd } = await apifyRun('harvestapi~linkedin-post-search', {
      searchQueries: [query],
      maxPosts: maxPosts ?? opts.maxPosts,
      ...postedWindow(opts.postedLimit),
      sortBy: 'date',
      profileScraperMode: opts.profileMode,
    }, { token: opts.token, fetchImpl: opts.fetchImpl });
    if (body[0]?.error) throw new SourceError('client', `apify: ${typeof body[0].error === 'string' ? body[0].error : JSON.stringify(body[0].error)}`);
    // The run's real cost rides along: an empty search is billed too ($0.001), which a
    // per-post estimate misses (3 Dec 2026: $0.08 counted, $0.14 spent).
    return Object.assign(body.map((raw) => normalizePost(raw, query)).filter((p): p is Post => p !== null), { usd });
  };
}

/**
 * How far back the post search looks. The actor knows "1h", "24h", "week" and "month"; any other
 * number of hours ("48h", the owner's window since 12 Dec 2026) is sent as a cutoff date instead.
 */
export function postedWindow(limit: string, now = Date.now()): { postedLimit: string } | { postedLimitDate: string } {
  if (['1h', '24h', 'week', 'month'].includes(limit)) return { postedLimit: limit };
  const hours = Number(limit.match(/^(\d+)h$/)?.[1]);
  if (!hours) return { postedLimit: limit };
  return { postedLimitDate: new Date(now - hours * 3_600_000).toISOString() };
}

const s = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : null);

export function normalizePost(raw: any, query: string): Post | null {
  const a = raw?.author ?? {};
  const page = s(a.linkedinUrl);
  const url = page ? authorPage(page) : undefined;
  const id = s(raw?.id) ?? s(raw?.entityId) ?? s(raw?.linkedinUrl);
  if (!url || !id) return null;
  const text = typeof raw.content === 'string' ? raw.content : s(raw.content?.text) ?? '';
  const loc = a.location?.parsed ?? a.location ?? {};
  const current = (a.experience ?? []).find((x: any) => !x?.endDate || /present/i.test(x.endDate?.text ?? ''));
  const offices = (a.locations ?? [])
    .map((o: any) => ({ country: s(o?.parsed?.countryCode) ?? s(o?.country) ?? '', city: s(o?.parsed?.city) ?? s(o?.city), hq: !!o?.headquarter }))
    .filter((o: any) => /^[A-Z]{2}$/i.test(o.country))
    .sort((x: any, y: any) => Number(y.hq) - Number(x.hq));
  return {
    id: String(id),
    url: s(raw.linkedinUrl) ?? '',
    postedAt: s(raw.postedAt?.date) ?? '',
    text,
    query,
    author: {
      type: a.type === 'company' ? 'company' : 'profile',
      name: s(a.name) ?? '',
      url,
      headline: s(a.headline) ?? s(a.info),
      firstName: s(a.firstName),
      lastName: s(a.lastName),
      about: s(a.about),
      website: s(a.website),
      countryCode: (s(loc.countryCode) ?? s(a.location?.countryCode))?.toUpperCase() ?? null,
      city: s(loc.city),
      locationText: s(a.location?.linkedinText) ?? s(loc.text),
      // "Self-employed" / "Freelance" is not a company a provider can look up.
      companyName: /^(self[- ]?employed|freelanc\w*|independent|confidential)$/i.test(s(current?.companyName) ?? '') ? null : s(current?.companyName),
      offices,
    },
  };
}

export type FetchLatestPosts = (profileUrls: string[]) => Promise<Map<string, { url: string; postedAt: string }>>;

/**
 * A person's or company's own page, without a sub-page: posts in "short" mode carry company
 * authors as ".../company/calmunity/posts", the lookup answers ".../company/calmunity/", and the
 * two never matched: 7 of the 21 posts that passed the AI on 12 Dec 2026 waited forever.
 */
export function authorPage(u: string): string {
  return u.trim().split('?')[0].split('#')[0]
    .replace(/\/(posts|about|jobs|people|life|videos|events|home|mycompany|insights|recent-activity)(\/.*)?$/i, '')
    .replace(/\/+$/, '');
}

export const normUrl = (u: string) => authorPage(u).toLowerCase();

/** What a later profile lookup adds to a post's author (PROFILE_FETCH=after_gate). */
export type AuthorDetails = Pick<PostAuthor, 'countryCode' | 'city' | 'locationText' | 'companyName' | 'offices'> & Partial<Pick<PostAuthor, 'about' | 'website' | 'headline'>>;
export type FetchProfiles = (people: string[], companies: string[]) => Promise<Map<string, AuthorDetails>>;

const currentCompany = (experience: any[] | undefined) => {
  const current = (experience ?? []).find((x: any) => !x?.endDate || /present/i.test(x.endDate?.text ?? ''));
  const name = s(current?.companyName);
  return name && !/^(self[- ]?employed|freelanc\w*|independent|confidential)$/i.test(name) ? name : null;
};

const officesOf = (locations: any[] | undefined) => (locations ?? [])
  .map((o: any) => ({ country: s(o?.parsed?.countryCode) ?? s(o?.country) ?? '', city: s(o?.parsed?.city) ?? s(o?.city), hq: !!o?.headquarter }))
  .filter((o: any) => /^[A-Z]{2}$/i.test(o.country))
  .sort((x: any, y: any) => Number(y.hq) - Number(x.hq));

/**
 * Author details bought only for the posts that passed the AI: people through
 * harvestapi/linkedin-profile-scraper, company pages through harvestapi/linkedin-company,
 * $0.004 each (29 Nov 2026). Keyed by normUrl() of the author URL. Billed per item returned,
 * so a failed call is never repeated.
 */
export function apifyProfiles(opts: { token: string; fetchImpl?: typeof fetch; batch?: number }): FetchProfiles {
  // Apify's free plan gives at most 10 items per run ("Free users are limited to 10 items per
  // run": 78 lookups failed at once on 3 Dec 2026), so the lookups go in batches.
  const batch = Math.max(1, opts.batch ?? 10);
  const run = async (actor: string, key: 'urls' | 'companies', urls: string[], extra: Record<string, unknown> = {}): Promise<any[]> => {
    const all: any[] = [];
    let lastErr: unknown = null;
    for (let i = 0; i < urls.length; i += batch) {
      // One failed batch does not throw away the batches already paid for: their authors are
      // returned; the failed batch's authors are simply missing and wait for the next run.
      try {
        const { items } = await apifyRun(actor, { [key]: urls.slice(i, i + batch), ...extra }, { token: opts.token, fetchImpl: opts.fetchImpl });
        if (items[0]?.error) throw new SourceError('client', `apify: ${JSON.stringify(items[0].error).slice(0, 200)}`);
        all.push(...items);
      } catch (e) {
        lastErr = e;
        if (e instanceof SourceError && e.kind === 'auth') break;
      }
    }
    if (all.length === 0 && lastErr) throw lastErr;
    return all;
  };
  return async (people, companies) => {
    const out = new Map<string, AuthorDetails>();
    if (people.length) {
      for (const p of await run('harvestapi~linkedin-profile-scraper', 'urls', people, { profileScraperMode: 'Profile details no email ($4 per 1k)' })) {
        const url = s(p?.linkedinUrl) ?? s(p?.query?.url);
        if (!url) continue;
        const loc = p.location ?? {};
        out.set(normUrl(url), {
          countryCode: (s(loc.countryCode) ?? s(loc.parsed?.countryCode))?.toUpperCase() ?? null,
          city: s(loc.parsed?.city),
          locationText: s(loc.linkedinText) ?? s(loc.parsed?.text),
          companyName: currentCompany(p.experience),
          offices: [],
          about: s(p.about),
          headline: s(p.headline),
        });
      }
    }
    if (companies.length) {
      for (const c of await run('harvestapi~linkedin-company', 'companies', companies)) {
        const url = s(c?.linkedinUrl) ?? s(c?.originalQuery);
        if (!url) continue;
        out.set(normUrl(url), {
          countryCode: null, city: null, locationText: null, companyName: s(c.name),
          offices: officesOf(c.locations), website: s(c.website), about: s(c.description),
        });
      }
    }
    return out;
  };
}

/**
 * Each person's most recent LinkedIn post (harvestapi/linkedin-profile-posts), for the
 * "Last LinkedIn Post Link" column. Two posts per person are asked for, so a repost of
 * someone else's post can be skipped in favour of their own. Billed per post returned.
 */
export function apifyLatestPosts(opts: { token: string; fetchImpl?: typeof fetch }): FetchLatestPosts {
  return async (profileUrls) => {
    const out = new Map<string, { url: string; postedAt: string }>();
    if (profileUrls.length === 0) return out;
    const { body } = await http('https://api.apify.com/v2/acts/harvestapi~linkedin-profile-posts/run-sync-get-dataset-items', {
      method: 'POST',
      headers: { authorization: `Bearer ${opts.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ targetUrls: profileUrls, maxPosts: 2, scrapeComments: false, scrapeReactions: false }),
      timeoutMs: 330_000,
      idempotent: false,
    }, opts.fetchImpl);
    if (!Array.isArray(body)) throw new SourceError('client', `apify returned ${typeof body}`);
    if (body[0]?.error) throw new SourceError('client', `apify: ${JSON.stringify(body[0].error).slice(0, 200)}`);
    const byTarget = new Map<string, any[]>();
    for (const item of body) {
      if (item?.type && item.type !== 'post') continue;
      const target = normUrl(String(item?.query?.targetUrl ?? item?.author?.linkedinUrl ?? ''));
      if (!target || !item?.linkedinUrl) continue;
      byTarget.set(target, [...(byTarget.get(target) ?? []), item]);
    }
    for (const url of profileUrls) {
      const items = (byTarget.get(normUrl(url)) ?? []).sort((a, b) => String(b.postedAt?.date ?? '').localeCompare(String(a.postedAt?.date ?? '')));
      const own = items.find((i) => normUrl(String(i.author?.linkedinUrl ?? '')) === normUrl(url)) ?? items[0];
      if (own) out.set(url, { url: String(own.linkedinUrl), postedAt: String(own.postedAt?.date ?? '') });
    }
    return out;
  };
}

/** The post's activity number: the same post found by two sources has the same one. */
export function activityId(url: string | null | undefined): string | null {
  return url?.match(/activity[-:](\d{16,22})/)?.[1] ?? null;
}

export const dedupeKey = (p: { id: string; url: string }) => activityId(p.url) ?? p.id;

export type FetchIndexPosts = (query: string, countries: string[]) => Promise<Post[]>;

const HOURS: Record<string, number> = { '1h': 1, '24h': 24, week: 168, month: 720, '3months': 2160 };

/**
 * sandhive/linkedin-posts-parser: an index of LinkedIn posts that CAN be filtered by
 * LinkedIn country (geo "ae" = posts from the UAE). Small volume, but every post is from
 * the target country, and it costs about $0.25 per 1,000 posts (checked 31 Oct 2026).
 * Posts without an author are skipped: they cannot become a lead.
 */
export function sandhiveFetcher(opts: { token: string; postedLimit: string; maxPosts: number; fetchImpl?: typeof fetch }): FetchIndexPosts {
  return async (query, countries) => {
    const { body } = await http('https://api.apify.com/v2/acts/sandhive~linkedin-posts-parser/run-sync-get-dataset-items', {
      method: 'POST',
      headers: { authorization: `Bearer ${opts.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        query: [query],
        country: countries.map((c) => c.toLowerCase()),
        postedWithinHours: HOURS[opts.postedLimit] ?? (Number(opts.postedLimit.match(/^(\d+)h$/)?.[1]) || 168),
        sortBy: 'newest',
        limit: Math.min(100, opts.maxPosts),
      }),
      timeoutMs: 330_000,
      idempotent: false,
    }, opts.fetchImpl);
    if (!Array.isArray(body)) throw new SourceError('client', `sandhive returned ${typeof body}: ${JSON.stringify(body).slice(0, 200)}`);
    return body.map((raw) => normalizeIndexPost(raw, query)).filter((p): p is Post => p !== null);
  };
}

export function normalizeIndexPost(raw: any, query: string): Post | null {
  const authorUrl = s(raw?.authorUrl);
  const url = s(raw?.postUrl)?.split('?')[0];
  if (!authorUrl || !url) return null;
  const profile = authorPage(authorUrl.replace(/^https?:\/\/[a-z]{2,3}\.linkedin\.com/i, 'https://www.linkedin.com'));
  const name = s(raw.author) ?? '';
  const parts = name.split(/\s+/).filter(Boolean);
  const created = s(raw.createdAt);
  return {
    id: activityId(url) ?? String(raw.postKey ?? url),
    url,
    postedAt: created ? new Date(created).toISOString() : '',
    text: String(raw.text ?? '').trim(),
    query: `[uae index] ${query}`,
    author: {
      type: /\/company\//.test(profile) ? 'company' : 'profile',
      name,
      url: profile,
      headline: null,
      firstName: parts[0] ?? null,
      lastName: parts.slice(1).join(' ') || null,
      about: null,
      website: null,
      countryCode: null,
      city: null,
      locationText: null,
      companyName: null,
      offices: [],
      indexCountry: indexGeo(s(raw.geo)),
    },
  };
}

/**
 * sandhive's geo is the LinkedIn subdomain: "ae", "gb", "in"... and "www" for the main
 * domain, which is the United States (a country:["us"] search returns geo "www").
 */
export function indexGeo(geo: string | null): string | null {
  const g = geo?.split(',')[0].trim().toLowerCase();
  if (!g) return null;
  if (g === 'www') return 'US';
  return /^[a-z]{2}$/.test(g) ? (g === 'uk' ? 'GB' : g.toUpperCase()) : null;
}
