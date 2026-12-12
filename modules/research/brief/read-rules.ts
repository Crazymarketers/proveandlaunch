import { cleanText, neutralize, REDACTED } from "@/shared/security/prompt-guard";
import { COUNTRIES } from "@/shared/countries";
import { FIELD_VALUES, type BriefField, type BriefValues } from "./fields";

/**
 * Reading a typed (or dictated) brief with simple rules: no network, no AI model, no cost (2026-12-11).
 *
 * When a business writes or speaks its brief and presses Continue, the next steps (audience, locations, job titles,
 * the model's own inputs) should not start blank. With the research AI model set up, read-brief.ts asks it. Without it
 * (the live site has no key yet), or when the model fails, these rules take what the brief itself says, word for word:
 * places it names, industries, job titles, company sizes, a price with its period, the goal, its questions and the
 * people it says it sells to. Nothing is invented: a field the brief doesn't mention is left out, so the person fills
 * it in. Every value goes through the brief field's own schema (fields.ts), the same check an AI suggestion gets.
 *
 * Pure: no database, no network. Exported for tests.
 */

/** What the rules found: the audience sentence in the brief's own words ("" when it names none), and field values. */
export type RulesRead = { audience: string; values: BriefValues };

/** Business words: an audience with these is sold to businesses. Kept close to use-case.ts so both reads agree. */
const BUSINESS = /\b(b2b|owners?|managers?|directors?|heads? of|chief|cfo|ceo|coo|cto|cmo|procurement|purchasing|founders?|administrators?|executives?|officers?|hr|clinics?|firms?|agenc(?:y|ies)|companies|businesses|practices|smes?|smbs?|startups?|enterprises?|schools|hospitals|hotels|restaurants|retailers|stores|shops|landlords|employers|organi[sz]ations)\b/i;
/** Consumer words: an audience with these is people buying for themselves. */
const CONSUMER = /\b(b2c|parents?|mums?|moms?|mothers|fathers|dads?|families|students?|teens?|teenagers?|kids|children|retirees?|pensioners?|shoppers?|consumers?|gamers?|fans?|homeowners?|renters?|tenants|travell?ers?|patients?|pet owners?|young (?:people|adults|professionals)|men|women|individuals|households|commuters|drivers|riders)\b/i;

/** Regex-safe text. */
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/**
 * Places a brief names, shown as written here. Every country (shared/countries.ts, matched with its capital letter so
 * "turkey" or "china" as ordinary words don't count; dictation capitalises names), common short names, regions, and
 * the cities and states businesses name most. The business's own country matters: research listens there.
 */
const PLACES: [RegExp, string][] = [
  ...COUNTRIES.filter((c) => !c.includes("(")).map((c): [RegExp, string] => [new RegExp(`(?<![\\w-])${esc(c).replace(/['’]/g, "['’]")}(?![\\w-])(?! City)`), c]),
  [/\b(?:the )?uk\b|\bbritain\b|\bengland\b/i, "United Kingdom"], [/\b(?:the )?(?:usa|u\.s\.a?\.?)(?![\w.])|\bamerica\b/i, "United States"], [/\buae\b/i, "United Arab Emirates"],
  [/\bwest africa\b/i, "West Africa"], [/\beast africa\b/i, "East Africa"], [/\b(?:across |in |all of )africa\b/i, "Africa"], [/\beurope\b/i, "Europe"], [/\bmiddle east\b/i, "Middle East"],
  ...([
    "Lagos", "Abuja", "Port Harcourt", "Ibadan", "Kano", "Enugu", "Benin City", "Kaduna", "Abeokuta", "Owerri", "Uyo", "Calabar", "Ilorin", "Jos", "Accra", "Kumasi", "Nairobi",
    "Mombasa", "Johannesburg", "Cape Town", "Durban", "Pretoria", "Kigali", "Kampala", "Dar es Salaam", "Cairo", "London", "Manchester", "Birmingham", "Leeds", "Glasgow",
    "Edinburgh", "Dublin", "New York", "Los Angeles", "Chicago", "Houston", "Atlanta", "Miami", "Toronto", "Vancouver", "Sydney", "Melbourne", "Dubai", "Abu Dhabi",
    "Mumbai", "Delhi", "Bangalore", "Paris", "Berlin", "Madrid", "Amsterdam",
    "Texas", "California", "Florida", "Ontario", "Ogun", "Rivers State", "Oyo", "Delta State", "Anambra",
  ].map((c): [RegExp, string] => [new RegExp(`\\b${c}\\b`, "i"), c])),
];

/** Industries, matched on the words a business would use; shown with the label on the right. */
const INDUSTRIES: [RegExp, string][] = ([
  ["dental|dentists?", "Dental clinics"], ["clinics?|hospitals?|healthcare|health care|medical|pharmac(?:y|ies)", "Healthcare"],
  ["restaurants?|eateries|food (?:business(?:es)?|vendors?)|catering", "Restaurants"], ["hotels?|hospitality|short[- ]lets?", "Hospitality"],
  ["real estate|property|properties|landlords?|estate agents?", "Real estate"], ["schools?|education|edtech|universit(?:y|ies)|tutors?", "Education"],
  ["fintech|banks?|banking|microfinance|lenders?|lending", "Financial services"], ["insurance|insurers?", "Insurance"],
  ["e-?commerce|online (?:stores?|shops?|sellers?)", "E-commerce"], ["retail(?:ers)?|supermarkets?", "Retail"],
  ["logistics|delivery|courier|shipping|haulage", "Logistics"], ["construction|builders?|contractors?", "Construction"],
  ["law firms?|lawyers?|legal", "Legal services"], ["accounting|accountants?|bookkeep(?:ing|ers?)", "Accounting"],
  ["saas|software|tech(?:nology)? (?:companies|startups|firms)", "Software"], ["agricultur(?:e|al)|farms?|farmers|farming|agri-?business(?:es)?", "Agriculture"],
  ["beauty|salons?|barbers?|barbershops?|spas?|cosmetics", "Beauty"], ["fitness|gyms?", "Fitness"], ["fashion|clothing|apparel", "Fashion"],
  ["manufactur(?:ing|ers?)|factor(?:y|ies)", "Manufacturing"], ["marketing agenc(?:y|ies)|advertising", "Marketing agencies"],
  ["church(?:es)?|non-?profits?|ngos?|charit(?:y|ies)", "Non-profits"], ["telecoms?|telecommunications", "Telecoms"],
  ["oil and gas|energy|solar", "Energy"], ["automotive|car dealers?|mechanics?", "Automotive"], ["travel agenc(?:y|ies)|tourism", "Travel"],
] as const).map(([words, label]): [RegExp, string] => [new RegExp(`\\b(?:${words})\\b`, "i"), label]);

/** Job titles: the C-suite by their short names, and "<area> manager/director/officer/lead/head" phrases. */
const TITLE_SHORT: [RegExp, string][] = [
  [/\bceos?\b|chief executives?/i, "CEO"], [/\bcfos?\b|chief financial officers?/i, "CFO"], [/\bctos?\b|chief technology officers?/i, "CTO"],
  [/\bcoos?\b|chief operating officers?/i, "COO"], [/\bcmos?\b|chief marketing officers?/i, "CMO"], [/\bco-?founders?|founders?\b/i, "Founder"],
  [/\bbusiness owners?\b/i, "Business owner"], [/\bmanaging directors?\b/i, "Managing director"], [/\bproprietors?(?:esses)?\b/i, "Proprietor"],
];
const TITLE_AREA = "hr|human resources|it|marketing|sales|operations|finance|procurement|purchasing|product|practice|office|clinic|store|shop|restaurant|hotel|school|property|facilit(?:y|ies)|account|brand|growth|engineering|customer success|people|admin|branch|general|project|logistics|supply chain|digital|social media|content";
const TITLE = new RegExp(`\\b(${TITLE_AREA})\\s+(managers?|directors?|officers?|leads?|owners?|heads?|administrators?|executives?)\\b|\\bheads? of (${TITLE_AREA})\\b`, "gi");

/** Currency by symbol, code or word; ambiguous ones ("R", "$" alone in a Canadian brief) are read as written. */
const CURRENCIES: [RegExp, string][] = [
  [/₦|\bngn\b|\bnaira\b/i, "NGN"], [/gh₵|\bghs\b|\bcedis?\b/i, "GHS"], [/\bksh\b|\bkes\b|\bshillings?\b/i, "KES"], [/\bzar\b|\brands?\b/i, "ZAR"],
  [/£|\bgbp\b|\bpounds?\b/i, "GBP"], [/€|\beur\b|\beuros?\b/i, "EUR"], [/₹|\binr\b|\brupees?\b/i, "INR"], [/\bca\$|\bcad\b/i, "CAD"], [/\ba\$|\baud\b/i, "AUD"],
  [/\$|\busd\b|\bdollars?\b/i, "USD"],
];
const CUR = "₦|gh₵|ksh|£|€|₹|ca\\$|a\\$|\\$|ngn|ghs|kes|zar|gbp|eur|inr|cad|aud|usd";
const CUR_WORD = "naira|cedis?|shillings?|rands?|pounds?|euros?|rupees?|dollars?|ngn|ghs|kes|zar|gbp|eur|inr|cad|aud|usd";
const AMOUNT = "(\\d[\\d,]*(?:\\.\\d+)?)\\s*(k|m|thousand|million)?";
const PRICE = new RegExp(`(?:(${CUR})\\s?${AMOUNT}|${AMOUNT}\\s*(${CUR_WORD})\\b)([^.;!?]{0,30})`, "gi");
const PERIOD: [RegExp, "monthly" | "yearly" | "one_time"][] = [
  [/\b(?:per|a|an|each|every|\/)\s*(?:month|mo)\b|\bmonthly\b|\/\s*mo(?:nth)?\b/i, "monthly"],
  [/\b(?:per|a|an|each|every|\/)\s*(?:year|yr|annum)\b|\byearly\b|\bannual(?:ly)?\b/i, "yearly"],
  [/\bone[- ]?(?:off|time)\b|\bonce\b|\boutright\b/i, "one_time"],
];

const QUESTION_LEAD = /\b(?:we|i)\s+(?:want|would like|need|hope|are trying|'d like)\s+to\s+(?:know|find out|learn|test|understand|see|check)\s+(whether|if|which|how|what|why|who|when|where)\s+([^.!?]{6,200})/gi;
const GOAL: [RegExp, "sign_ups" | "purchases" | "clicks"][] = [
  [/\b(?:goal|aim|want|get more|drive|increase|boost|grow|more)\b[^.!?]{0,50}\b(?:sign[- ]?ups?|sign (?:up|ups)|registrations?|subscribers?|subscriptions|downloads|installs|leads|bookings|demos?)\b/i, "sign_ups"],
  [/\b(?:goal|aim|want|get more|drive|increase|boost|grow|more)\b[^.!?]{0,50}\b(?:sales|purchases|orders|revenue|customers? (?:buying|to buy))\b/i, "purchases"],
  [/\b(?:goal|aim|want|get more|drive|increase|boost|grow|more)\b[^.!?]{0,50}\b(?:clicks|traffic|visits|visitors)\b/i, "clicks"],
];
/** Where a brief says who it sells to. "for" comes last: it is common, so its phrase must name people or businesses. */
const AUDIENCE: RegExp[] = [
  /\b(?:our|the)\s+(?:target\s+)?(?:audience|customers|clients|buyers|market|users)\s+(?:is|are|would be|will be|include)\s+([^.!?;]{6,220})/i,
  /\b(?:we|i)\s+(?:sell|offer|market|provide|deliver)\s+(?:[^.!?;]{0,80}?\s)?to\s+([^.!?;]{6,220})/i,
  /\b(?:aimed at|targeting|targeted at|built for|designed for|made for|meant for|for use by)\s+([^.!?;]{6,220})/i,
  /\bfor\s+([^.!?;]{6,220})/i,
];
/** Where an audience phrase stops: the rest of the sentence is about the test, not the people. */
const AUDIENCE_END = /\s*(?:,\s*)?(?:\b(?:so that|so we|so i|because|(?:and )?(?:we|i)(?: really)? (?:want|need|would like|'d like|are trying|hope)|but|to (?:see|find|know|test|learn|help|check)|who (?:we|i) want|which (?:costs|is priced)|it costs|at|for)\s+(?=[₦$£€\d])|\b(?:so that|so we|so i|because|(?:and )?(?:we|i)(?: really)? (?:want|need|would like|'d like|are trying|hope)|but|to (?:see|find|know|test|learn|help|check)|who (?:we|i) want|which (?:costs|is priced)|it costs)\b).*$/i;
/** Competitors the brief names: after "competitors are", "compete with", "alternatives like"… */
const COMPETITORS = /\b(?:competitors?\s*(?:are|include|:)|compete(?:s|ing)? (?:with|against)|alternatives? (?:like|such as|include|are)|(?:people|they|customers) (?:use|go to))\s*([^.!?;]{2,160})/gi;
/** …or a name (capitalised) after "instead of", "switch from" or "rather than". */
const SWITCH_FROM = /\b(?:[Ii]nstead of|[Ss]witch(?:ing)? from|[Rr]ather than|[Rr]eplace)\s+((?:[A-Z][\w&'.-]*\s?){1,4})/g;
const BUSINESS_TYPE = /\b(?:we are|we're|i run|we run|i own|we own|i have|we have|my business is|our business is|our company is)\s+(?:an?\s+|the\s+)([^.,;!?]{3,80})/i;
const OFFER = /\b(?:we|i)\s+(?:sell|offer|make|provide|build|deliver|run)\s+([^.;!?]{3,160})/i;

const sentencesOf = (s: string) => s.split(/(?<=[.!?])\s+|\n+/).map((x) => x.replace(/\s+/g, " ").trim()).filter(Boolean);
const upFirst = (s: string) => (s ? s[0].toUpperCase() + s.slice(1) : s);
const uniq = (xs: string[]) => { const seen = new Set<string>(); return xs.filter((x) => { const k = x.toLowerCase(); if (seen.has(k)) return false; seen.add(k); return true; }); };
const tidy = (s: string) => s.replace(/\s+/g, " ").replace(/^[\s,:;-]+|[\s,:;-]+$/g, "").trim();

/** A value kept only when it passes the field's own schema (the same check an AI suggestion gets). */
function keep<F extends BriefField>(out: BriefValues, field: F, value: unknown) {
  const r = FIELD_VALUES[field].safeParse(value);
  if (r.success) (out as Record<string, unknown>)[field] = r.data;
}

/** The price a brief states with its period ("₦15,000 a month", "$49/month", "20k naira one-off"). No period, no price. */
export function priceIn(text: string): { amount: number; currency: string; period: "monthly" | "yearly" | "one_time" } | null {
  for (const m of text.matchAll(PRICE)) {
    const sym = m[1] ?? m[6], num = m[2] ?? m[4], mult = (m[3] ?? m[5] ?? "").toLowerCase(), tail = m[7] ?? "";
    let amount = Number(num.replace(/,/g, ""));
    if (!Number.isFinite(amount) || amount <= 0) continue;
    if (mult === "k" || mult === "thousand") amount *= 1000;
    if (mult === "m" || mult === "million") amount *= 1_000_000;
    const currency = CURRENCIES.find(([re]) => re.test(sym))?.[1];
    const period = PERIOD.find(([re]) => re.test(tail))?.[1];
    if (currency && period && amount <= 1_000_000) return { amount: Math.round(amount * 100) / 100, currency, period };
  }
  return null;
}

/** The people the brief says it sells to, in its own words, cut where the sentence turns to the test. "" when none. */
export function audienceIn(text: string): string {
  // The clearest way of saying it wins, wherever it is in the brief ("our customers are…" before "for…").
  for (const re of AUDIENCE) {
    for (const s of sentencesOf(text)) {
      const m = re.exec(s);
      if (!m) continue;
      const phrase = tidy(m[1].replace(AUDIENCE_END, ""));
      if (phrase.length >= 6 && (BUSINESS.test(phrase) || CONSUMER.test(phrase) || /\bpeople\b/i.test(phrase))) return upFirst(phrase).slice(0, 1000);
    }
  }
  return "";
}

/**
 * Reads a brief with simple rules. Text is cleaned and instruction-like sentences removed first, as for any text a
 * person wrote; the values found then pass the brief fields' schemas. Fields the brief doesn't mention are left out.
 */
export function readBriefWithRules(raw: string): RulesRead {
  // An instruction-like sentence is dropped and splits the text, so the sentence after it is still read on its own.
  const text = neutralize(cleanText(raw, 4000)).text.split(REDACTED).join("\n");
  const out: BriefValues = {};
  const audience = audienceIn(text);

  const b2b = /\bb2b\b/i.test(text) || (BUSINESS.test(audience) && !CONSUMER.test(audience));
  const b2c = /\bb2c\b/i.test(text) || (CONSUMER.test(audience) && !BUSINESS.test(audience));
  if (b2b !== b2c) keep(out, "market", b2b ? "b2b" : "b2c");

  keep(out, "locations", uniq(PLACES.filter(([re]) => re.test(text)).map(([, name]) => name)));
  keep(out, "industries", uniq(INDUSTRIES.filter(([re]) => re.test(text)).map(([, name]) => name)));

  const titles = [...TITLE_SHORT.filter(([re]) => re.test(text)).map(([, t]) => t),
    ...[...text.matchAll(TITLE)].map((m) => (m[3] ? `Head of ${m[3]}` : `${m[1]} ${m[2].replace(/s$/i, "")}`)).map((t) => upFirst(t.toLowerCase().replace(/\b(hr|it)\b/g, (x) => x.toUpperCase())))];
  keep(out, "job_titles", uniq(titles));

  const sizes: string[] = [];
  for (const m of text.matchAll(/(\d[\d,]*)\s*(?:-|–|to)\s*(\d[\d,]*)\s*(?:staff|employees|people|workers|team members)\b/gi)) sizes.push(`${m[1].replace(/,/g, "")}-${m[2].replace(/,/g, "")}`);
  for (const m of text.matchAll(/(\d[\d,]*)\s*\+\s*(?:staff|employees|people|workers)\b|\bover (\d[\d,]*) (?:staff|employees)\b/gi)) sizes.push(`${(m[1] ?? m[2]).replace(/,/g, "")}+`);
  if (!sizes.length) {
    if (/\b(?:small (?:and medium[- ]sized )?business(?:es)?|smes?|smbs?|start-?ups?|micro[- ]businesses)\b/i.test(text)) sizes.push("1-10", "11-50");
    if (/\b(?:mid[- ]sized|medium[- ]sized|mid[- ]market)\b/i.test(text)) sizes.push("51-200", "201-1000");
    if (/\b(?:enterprises?|large (?:companies|firms|organi[sz]ations)|corporates?|multinationals?)\b/i.test(text)) sizes.push("1000+");
  }
  keep(out, "company_sizes", uniq(sizes));

  const price = priceIn(text);
  if (price) keep(out, "price", price);
  const goal = GOAL.find(([re]) => re.test(text))?.[1];
  if (goal) keep(out, "goal", goal);

  const questions = [
    ...sentencesOf(text).filter((s) => s.endsWith("?") && s.split(" ").length >= 3 && !s.includes(REDACTED)),
    // "We want to know which…" → "Which …?"; "…whether / if…" → "Find out whether …" (no question to invent).
    ...[...text.matchAll(QUESTION_LEAD)].map((m) => (/^(?:whether|if)$/i.test(m[1]) ? `Find out whether ${tidy(m[2])}` : `${upFirst(m[1].toLowerCase())} ${tidy(m[2])}?`)),
  ];
  keep(out, "questions", uniq(questions.map((q) => q.slice(0, 300))));

  const competitors = [...[...text.matchAll(COMPETITORS)].flatMap((m) => m[1].split(/,|\band\b|\bor\b|\//)), ...[...text.matchAll(SWITCH_FROM)].map((m) => m[1])]
    .map(tidy).filter((c) => c.length >= 2 && c.length <= 40 && c.split(" ").length <= 4);
  keep(out, "competitors", uniq(competitors));

  const type = BUSINESS_TYPE.exec(text);
  if (type) keep(out, "business_type", tidy(type[1].replace(AUDIENCE_END, "")));
  const offer = OFFER.exec(text);
  if (offer) keep(out, "offer", upFirst(tidy(offer[1].replace(AUDIENCE_END, ""))));
  return { audience, values: out };
}
