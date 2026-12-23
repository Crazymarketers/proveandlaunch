/**
 * Masking personal and health data before anything goes to a model outside the platform (blueprint "Privacy Shield").
 *
 * Microsoft Presidio (self-hosted: services/assistant, profile "presidio") finds names, addresses, dates and the rest,
 * and replaces each with its type, like <PERSON>. Our own pass then runs over Presidio's output as a second net for the
 * patterns we can match exactly (emails, phone numbers, US social security numbers, card numbers, dates of birth and
 * medical record numbers).
 *
 * Without Presidio only our own pass runs, which can't find names, so the text is reported as not fully masked and the
 * policy check (./policy.ts) refuses to send personal data to an outside model. If Presidio is configured and fails, the
 * call fails: nothing is sent unmasked (fail closed). Health and legal data need a BAA whatever the masking.
 */

/** What a masker returns: the masked text and how many of each kind it replaced. */
export type MaskResult = { text: string; found: Record<string, number> };
/** A masker. `complete` is true only for one that also finds names (Presidio). */
export type Masker = { complete: boolean; mask(text: string): Promise<MaskResult> };

const luhn = (digits: string) => {
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    let d = Number(digits[digits.length - 1 - i]);
    if (i % 2) { d *= 2; if (d > 9) d -= 9; }
    sum += d;
  }
  return sum % 10 === 0;
};

// Order matters: the most specific patterns go first so a card number isn't half-eaten as a phone number.
const RULES: { type: string; re: RegExp; ok?: (m: string) => boolean }[] = [
  { type: "EMAIL_ADDRESS", re: /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g },
  { type: "CREDIT_CARD", re: /\b(?:\d[ -]?){12,18}\d\b/g, ok: (m) => luhn(m.replace(/\D/g, "")) },
  { type: "US_SSN", re: /\b\d{3}-\d{2}-\d{4}\b/g },
  { type: "MEDICAL_RECORD_NUMBER", re: /\b(?:MRN|medical record(?: number)?|chart)\s*[:#]?\s*[A-Z0-9-]{4,}/gi },
  { type: "DATE_OF_BIRTH", re: /\b(?:DOB|date of birth|born)\s*[:#]?\s*\d{1,2}[/.-]\d{1,2}[/.-]\d{2,4}\b/gi },
  { type: "PHONE_NUMBER", re: /(?:\+?\d{1,3}[ .-]?)?\(?\d{3}\)?[ .-]?\d{3}[ .-]?\d{4}\b/g },
];

/** Our own pass: replaces what it can match exactly with <TYPE>. Never finds names; see the module comment. */
export function builtinMask(text: string): MaskResult {
  let out = text;
  const found: Record<string, number> = {};
  for (const r of RULES) {
    out = out.replace(r.re, (m) => {
      if (r.ok && !r.ok(m)) return m;
      found[r.type] = (found[r.type] ?? 0) + 1;
      return `<${r.type}>`;
    });
  }
  return { text: out, found };
}

const add = (a: Record<string, number>, b: Record<string, number>) => {
  for (const [k, v] of Object.entries(b)) a[k] = (a[k] ?? 0) + v;
  return a;
};

/** Settings for the Presidio services (analyzer and anonymizer), with an optional bearer token and fetch for tests. */
export type PresidioConfig = { analyzerUrl: string; anonymizerUrl: string; token?: string | null; fetch?: typeof fetch; timeoutMs?: number };

/** A masker that calls our own Presidio analyzer and anonymizer, then our own pass. Throws when Presidio fails. */
export function presidioMasker(c: PresidioConfig): Masker {
  const f = c.fetch ?? fetch;
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (c.token) headers.authorization = `Bearer ${c.token}`;
  const post = async (url: string, body: unknown) => {
    const res = await f(url, { method: "POST", headers, body: JSON.stringify(body), signal: AbortSignal.timeout(c.timeoutMs ?? 8000), redirect: "manual" });
    if (!res.ok) throw new Error(`The masking service answered ${res.status}`);
    return res.json() as Promise<unknown>;
  };
  return {
    complete: true,
    async mask(text) {
      const results = await post(`${c.analyzerUrl.replace(/\/$/, "")}/analyze`, { text, language: "en" });
      if (!Array.isArray(results)) throw new Error("The masking service gave an answer we can't read");
      const anon = await post(`${c.anonymizerUrl.replace(/\/$/, "")}/anonymize`, { text, analyzer_results: results }) as { text?: unknown };
      if (typeof anon?.text !== "string") throw new Error("The masking service gave an answer we can't read");
      const found: Record<string, number> = {};
      for (const r of results as { entity_type?: unknown }[]) if (typeof r.entity_type === "string") found[r.entity_type] = (found[r.entity_type] ?? 0) + 1;
      const second = builtinMask(anon.text);
      return { text: second.text, found: add(found, second.found) };
    },
  };
}

const httpUrl = (name: string, v: string) => {
  const u = new URL(v);
  if (u.protocol !== "http:" && u.protocol !== "https:") throw new Error(`${name} must be an http(s) address`);
  return u.toString().replace(/\/$/, "");
};

/**
 * Presidio from the Worker's addresses (ASSISTANT_PRESIDIO_URL and ASSISTANT_PRESIDIO_ANONYMIZER_URL), or null when not
 * set up. The token is the one pasted on the console for Presidio (see currentMasker), never an environment variable.
 */
export function maskerFromEnv(env: Record<string, string | undefined> = process.env, token: string | null = null): Masker | null {
  const a = env.ASSISTANT_PRESIDIO_URL, b = env.ASSISTANT_PRESIDIO_ANONYMIZER_URL;
  if (!a || !b) return null;
  return presidioMasker({ analyzerUrl: httpUrl("ASSISTANT_PRESIDIO_URL", a), anonymizerUrl: httpUrl("ASSISTANT_PRESIDIO_ANONYMIZER_URL", b), token });
}

/** The masker to use now: Presidio with its console token when its addresses are set, else null (our own pass only). */
export async function currentMasker(readToken: (key: string) => Promise<string | null>, env: Record<string, string | undefined> = process.env): Promise<Masker | null> {
  if (!env.ASSISTANT_PRESIDIO_URL || !env.ASSISTANT_PRESIDIO_ANONYMIZER_URL) return null;
  return maskerFromEnv(env, await readToken("assistant_presidio"));
}

/**
 * Masks text bound for an outside model. `masked` is true only when a complete masker ran. A failing masker means
 * nothing is sent (ok: false), never an unmasked fallback.
 */
export async function maskForOutsideModel(text: string, masker: Masker | null): Promise<({ ok: true; masked: boolean } & MaskResult) | { ok: false; error: string }> {
  if (!masker) {
    const r = builtinMask(text);
    return { ok: true, text: r.text, masked: false, found: r.found };
  }
  try {
    const r = await masker.mask(text);
    return { ok: true, text: r.text, masked: masker.complete, found: r.found };
  } catch {
    return { ok: false, error: "The masking service isn't answering, so nothing was sent" };
  }
}
