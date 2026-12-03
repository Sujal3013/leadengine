// Pull emails and phone numbers out of free text or HTML. Deliberately strict:
// a false contact costs more (a wrong-person message) than a missed one.

const EMAIL = /[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,24}/gi;
const NOT_A_TLD = /\.(png|jpe?g|gif|webp|svg|css|js|ico|woff2?)$/i;
// Placeholders from templates and site builders ("you@company.com"), never a real contact.
const JUNK_DOMAINS = /(^|\.)(example\.(com|org|net)|sentry\.io|wixpress\.com|domain\.com|email\.com|yourdomain\.com|yourcompany\.com|company\.com|mysite\.com|website\.com|test\.com|godaddy\.com)$/i;
const JUNK_LOCAL = /^(you|your|yourname|name|user|username|someone|email|test|john\.?doe|jane\.?doe|firstname|first\.last)$/i;

// Link-in-bio, booking, shortener and social hosts. A lead's "website" on one of these is
// not their company's site: a free-source run on 27 Nov 2026 took a Calendly link as the
// company site and kept a Calendly address as the "company email".
const LINK_HOSTS = /(^|\.)(calendly\.com|cal\.com|zcal\.co|tidycal\.com|youcanbook\.me|acuityscheduling\.com|setmore\.com|koalendar\.com|linktr\.ee|linkin\.bio|lnk\.bio|bio\.link|beacons\.ai|bit\.ly|tinyurl\.com|lnkd\.in|t\.co|wa\.me|whatsapp\.com|linkedin\.com|instagram\.com|facebook\.com|fb\.me|fb\.com|x\.com|twitter\.com|youtube\.com|youtu\.be|tiktok\.com|medium\.com|substack\.com|notion\.site|forms\.gle|google\.com|typeform\.com)$/i;

/** True for a host that holds links or bookings, not a company's own website. */
export function isLinkService(host: string): boolean {
  return LINK_HOSTS.test(host.toLowerCase().replace(/^www\./, ''));
}

export function isJunkEmail(e: string): boolean {
  const [local = '', domain = ''] = e.toLowerCase().split('@');
  return NOT_A_TLD.test(e) || JUNK_DOMAINS.test(domain) || JUNK_LOCAL.test(local);
}

export function extractEmails(text: string): string[] {
  const out = new Set<string>();
  for (const m of text.matchAll(EMAIL)) {
    const e = m[0].toLowerCase().replace(/^mailto:/, '').replace(/\.+$/, '');
    if (isJunkEmail(e)) continue;
    out.add(e);
  }
  return [...out];
}

/**
 * Phones from explicit markup (tel:, wa.me, WhatsApp send links) are trusted even
 * when written nationally; in running text only an explicit +country number counts.
 */
export function extractPhones(text: string): { value: string; via: string }[] {
  const out = new Map<string, string>();
  const add = (v: string, via: string) => {
    const digits = v.replace(/[^\d+]/g, '');
    if (digits.replace('+', '').length >= 8 && !out.has(digits)) out.set(digits, via);
  };
  for (const m of text.matchAll(/tel:([+\d][\d\s().-]{6,20})/gi)) add(m[1], 'tel');
  for (const m of text.matchAll(/wa\.me\/(\d{8,15})/gi)) add('+' + m[1], 'whatsapp');
  for (const m of text.matchAll(/whatsapp\.com\/send\/?\?phone=\+?(\d{8,15})/gi)) add('+' + m[1], 'whatsapp');
  for (const m of text.matchAll(/(?<![\w+])\+\d[\d\s().-]{7,18}\d/g)) add(m[0], 'text');
  return [...out].map(([value, via]) => ({ value, via }));
}
