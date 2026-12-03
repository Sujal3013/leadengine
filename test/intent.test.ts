// Buyer intent: the free word rules, the points, and what gets searched.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { searchQueries } from '../src/discovery/discover.ts';
import { MAX_POINTS, prefilter, score } from '../src/discovery/intent.ts';
import type { Plan } from '../src/discovery/planner.ts';

test('prefilter drops clear job seekers, CV requests, sellers and courses', () => {
  const v = (s: string) => prefilter(s)?.verdict ?? null;
  assert.equal(v('#OpenToWork Performance marketer with 5 years of Meta ads experience'), 'pre_job');
  assert.equal(v('Digital Marketing Executive wanted. Immediate joiners. Share your CV at jobs@x.com'), 'pre_job');
  assert.equal(v('I help D2C brands hit 4x ROAS with Meta ads. Book a free audit below'), 'pre_seller');
  assert.equal(v('Are you getting clicks but no sales? Most brands make this mistake... DM me "ROAS"'), 'pre_seller');
  assert.equal(v('Enrollment open! Our Meta ads masterclass starts Monday'), 'pre_training');
});

test('prefilter never drops a buyer\'s ask, whatever else the post says', () => {
  for (const s of [
    'Looking for a freelance media buyer for our skincare brand. Share your case studies, DM me',
    'We are hiring a freelance Meta ads expert on retainer. Send your CV and rates',
    'Need someone to run our Facebook ads. Are you a fit? Comment below',
    'Can anyone recommend a Meta ads agency for a Shopify store?',
    'Apply now: freelance Meta ads specialist, project basis, CTC negotiable',
    'Our ROAS dropped 40% this month after the iOS update. Frustrating.',
  ]) assert.equal(prefilter(s), null, s);
});

test('points: the checklist adds up to tiers; a referral is never above review', () => {
  assert.equal(MAX_POINTS, 19);
  const all = { wants_outside_help: true, decision_maker: true, own_business: true, paid_engagement: true, specific_problem: true, budget_or_timing: true, invites_contact: true, asks_for_proof: true, service_match: true };
  assert.deepEqual([score(all).points, score(all).tier], [19, 'hot']);
  assert.equal(score({ wants_outside_help: true, decision_maker: true, service_match: true }).tier, 'strong');
  assert.equal(score({ wants_outside_help: true, service_match: true }).tier, 'review');
  assert.equal(score({ invites_contact: true }).tier, 'low', 'a DM invite alone is not a buyer');
  assert.equal(score(all, 'referral').tier, 'review');
  assert.equal(score({ wants_outside_help: true, decision_maker: true }).signals, 'wants outside help +4 · decision-maker +3');
  assert.deepEqual(score(null), { points: 0, tier: 'low', signals: '' });
});

test('queries: the input\'s own phrases are searched quoted, as written; planner job queries go when hiring is off', () => {
  const plan: Plan = { queries: ['need media buyer', 'hiring paid media specialist', 'our ads not converting'], terms: [], roles: ['paid media specialist'], pains: [], negatives: [], targets: [], made_at: '' };
  assert.deepEqual(searchQueries({ queries: ['send your commercials', '"share your case studies"', 'send your commercials'] }, plan, false), ['"send your commercials"', '"share your case studies"']);
  assert.deepEqual(searchQueries({}, plan, false), ['need media buyer', 'our ads not converting']);
  assert.deepEqual(searchQueries({}, plan, true), plan.queries);
});
