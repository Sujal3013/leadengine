// Wires the engine from environment variables. A paid source or the validator
// without a key is simply left out, so the waterfall shrinks instead of erroring.
import { CircuitBreaker } from '../shared/breaker.ts';
import { loadConfig } from '../config.ts';
import type { Engine } from './engine.ts';
import { betterContact } from './sources/bettercontact.ts';
import { fullEnrich } from './sources/fullenrich.ts';
import { textSource } from './sources/text.ts';
import { twilioValidator } from './sources/twilio.ts';
import { websiteSource } from './sources/website.ts';
import type { Store } from '../storage/store.ts';
import type { PaidSource } from '../shared/types.ts';

export function buildEngine(store: Store, env = process.env): Engine {
  const cfg = loadConfig();
  const paid: PaidSource[] = [];
  // ENRICH_PAID=off leaves every billed part out, whatever keys are in .env.
  if (cfg.enrichPaid && env.BETTERCONTACT_API_KEY) paid.push(betterContact({ apiKey: env.BETTERCONTACT_API_KEY, creditUsd: cfg.creditUsd }));
  if (cfg.enrichPaid && env.FULLENRICH_API_KEY) paid.push(fullEnrich({ apiKey: env.FULLENRICH_API_KEY, creditUsd: cfg.creditUsd }));
  const validator = cfg.enrichPaid && env.TWILIO_ACCOUNT_SID && env.TWILIO_AUTH_TOKEN
    ? twilioValidator({ sid: env.TWILIO_ACCOUNT_SID, token: env.TWILIO_AUTH_TOKEN })
    : undefined;
  return {
    store,
    cfg,
    free: [textSource, websiteSource()],
    paid,
    validator,
    breaker: new CircuitBreaker(cfg.breaker),
    now: () => new Date(),
    log: (m) => console.log(`  ${new Date().toLocaleTimeString()}  ${m}`),
  };
}
