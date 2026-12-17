// LinkedIn Jobs rules (src/jobs/rules.ts): verdicts, one lead per company, and sheet marks sent once.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DRY_AFTER, planJobSearches } from '../src/jobs/plan.ts';
import { companyKeys, jobFit, jobPrefilter, jobVerdict, keptCompanies, marksToSend, UNREVIEWED, type JobRead, type Judged } from '../src/jobs/rules.ts';

const read = (o: Partial<JobRead>): JobRead => ({
  employer_type: 'direct_company', engagement: 'contract', primary_role: 'media_buying', language: 'en',
  company_country: 'US', remote_ok: true, employment_contract: false, paid_ads_share: 'main', local_only: false, required_country: null, languages_required: [], restricted_business: 'none', hire_type: 'freelance_or_project', what_they_need: '', first_dm: '', ...o,
});

test('only freelance, contractor or agency jobs are leads; employee jobs of any kind are not', () => {
  const ex = ['IN'];
  assert.equal(jobVerdict(read({ hire_type: 'freelance_or_project' }), ex), 'keep');
  assert.equal(jobVerdict(read({ hire_type: 'agency_or_partner' }), ex), 'keep');
  for (const h of ['employee_permanent', 'employee_contract', 'unclear'] as const) assert.equal(jobVerdict(read({ engagement: 'part_time', hire_type: h }), ex), 'permanent_job', h);
});

test('gambling and illegal work is never a lead; agencies listing gambling among clients too, unless allowed', () => {
  const ex = ['IN'];
  assert.equal(jobVerdict(read({ restricted_business: 'gambling' }), ex), 'restricted_business');
  assert.equal(jobVerdict(read({ restricted_business: 'illegal' }), ex), 'restricted_business');
  assert.equal(jobVerdict(read({ restricted_business: 'mixed_includes_gambling' }), ex), 'restricted_business');
  assert.equal(jobVerdict(read({ restricted_business: 'mixed_includes_gambling' }), ex, ['en', 'hi'], true), 'keep', 'GAMBLING_MIXED=keep');
  assert.equal(jobVerdict(read({ restricted_business: 'high_risk' }), ex), 'keep', 'forex / nutra: legal, kept by default');
  assert.equal(jobVerdict(read({ restricted_business: 'high_risk' }), ex, ['en', 'hi'], false, true), 'restricted_business', 'HIGH_RISK=drop');
  assert.equal(jobPrefilter({ title: 'Paid Social Manager iGaming (m/f/x)', employmentType: 'Contract' })?.verdict, 'pre_restricted');
  assert.equal(jobPrefilter({ title: 'Media Buyer', companyName: 'Crown Coins Casino', employmentType: 'Contract' })?.verdict, 'pre_restricted');
  assert.equal(jobPrefilter({ title: 'Media Buyer', companyName: 'Natura Labs', employmentType: 'Contract', descriptionText: 'clients in travel, gambling, retail' }), null, 'a mention in the text is for the AI to read');
});

test('jobs the team cannot serve remotely in English or Hindi are not leads', () => {
  const ex = ['IN'];
  assert.equal(jobVerdict(read({ local_only: true }), ex), 'local_only', 'on-site / hybrid / must live in a place');
  assert.equal(jobVerdict(read({ local_only: true, required_country: 'IN', company_country: 'IN' }), ['PK']), 'keep', 'a job to be done from India: the team is there');
  assert.equal(jobVerdict(read({ language: 'pt' }), ex), 'language_required', 'a job written in Portuguese');
  assert.equal(jobVerdict(read({ languages_required: ['de'] }), ex), 'language_required');
  assert.equal(jobVerdict(read({ languages_required: ['en', 'hi'] }), ex), 'keep');
  assert.equal(jobVerdict(read({ language: 'es' }), ex, ['en', 'hi', 'es']), 'keep', 'OK_LANGUAGES can add a language');
});

test('salaried fixed-term jobs and roles where ads are a side line are not leads; Strong means the job is running ads', () => {
  const ex = ['IN'];
  assert.equal(jobVerdict(read({ engagement: 'contract', employment_contract: true }), ex), 'employee_contract', '12-month fixed term at a big brand');
  assert.equal(jobVerdict(read({ engagement: 'part_time', employment_contract: true, paid_ads_share: 'part' }), ex), 'keep', 'a part-time paid media role is not a fixed-term job');
  assert.equal(jobVerdict(read({ primary_role: 'mixed_marketing', paid_ads_share: 'minor' }), ex), 'off_topic');
  assert.equal(jobVerdict(read({ primary_role: 'mixed_marketing', paid_ads_share: 'part', engagement: 'part_time' }), ex), 'keep');
  assert.equal(jobFit(read({})), 'Strong');
  assert.equal(jobFit(read({ primary_role: 'media_buying', paid_ads_share: 'part' })), 'Possible');
  assert.equal(jobFit(read({ primary_role: 'mixed_marketing', paid_ads_share: 'main' })), 'Possible');
});

test('free pre-check: internships and plain full-time jobs never reach the AI; any outside-work word does', () => {
  assert.equal(jobPrefilter({ title: 'Social Media Marketing Intern', employmentType: 'Part-time' })?.verdict, 'pre_internship');
  assert.equal(jobPrefilter({ title: 'Marketing', employmentType: 'Volunteer' })?.verdict, 'pre_internship');
  assert.equal(jobPrefilter({ title: 'Paid Social Manager', employmentType: 'Full-time', descriptionText: 'Join our team in London. Pension and 25 days holiday.' })?.verdict, 'pre_fulltime');
  for (const text of ['This is a freelance role.', 'Part-time, 20 hours a week', 'Contrato PJ', 'Paid hourly']) {
    assert.equal(jobPrefilter({ title: 'Meta Ads Specialist', employmentType: 'Full-time', descriptionText: text }), null, text);
  }
  assert.equal(jobPrefilter({ title: 'Meta Ads Specialist', employmentType: 'Contract', descriptionText: '' }), null, 'a contract label goes to the AI');
  assert.equal(jobPrefilter({ title: 'International Marketing Lead', employmentType: 'Contract' }), null, '"International" is not "intern"');
});

test('job verdicts: recruiters, full-time, other roles and excluded countries are dropped', () => {
  const ex = ['IN', 'PK', 'BD', 'LK'];
  assert.equal(jobVerdict(read({}), ex), 'keep');
  assert.equal(jobVerdict(read({ employer_type: 'agency_for_own_clients', primary_role: 'mixed_marketing' }), ex), 'keep');
  assert.equal(jobVerdict(read({ employer_type: 'staffing_or_recruiter' }), ex), 'recruiter');
  assert.equal(jobVerdict(read({ engagement: 'fulltime' }), ex), 'fulltime');
  assert.equal(jobVerdict(read({ primary_role: 'creative_or_content' }), ex), 'off_topic');
  assert.equal(jobVerdict(read({ company_country: ' in ' }), ex), 'excluded_location');
});

test('the same company is recognised by its LinkedIn page or its name', () => {
  assert.deepEqual(companyKeys({ companyLinkedinUrl: 'https://www.linkedin.com/company/bwise-media/?trk=x', companyName: 'bwise Media' }), ['li:bwise-media', 'name:bwisemedia']);
  const kept: Judged[] = [
    { id: '1', verdict: 'keep', reason: '', at: '', raw: { companyName: 'Natura Labs' } },
    { id: '2', verdict: 'off_topic', reason: '', at: '', raw: { companyName: 'Other Co' } },
  ];
  const by = keptCompanies(kept);
  assert.equal(by.get(companyKeys({ companyName: 'NATURA labs.' })[0]), '1');
  assert.equal(by.has('name:otherco'), false, 'only kept jobs claim a company');
});

test('re-check marks: weak rows and never-rechecked rows are marked once, then not again', () => {
  const jobs: Record<string, Judged> = {
    a: { id: 'a', verdict: 'keep', reason: '', at: '' },
    b: { id: 'b', verdict: 'recruiter', reason: '', at: '' },
  };
  const first = marksToSend(['a', 'b', 'c'], jobs);
  assert.deepEqual(first, [{ id: 'b', fit: 'Weak - skip (recruiter)' }, { id: 'c', fit: UNREVIEWED }]);
  const sent = Object.fromEntries(first.map((m) => [m.id, m.fit]));
  assert.deepEqual(marksToSend(['a', 'b', 'c'], jobs, sent), []);
  jobs.b.verdict = 'fulltime'; // a later re-judge with a different reason is sent again
  assert.deepEqual(marksToSend(['b'], jobs, sent), [{ id: 'b', fit: 'Weak - skip (fulltime)' }]);
});

test('NO_JOBS_FROM=IN: an Indian job counts only when it is freelance or for an agency', () => {
  const v = (over: Partial<JobRead>) => jobVerdict(read(over), [], ['en', 'hi'], false, false, 'IN', ['IN']);
  assert.equal(v({ company_country: 'IN', engagement: 'contract', hire_type: 'freelance_or_project' }), 'no_jobs_country');
  assert.equal(v({ company_country: 'US', required_country: 'IN', engagement: 'part_time', hire_type: 'freelance_or_project' }), 'no_jobs_country', 'a US company, the job is in India');
  assert.equal(v({ company_country: 'IN', engagement: 'freelance', hire_type: 'freelance_or_project' }), 'keep');
  assert.equal(v({ company_country: 'IN', engagement: 'contract', hire_type: 'agency_or_partner' }), 'keep');
  assert.equal(v({ company_country: 'GB', engagement: 'contract', hire_type: 'freelance_or_project' }), 'keep', 'other countries as before');
});

test('India excluded (HOME_MAX_SHARE=0, 17 Dec 2026): no Indian job at all, also from a foreign company or for an India-based provider', () => {
  const v = (over: Partial<JobRead>) => jobVerdict(read(over), ['PK', 'IN'], ['en', 'hi'], false, false, '', ['IN']);
  assert.equal(v({ company_country: 'IN', engagement: 'freelance', hire_type: 'freelance_or_project' }), 'excluded_location');
  assert.equal(v({ company_country: 'US', required_country: 'IN', engagement: 'freelance' }), 'excluded_location', 'LinkedIn places the job in India');
  assert.equal(v({ company_country: 'US', required_country: 'IN', local_only: true, engagement: 'freelance' }), 'local_only', 'an India-based provider is no longer served');
  assert.equal(v({ company_country: 'GB', engagement: 'freelance' }), 'keep');
});

test('job searches: proven ones in full, new words on a small trial, long dry ones nearly off, never gone', () => {
  const now = new Date('2026-12-17T04:00:00Z');
  const url = (geo: string, k: string) => `https://www.linkedin.com/jobs/search/?keywords=${encodeURIComponent(`"${k}"`)}&f_TPR=r43200&geoId=${geo}`;
  const jobs: Record<string, Judged> = {};
  const put = (n: number, geo: string, k: string, verdict: string, at = '2026-12-16T04:00:00Z') => {
    for (let i = 0; i < n; i++) { const id = `${geo}-${k}-${verdict}-${at}-${i}`; jobs[id] = { id, verdict, reason: '', at, raw: { inputUrl: url(geo, k) } }; }
  };
  put(DRY_AFTER, '1', 'paid media', 'fulltime');
  put(DRY_AFTER, '1', 'paid social', 'fulltime'); put(1, '1', 'paid social', 'keep');
  put(100, '1', 'media buyer', 'recruiter');
  put(DRY_AFTER, '1', 'old words', 'fulltime', '2026-11-01T04:00:00Z');
  put(60, '1', 'unread words', 'unjudged');
  const plan = planJobSearches({ jobs }, { Worldwide: '1' }, ['paid media', 'paid social', 'media buyer', 'old words', 'unread words', 'New Words'], 100, now);
  assert.deepEqual(plan.map((p) => [p.kind, p.limit, p.keywords]), [
    ['full', 100, ['paid social', 'media buyer']],
    ['trial', 25, ['old words', 'unread words', 'New Words']],
    ['dry', 10, ['paid media']],
  ]);
  assert.deepEqual(planJobSearches({ jobs: {} }, { Worldwide: '1', UK: '2' }, ['a'], 20).map((p) => [p.market, p.limit]), [['Worldwide', 20], ['UK', 20]], 'per_keyword is never raised');
});
