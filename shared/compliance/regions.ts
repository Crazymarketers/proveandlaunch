/**
 * Whether a person is likely in the UK or the EU (and the wider EEA), judged from their email address and phone number.
 *
 * Why: UK and EU GDPR Article 14 requires telling a person where their details came from, at the latest at first
 * contact, when the details came from a data provider (finding IND-007, docs/industry/sales/RULES.md). The platform
 * doesn't hold a reliable country for every contact, so this errs towards "yes": a country-code email domain or a
 * country calling code is enough. A wrong "yes" only adds one line to an email; a wrong "no" could break the law.
 */

/** Country-code email domains of the UK, the EU and the EEA (plus .eu). Generic domains (.com, .org) say nothing. */
const TLDS = new Set([
  "uk", "eu", "ie", "de", "fr", "es", "it", "nl", "be", "lu", "at", "pt", "pl", "se", "dk", "fi", "gr", "cz", "sk", "hu",
  "ro", "bg", "hr", "si", "ee", "lv", "lt", "mt", "cy", "is", "no", "li", "gi",
]);

/** International calling codes for the same countries (UK, EU, EEA, Gibraltar), without the plus. */
const CALLING = [
  "44", "353", "49", "33", "34", "39", "31", "32", "352", "43", "351", "48", "46", "45", "358", "30", "420", "421", "36",
  "40", "359", "385", "386", "372", "371", "370", "356", "357", "354", "47", "423", "350",
];

/** True when the email's country domain or the phone's calling code is in the UK, the EU or the EEA. */
export function ukOrEu(p: { email?: string | null; phone?: string | null }): boolean {
  const tld = p.email?.trim().toLowerCase().split(".").pop() ?? "";
  if (p.email?.includes("@") && TLDS.has(tld)) return true;
  const digits = (p.phone ?? "").trim().startsWith("+") ? p.phone!.replace(/\D/g, "") : "";
  return !!digits && CALLING.some((c) => digits.startsWith(c));
}
