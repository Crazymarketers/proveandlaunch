/**
 * What a domain's public DNS says about sending email: its SPF record, its DMARC record and where its mail goes.
 *
 * Why shared: Sales setup shows it to an owner (2.18), and the SMS area's newsletter senders can't be approved without
 * SPF and DMARC on the From domain, which Gmail, Yahoo and Outlook require of bulk senders (finding IND-017,
 * docs/industry/marketing/RULES.md). Uses public DNS over HTTPS: no keys, and nothing but the domain name is sent.
 */

/** What a domain's DNS says about sending: SPF, DMARC and where its mail goes. DKIM depends on the provider's selector. */
export type DomainCheck = { domain: string; spf: string | null; dmarc: string | null; mx: string[]; error: string | null };
/** The fetch shape used, so tests can answer DNS without the network. */
export type DnsFetcher = (url: string, init: { headers: Record<string, string>; signal: AbortSignal }) => Promise<{ ok: boolean; json(): Promise<unknown> }>;
const DOMAIN = /^(?=.{3,200}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i;

/** Reads public DNS over HTTPS (no keys, nothing about the business is sent but the domain name). */
export async function checkDomain(domain: string, fetcher: DnsFetcher = fetch as unknown as DnsFetcher): Promise<DomainCheck> {
  const d = domain.trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/.*$/, "");
  if (!DOMAIN.test(d)) return { domain: d, spf: null, dmarc: null, mx: [], error: "That doesn’t look like a domain, like yourbusiness.com." };
  const ask = async (name: string, type: "TXT" | "MX") => {
    const r = await fetcher(`https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(name)}&type=${type}`, { headers: { accept: "application/dns-json" }, signal: AbortSignal.timeout(4000) });
    if (!r.ok) throw new Error("dns");
    const j = (await r.json()) as { Answer?: { data: string }[] };
    return (j.Answer ?? []).map((a) => String(a.data).replace(/^"|"$/g, "").replace(/"\s*"/g, ""));
  };
  try {
    const [txt, dmarc, mx] = await Promise.all([ask(d, "TXT"), ask(`_dmarc.${d}`, "TXT"), ask(d, "MX")]);
    return { domain: d, spf: txt.find((t) => /^v=spf1/i.test(t)) ?? null, dmarc: dmarc.find((t) => /^v=DMARC1/i.test(t)) ?? null, mx: mx.map((m) => m.split(" ").pop()!.replace(/\.$/, "")).slice(0, 5), error: null };
  } catch {
    return { domain: d, spf: null, dmarc: null, mx: [], error: "We couldn’t read this domain’s DNS just now. Try again in a minute." };
  }
}

