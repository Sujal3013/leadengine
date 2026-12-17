// The rules of the LinkedIn Jobs pipeline (src/jobs/run.ts), kept in src/ so they are
// type-checked and tested like the rest of the engine. The script only fetches, calls the
// AI and talks to the sheet.
import * as z from 'zod';
import { extractEmails, isLinkService } from '../shared/extract.ts';

/**
 * Emails written in the job post itself ("send your portfolio to marketing@brand.com"): a
 * direct line to the company at no cost. 13 of the 93 kept jobs had one (27 Nov 2026).
 */
export function jobContactEmails(description: string | null | undefined): string[] {
  return extractEmails(description ?? '').filter((e) => !isLinkService(e.split('@')[1] ?? ''));
}

export const JobSchema = z.object({
  employer_type: z.enum(['direct_company', 'agency_for_own_clients', 'staffing_or_recruiter', 'job_board']).describe(
    'direct_company = the business that needs the ads run (a brand, store, startup, SaaS...); agency_for_own_clients = a marketing agency hiring help for its clients; ' +
    'staffing_or_recruiter = a staffing firm, recruiter or talent platform posting for another company (Robert Half, Creative Circle, Aquent, Jobgether, Huzzle...); job_board = an aggregator'),
  engagement: z.enum(['freelance', 'contract', 'part_time', 'fulltime', 'internship']).describe('what the job really is, from the text, not only the label'),
  primary_role: z.enum(['media_buying', 'mixed_marketing', 'creative_or_content', 'analytics_or_ops', 'other']).describe(
    'media_buying = the main duty is planning, launching and optimising paid ads (Meta / paid social, maybe Google / TikTok too); ' +
    'mixed_marketing = a generalist marketing role where running paid social / Meta ads is a NAMED main duty; ' +
    'creative_or_content = ad creative, design, video, copy, content or social posting, not running the ads; analytics_or_ops = reporting, analytics, ad operations, trafficking; other'),
  language: z.string().describe('ISO 639-1 code of the language the job post is written in'),
  company_country: z.string().nullable().describe('ISO alpha-2 country of the hiring company or the role'),
  remote_ok: z.boolean().describe('the work can be done remotely'),
  employment_contract: z.boolean().describe(
    'true when this is a salaried EMPLOYEE position on fixed-term, temporary, seasonal, co-op or maternity / parental-cover terms ' +
    '(an employment contract with the company, e.g. "12-month fixed term contract", "temporary position", "maternity cover"). ' +
    'false for freelance, contractor (own business, B2B, 1099, PJ), agency or consultant work, and for ordinary part-time roles'),
  hire_type: z.enum(['freelance_or_project', 'agency_or_partner', 'employee_permanent', 'employee_contract', 'unclear']).describe(
    'freelance_or_project = a freelancer, independent contractor (own business, B2B, 1099, PJ) or consultant paid per project, retainer or hour; ' +
    'agency_or_partner = an agency or partner firm; employee_permanent = a salaried employee (full-time or part-time) on the payroll; ' +
    'employee_contract = a salaried employee on a fixed-term or temporary contract (most "contract" jobs at companies); unclear = not said'),
  restricted_business: z.enum(['none', 'gambling', 'illegal', 'mixed_includes_gambling', 'high_risk']).describe(
    'the business the ads work is FOR: gambling = casino, betting, sportsbook, iGaming, poker, lottery, sweepstakes casino; ' +
    'illegal = scams, counterfeit goods, drugs, weapons, or a scheme the post shows to be unlicensed or fraudulent; ' +
    'mixed_includes_gambling = an agency or employer whose named clients or sectors include gambling among others; ' +
    'high_risk = legal but high-risk: forex, CFD, crypto or futures trading, binary options, nutra / COD supplements (NOT gambling, NOT illegal); none otherwise'),
  local_only: z.boolean().describe(
    'true when the person must be in a given place: on-site, hybrid or in-office work, "must live in / be based in" a city, country ' +
    'or region, "remote but only from X", or a required time zone of residence. false when the job is remote from anywhere'),
  required_country: z.string().nullable().describe('ISO alpha-2 country the person must be in, when local_only and it is one country; else null'),
  languages_required: z.array(z.string()).describe(
    'ISO 639-1 codes of the languages the person MUST speak or write; a job written in a language other than English requires it. ' +
    'Empty when none is required'),
  paid_ads_share: z.enum(['main', 'part', 'minor', 'none']).describe(
    'how much of THIS job is planning, launching and optimising paid ads (Meta / paid social / media buying): ' +
    'main = most of the job; part = one of its named main duties; minor = mentioned in passing; none'),
  what_they_need: z.string().describe('one short line'),
  first_dm: z.string().describe('a 1-2 sentence first LinkedIn message in English from a freelance Meta ads specialist to the hiring manager, naming one concrete detail of THIS job and asking one easy question; no hype, no prices'),
});
export type JobRead = z.infer<typeof JobSchema>;

export interface Judged { id: string; verdict: string; reason: string; at: string; row?: Record<string, unknown>; raw?: any }
/** output/jobs-leads.json. `marks` = what was last written to a sheet row's Fit cell by a re-check, so it is sent once, not every run. */
export interface JobsState { jobs: Record<string, Judged>; marks?: Record<string, string> }

/** Plain words for the "Jobs - Filtered Out" tab. */
export const JOB_WHY: Record<string, string> = {
  recruiter: 'Recruiter / staffing firm', fulltime: 'Full-time job', internship: 'Internship',
  off_topic: 'Not an ads-running role', excluded_location: 'Excluded country', unclassified: 'AI could not judge',
  repeat_company: 'Same company already in the list',
  employee_contract: 'Salaried fixed-term / temporary / cover job',
  permanent_job: 'A job (employee, salaried), not freelance / project work',
  restricted_business: 'Gambling or illegal business (never taken)', pre_restricted: 'Gambling business (title or company name)',
  local_only: 'On-site / hybrid / must live in a place', language_required: 'Needs a language other than English or Hindi',
  no_jobs_country: 'Job in India: only freelance / agency work is taken from there',
  pre_fulltime: 'Full-time job (LinkedIn label, no freelance or part-time words)',
  pre_internship: 'Internship / volunteer / trainee',
};

// A lead is a company that would give its Meta / paid social ads to an OUTSIDE freelancer or
// agency. The 27 Nov run (1,709 jobs, 45 kept) showed what the first rules let through:
// 12-month fixed-term and maternity-cover jobs at B&Q, Arla, SAP, Royal London; an intern;
// generalist marketing roles where ads were a line in passing. The owner confirmed on 3 Dec
// 2026: big companies' salaried contract roles are not leads.
export const JOB_SYSTEM = 'You screen LinkedIn job posts for a freelance Meta ads specialist / small agency who wants clients. ' +
  'A good lead is a company that needs Meta / paid social ads run and would give that work to an outside freelancer, contractor or agency. ' +
  'A salaried position on the company payroll (full-time, or fixed-term / temporary / cover) is not that, even when it is labelled "contract". ' +
  'Answer strictly from the post.';

export function jobUserText(j: any): string {
  return `Title: ${j.title}\nCompany: ${j.companyName}\nLocation: ${j.location}\nType label: ${j.employmentType}\n\n${String(j.descriptionText ?? '').slice(0, 5000)}`;
}

export function jobVerdict(g: JobRead, excluded: string[], okLanguages: string[] = ['en', 'hi'], allowMixedGambling = false, dropHighRisk = false, homeCountry = 'IN', noJobsFrom: string[] = []): string {
  const cc = g.company_country?.trim().toUpperCase() ?? null;
  const lang = [...(g.languages_required ?? []), g.language].map((l) => String(l ?? '').trim().toLowerCase().slice(0, 2)).filter(Boolean);
  const r = g.restricted_business;
  // No gambling or illegal work, ever (owner, 3 Dec 2026); kept jobs had bwise Media "iGaming" x3.
  // Legal high-risk sectors (forex, nutra...) only with HIGH_RISK=drop.
  return r === 'gambling' || r === 'illegal' || (r === 'mixed_includes_gambling' && !allowMixedGambling) || (r === 'high_risk' && dropHighRisk) ? 'restricted_business'
    : g.employer_type === 'staffing_or_recruiter' || g.employer_type === 'job_board' ? 'recruiter'
    : g.engagement === 'fulltime' || g.engagement === 'internship' ? g.engagement
    // Freelance and project work only (owner, 3 Dec 2026: "less to none job posts"): a job counts
    // only when it says freelance, independent contractor, consultant or agency. Of 38 kept on
    // 3 Dec, 6 were freelance; 27 were "contract", mostly salaried.
    : g.hire_type !== 'freelance_or_project' && g.hire_type !== 'agency_or_partner' ? 'permanent_job'
    // NO_JOBS_FROM (owner, 15 Dec 2026: no job postings from India): there only a job that is plainly
    // freelance or for an agency counts; "contract" and part-time roles are jobs.
    : g.engagement !== 'freelance' && g.hire_type !== 'agency_or_partner' && [cc, g.required_country?.trim().toUpperCase()].some((c) => c && noJobsFrom.includes(c)) ? 'no_jobs_country'
    // The team works remotely from India in English and Hindi (owner, 3 Dec 2026): on-site,
    // hybrid and "based in X" jobs, and jobs in or requiring another language, are not leads.
    // 27 Nov–3 Dec: 12 of 38 kept jobs were not remote, 11 were in Portuguese or Spanish.
    // A job that must be done from the team's own country (India) can be served.
    : g.local_only && (g.required_country ?? '').trim().toUpperCase() !== homeCountry ? 'local_only'
    : lang.some((l) => !okLanguages.includes(l)) ? 'language_required'
    // The AI also flags ordinary part-time roles (PPC Kingdom, "Paid Media Specialist - Part-Time",
    // 27 Nov): only a contract-type job is dropped on this flag.
    : g.employment_contract && g.engagement === 'contract' ? 'employee_contract'
    : g.primary_role !== 'media_buying' && g.primary_role !== 'mixed_marketing' ? 'off_topic'
    : g.paid_ads_share !== 'main' && g.paid_ads_share !== 'part' ? 'off_topic'
    // The work is in an excluded country even when the company is not: LinkedIn's own place for the
    // job (run.ts) or the place the AI read. Kept until 17 Dec 2026, when India joined the list.
    : [cc, g.required_country?.trim().toUpperCase()].some((c) => c && excluded.includes(c)) ? 'excluded_location'
    : 'keep';
}

/** Strong = the job IS running paid ads; Possible = a marketing role with ads as a named main duty. */
export function jobFit(g: JobRead): 'Strong' | 'Possible' {
  return g.primary_role === 'media_buying' && g.paid_ads_share === 'main' ? 'Strong' : 'Possible';
}

// ------------------------------------------------------------------ free pre-check

const INTERN = /\b(intern|internship|trainee|stagiaire|est[aá]gi[oa]|estagi[aá]ri[oa]|praktikant(in)?|werkstudent(in)?|apprentice(ship)?|becari[oa]|pr[aá]cticas)\b/i;
// Any sign of outside or part-time work sends a "Full-time" labelled job to the AI anyway.
const OUTSIDE = /\b(freelanc\w*|contractor|contract basis|contract role|contract position|part[- ]?time|retainer|project[- ]based|per project|consultan(t|cy)|hourly|per hour|commission|1099|b2b|self[- ]employed|independent|pj|meio per[ií]odo|tempo parcial|aut[oó]nom[oa]|ind[eé]pendant|medio tiempo|teilzeit|freiberuf\w*|zzp)\b/i;

/**
 * Jobs no AI needs to read: internships (label or title), and jobs LinkedIn labels
 * Full-time whose title and text never mention freelance, contract or part-time work.
 * LinkedIn ignores the contract/part-time search filter: 958 of the 1,709 jobs on 27 Nov
 * were full-time. Measured on all 2,313 stored jobs: this stops 1,070 before the AI; the 12
 * earlier "keeps" it drops were fixed-term, cover, temporary or intern roles, or salaried
 * jobs with no outside-work words.
 */
// A gambling business named in the job's title or the company's name: no AI needed.
const GAMBLING = /\b(casinos?|i-?gaming|gambling|sportsbooks?|sports ?betting|bookmakers?|poker|lottery|bingo|bet365|betway|stake\.com)\b/i;

export function jobPrefilter(j: { title?: unknown; employmentType?: unknown; descriptionText?: unknown; companyName?: unknown }): { verdict: 'pre_internship' | 'pre_fulltime' | 'pre_restricted'; reason: string } | null {
  const label = String(j.employmentType ?? '');
  const title = String(j.title ?? '');
  if (GAMBLING.test(`${title} ${String(j.companyName ?? '')}`)) return { verdict: 'pre_restricted', reason: `word rule · gambling: "${`${title} ${String(j.companyName ?? '')}`.match(GAMBLING)![0]}" · role:- · ?` };
  if (/^(internship|volunteer)$/i.test(label) || INTERN.test(title)) return { verdict: 'pre_internship', reason: `word rule · ${label || '?'} · role:- · ?` };
  if (/^full-time$/i.test(label) && !OUTSIDE.test(`${title} ${String(j.descriptionText ?? '')}`)) return { verdict: 'pre_fulltime', reason: `word rule · ${label} · role:- · ?` };
  return null;
}

/**
 * Ways to recognise the same company across jobs: its LinkedIn company page and its
 * normalised name. Two keys because some jobs carry only one of them. The 3 Nov week had
 * bwise Media ×3 and Natura Labs ×3: one company is one DM, so the later jobs are dropped.
 */
export function companyKeys(j: { companyLinkedinUrl?: unknown; companyName?: unknown }): string[] {
  const keys: string[] = [];
  const slug = String(j.companyLinkedinUrl ?? '').split('?')[0].toLowerCase().match(/linkedin\.com\/company\/([^/]+)/)?.[1];
  if (slug) keys.push(`li:${slug}`);
  const name = String(j.companyName ?? '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
  if (name) keys.push(`name:${name}`);
  return keys;
}

/** Company key -> the first kept job of that company. */
export function keptCompanies(jobs: Iterable<Judged>): Map<string, string> {
  const by = new Map<string, string>();
  for (const x of jobs) if (x.verdict === 'keep' && x.raw) for (const k of companyKeys(x.raw)) if (!by.has(k)) by.set(k, x.id);
  return by;
}

export const UNREVIEWED = 'Unreviewed - check by hand (first, looser check on 3 Nov)';

/**
 * Sheet rows whose Fit cell must change: jobs once kept that today's rules drop ("Weak -
 * skip (...)"), and first-run keeps never judged again (no raw job was saved for them, so
 * they cannot be). A mark already sent is not sent again: jobs-run used to re-send the same
 * 15 rows every run.
 */
export function marksToSend(shown: Iterable<string>, jobs: Record<string, Judged>, sent: Record<string, string> = {}): { id: string; fit: string }[] {
  const out: { id: string; fit: string }[] = [];
  for (const id of shown) {
    const j = jobs[id];
    const fit = !j ? UNREVIEWED : j.verdict !== 'keep' ? `Weak - skip (${j.verdict})` : null;
    if (fit && sent[id] !== fit) out.push({ id, fit });
  }
  return out;
}
