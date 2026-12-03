// 'max' metadata is required: the default 'min' build cannot tell mobile from landline.
import { parsePhoneNumberFromString, type CountryCode } from 'libphonenumber-js/max';
import type { LineType } from './types.ts';

export interface NormalPhone {
  e164: string;
  country: string | null;
  /** Offline guess. 'unknown' covers FIXED_LINE_OR_MOBILE (all of US/CA) — the validator decides those. */
  libType: LineType;
}

/**
 * A bare national number is only accepted when we know the lead's country.
 * Without it "8005551234" could be an Indian mobile or a US toll-free line,
 * which the old tool learned the hard way.
 */
export function normalizePhone(raw: string, defaultCountry?: string | null): NormalPhone | null {
  const cleaned = raw.trim().replace(/^00/, '+');
  if (!cleaned.startsWith('+') && !defaultCountry) return null;
  const p = parsePhoneNumberFromString(cleaned, (defaultCountry ?? undefined) as CountryCode | undefined);
  if (!p || !p.isValid()) return null;
  const t = p.getType();
  const libType: LineType =
    t === 'MOBILE' ? 'mobile'
    : t === 'FIXED_LINE' || t === 'TOLL_FREE' || t === 'SHARED_COST' || t === 'UAN' ? 'landline'
    : t === 'VOIP' ? 'voip'
    : 'unknown';
  return { e164: p.number, country: p.country ?? null, libType };
}
