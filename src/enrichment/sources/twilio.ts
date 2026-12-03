// Twilio Lookup v2, Line Type Intelligence ($0.008 / lookup).
import { http } from '../../shared/retry.ts';
import type { LineType, PhoneValidator } from '../../shared/types.ts';

const MAP: Record<string, LineType> = {
  mobile: 'mobile',
  personal: 'mobile',
  landline: 'landline',
  fixedVoip: 'landline',
  tollFree: 'landline',
  nonFixedVoip: 'voip',
};

export function twilioValidator(opts: { sid: string; token: string; fetchImpl?: typeof fetch }): PhoneValidator {
  const auth = 'Basic ' + Buffer.from(`${opts.sid}:${opts.token}`).toString('base64');
  return {
    name: 'twilio',
    costUsd: 0.008,
    async validate(e164: string) {
      const url = `https://lookups.twilio.com/v2/PhoneNumbers/${encodeURIComponent(e164)}?Fields=line_type_intelligence`;
      const { body } = await http(url, { headers: { authorization: auth } }, opts.fetchImpl);
      if (body?.valid === false) return { lineType: 'unknown' as LineType, country: body?.country_code ?? null };
      const t = body?.line_type_intelligence?.type as string | undefined;
      return { lineType: (t && MAP[t]) || 'unknown', country: body?.country_code ?? null };
    },
  };
}
