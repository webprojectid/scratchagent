/**
 * Email canonicalization and disposable-domain protection against multi-account
 * Free quota farming.
 */

const DISPOSABLE_EMAIL_DOMAINS = new Set([
  "10minutemail.com",
  "10minutemail.net",
  "10minutemail.org",
  "20minutemail.com",
  "burnermail.io",
  "crazymailing.com",
  "discard.email",
  "discardmail.com",
  "dispostable.com",
  "dropmail.me",
  "emailondeck.com",
  "fakeinbox.com",
  "fakemail.net",
  "generator.email",
  "getairmail.com",
  "getnada.com",
  "grr.la",
  "guerrillamail.biz",
  "guerrillamail.com",
  "guerrillamail.de",
  "guerrillamail.info",
  "guerrillamail.net",
  "guerrillamail.org",
  "guerrillamailblock.com",
  "harakirimail.com",
  "inboxkitten.com",
  "jetable.org",
  "linshi-email.com",
  "mailcatch.com",
  "maildrop.cc",
  "mailexpire.com",
  "mailforspam.com",
  "mailinator.com",
  "mailinator.net",
  "mailnesia.com",
  "mailnull.com",
  "mailsac.com",
  "mintemail.com",
  "mohmal.com",
  "moakt.com",
  "mytemp.email",
  "nada.email",
  "pokemail.net",
  "sharklasers.com",
  "spam4.me",
  "spamgourmet.com",
  "temp-mail.io",
  "temp-mail.org",
  "tempail.com",
  "tempinbox.com",
  "tempmail.com",
  "tempmail.dev",
  "tempmail.net",
  "tempmail.org",
  "tempmail.plus",
  "tempmailo.com",
  "tempr.email",
  "throwaway.email",
  "throwawaymail.com",
  "tmpmail.net",
  "tmpmail.org",
  "trashmail.com",
  "trashmail.de",
  "trashmail.net",
  "wegwerfmail.de",
  "yopmail.com",
  "yopmail.fr",
  "yopmail.net",
]);

const DOMAIN_ALIASES: Record<string, string> = {
  "googlemail.com": "gmail.com",
  "pm.me": "proton.me",
  "protonmail.ch": "proton.me",
  "protonmail.com": "proton.me",
};

const DOT_INSENSITIVE_DOMAINS = new Set(["gmail.com"]);

export function extractEmailParts(rawEmail: string): { local: string; domain: string } | null {
  const clean = rawEmail.trim().toLowerCase();
  const at = clean.lastIndexOf("@");
  if (at <= 0 || at === clean.length - 1) return null;
  const local = clean.slice(0, at).trim();
  const domain = clean.slice(at + 1).replace(/\.+$/, "").trim();
  if (!local || !domain || !domain.includes(".")) return null;
  return { local, domain };
}

/**
 * Canonicalizes an email so alias/dot tricks ("u.s.e.r+farm1@googlemail.com")
 * resolve to the same canonical quota identity ("user@gmail.com").
 */
export function canonicalizeEmail(rawEmail: string): string {
  const parts = extractEmailParts(rawEmail);
  if (!parts) return rawEmail.trim().toLowerCase();

  const canonicalDomain = DOMAIN_ALIASES[parts.domain] ?? parts.domain;
  const plusIndex = parts.local.indexOf("+");
  let canonicalLocal = plusIndex > 0 ? parts.local.slice(0, plusIndex) : parts.local;

  if (DOT_INSENSITIVE_DOMAINS.has(canonicalDomain)) {
    const withoutDots = canonicalLocal.replace(/\./g, "");
    if (withoutDots.length > 0) canonicalLocal = withoutDots;
  }

  return `${canonicalLocal}@${canonicalDomain}`;
}

/**
 * Checks whether an email uses a known disposable/throwaway inbox service
 * (or a subdomain of one).
 */
export function isDisposableEmail(rawEmail: string): boolean {
  const parts = extractEmailParts(rawEmail);
  if (!parts) return false;
  if (DISPOSABLE_EMAIL_DOMAINS.has(parts.domain)) return true;
  for (const blocked of DISPOSABLE_EMAIL_DOMAINS) {
    if (parts.domain.endsWith(`.${blocked}`)) return true;
  }
  return false;
}
