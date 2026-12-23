/**
 * The wizard's Inputs step, one form per research model. Each model's inputs are its own (the research module's schemas
 * check them again on the server): Ad compares ads, Idea tests a price against alternatives, Reaction plays an
 * announcement to stakeholder groups, Market compares 2 to 10 markets for one product and price.
 *
 * Video and sound ads, and the Idea and Reaction tests' own pictures, video and sound, are uploaded here (MediaFiles):
 * what is seen and heard in them goes to the personas and the engine. Market takes no files.
 */
"use client";
import type { ReactNode } from "react";
import type { ResearchModel } from "@/products/prove/research/models";
import { uploadAdImageAction } from "../actions";
import { fitAdImage } from "./fit-ad-image";
import { MediaFiles, fileProblem, usable, type FileRef } from "./MediaFiles";

const lines = (s: string) => s.split(/\n/).map((x) => x.trim()).filter(Boolean);

/** One ad in the Ad test form. */
export type Ad = { name: string; format: "text" | "image" | "video_script" | "video" | "audio"; headline: string; body: string; cta: string; script: string; imageAssetId: string; imageName: string;
  /** The video or sound file of a video or audio ad (one at most). */
  file: FileRef[] };
/** One stakeholder group in the Reaction form. */
export type Stakeholder = { kind: string; label: string };
/** One market in the Market form. */
export type MarketRow = { name: string; kind: "country" | "state" | "city"; countryCode: string };
/** Everything the new-experiment form holds for any model. */
export type Inputs = {
  segments: string; questions: string; personas: number; rounds: number;
  /** Idea and Reaction: the business's own pictures, video and sound (up to 5). */
  media: FileRef[];
  // Ad
  goal: "clicks" | "sign_ups" | "purchases"; ads: Ad[];
  // Idea
  problem: string; sells: "b2b" | "b2c"; currency: string; price: string; pricing: string; alternatives: string; features: string;
  // Reaction
  announcementType: string; channels: string[]; stakeholders: Stakeholder[];
  // Market
  product: string; category: string; period: "one_time" | "monthly" | "yearly"; markets: MarketRow[]; horizon: 12 | 24 | 36;
};

const blankAd = (n: number): Ad => ({ name: `Ad ${n}`, format: "text", headline: "", body: "", cta: "", script: "", imageAssetId: "", imageName: "", file: [] });

/** Each model's own bounds on focus group size and rounds, before the plan's caps. */
export const BOUNDS: Record<ResearchModel["key"], { personas: [number, number]; rounds: [number, number]; personasLabel: string }> = {
  ad: { personas: [10, 50], rounds: [1, 3], personasLabel: "Personas" },
  idea: { personas: [10, 60], rounds: [1, 3], personasLabel: "Personas" },
  reaction: { personas: [20, 200], rounds: [3, 10], personasLabel: "People" },
  market: { personas: [20, 100], rounds: [1, 1], personasLabel: "People per market" },
};
/** Default focus group size and rounds per model. */
export const DEFAULTS: Record<ResearchModel["key"], { personas: number; rounds: number }> = {
  ad: { personas: 20, rounds: 2 }, idea: { personas: 24, rounds: 2 }, reaction: { personas: 60, rounds: 5 }, market: { personas: 40, rounds: 1 },
};

/** An empty form. */
export const blankInputs = (): Inputs => ({
  segments: "", questions: "", personas: 20, rounds: 2, media: [],
  goal: "clicks", ads: [blankAd(1), blankAd(2)],
  problem: "", sells: "b2b", currency: "USD", price: "", pricing: "subscription_monthly", alternatives: "", features: "",
  announcementType: "launch", channels: ["social"], stakeholders: [{ kind: "customers", label: "Customers" }],
  product: "", category: "", period: "monthly", markets: [{ name: "", kind: "country", countryCode: "" }, { name: "", kind: "country", countryCode: "" }], horizon: 24,
});

/**
 * The numbers a new experiment starts with: the model's usual personas and rounds, never above the plan. A Market test
 * shares the plan's personas across its markets (at least 2), so it starts at a people-per-market number that fits two.
 */
export function startingInputs(key: ResearchModel["key"], limits: { maxPersonas: number; maxRounds: number }): Inputs {
  const perRun = key === "market" ? Math.floor(limits.maxPersonas / 2) : limits.maxPersonas;
  return { ...blankInputs(), personas: Math.max(1, Math.min(DEFAULTS[key].personas, perRun)), rounds: Math.min(DEFAULTS[key].rounds, limits.maxRounds) };
}

/** Checks done as the person types; the server checks everything again. */
export function checkInputs(key: ResearchModel["key"], i: Inputs, caps: { personas: number; rounds: number; ads: number }): string | null {
  const b = BOUNDS[key];
  const maxP = Math.min(b.personas[1], caps.personas), maxR = Math.min(b.rounds[1], key === "market" ? 3 : caps.rounds);
  if (key !== "market" && (i.personas < b.personas[0] || i.personas > maxP)) return `Choose between ${b.personas[0]} and ${maxP} ${b.personasLabel.toLowerCase()}.`;
  if (key !== "market" && (i.rounds < b.rounds[0] || i.rounds > maxR)) return maxR < b.rounds[0] ? `This model needs at least ${b.rounds[0]} discussion rounds, more than your plan allows. Upgrade your plan to use it.` : `Choose between ${b.rounds[0]} and ${maxR} rounds.`;
  if (key === "ad") {
    if (i.ads.length < 2) return "Add at least 2 ads.";
    if (i.ads.length > caps.ads) return `Your plan allows up to ${caps.ads} ads per Ad test.`;
    for (const a of i.ads) {
      if (!a.name.trim()) return "Give each ad a name.";
      if (a.format === "image" && !a.imageAssetId) return a.imageName === "Uploading…" ? `Wait for the image for “${a.name}” to finish uploading.` : `Upload the image for “${a.name}”.`;
      if (a.format === "video_script" && !a.script.trim()) return `Add the script for “${a.name}”.`;
      if ((a.format === "video" || a.format === "audio") && !a.file.length) return `Upload the ${a.format === "video" ? "video" : "sound file"} for “${a.name}”.`;
      if (a.format === "video" || a.format === "audio") { const m = fileProblem(a.file); if (m) return m; }
      if (a.format !== "video" && a.format !== "audio" && !a.headline.trim() && !a.body.trim() && !a.script.trim() && !a.imageAssetId) return `“${a.name}” needs a headline, body copy, a script or an image.`;
    }
  }
  if (key === "idea" || key === "reaction") { const m = fileProblem(i.media); if (m) return m; }
  if (key === "idea") {
    if (i.problem.trim().length < 10) return "Describe the problem the idea solves in at least 10 characters.";
    if (!(Number(i.price) > 0)) return "Enter the price you plan to charge.";
  }
  if (key === "reaction" && !i.stakeholders.length) return "Add at least one stakeholder group.";
  if (key === "market") {
    if (!i.product.trim() || !i.category.trim()) return "Name the product and its category.";
    if (!(Number(i.price) > 0)) return "Enter the product’s price.";
    const ms = i.markets.filter((m) => m.name.trim());
    if (ms.length < 2) return "Compare at least 2 markets.";
    if (ms.some((m) => !/^[A-Za-z]{2}$/.test(m.countryCode.trim()))) return "Give each market its two-letter country code, like KE.";
    if (i.personas < b.personas[0] || i.personas > Math.min(b.personas[1], Math.floor(caps.personas / ms.length))) return `Choose between ${b.personas[0]} and ${Math.min(b.personas[1], Math.floor(caps.personas / ms.length))} people per market on your plan.`;
  }
  return null;
}

/** The kinds of stakeholder group, with the name a group gets when nobody types one. */
export const KINDS: [string, string][] = [["customers", "Customers"], ["employees", "Staff"], ["competitors", "Competitors"], ["media", "Media"], ["communities", "Communities"], ["investors", "Investors"], ["partners", "Partners"], ["other", "Other"]];
const kindLabel = (kind: string) => KINDS.find(([v]) => v === kind)?.[1] ?? "Other";
const DEFAULT_LABELS = new Set(KINDS.map(([, l]) => l.toLowerCase()));

/**
 * A stakeholder row after its kind changes. The name follows the kind while it is empty or still another kind's
 * default name, so picking "Media" on a row that says "Customers" gives a Media group, not a second Customers
 * group. A name the person typed is kept. (Live test 2026-12-11: rows chosen only by kind were dropped and the
 * whole room came out as Customers.)
 */
export function withKind(s: Stakeholder, kind: string): Stakeholder {
  const typed = s.label.trim() && !DEFAULT_LABELS.has(s.label.trim().toLowerCase());
  return { kind, label: typed ? s.label : kindLabel(kind) };
}

/** A new stakeholder row: the first kind not used yet, named after it. */
export function nextStakeholder(rows: Stakeholder[]): Stakeholder {
  const kind = KINDS.find(([v]) => !rows.some((r) => r.kind === v))?.[0] ?? "other";
  return { kind, label: kindLabel(kind) };
}

/**
 * The stakeholder groups to save: every row the person added counts. A row with no name takes its kind's name, and
 * repeated names get a number, so no group the person picked is silently dropped.
 */
export function stakeholderGroups(rows: Stakeholder[]): Stakeholder[] {
  const seen = new Map<string, number>();
  return rows.map((r) => {
    const base = r.label.trim() || kindLabel(r.kind);
    const n = (seen.get(base.toLowerCase()) ?? 0) + 1;
    seen.set(base.toLowerCase(), n);
    return { kind: r.kind, label: n === 1 ? base : `${base} ${n}` };
  });
}

/** The inputs object the research module expects for this model. */
export function toInputs(key: ResearchModel["key"], i: Inputs): Record<string, unknown> {
  const segments = lines(i.segments), questions = lines(i.questions);
  if (key === "ad") return {
    goal: i.goal, segments, questions, personaCount: i.personas, rounds: i.rounds,
    ads: i.ads.map((a, n) => ({ id: `ad-${n + 1}`, name: a.name.trim(), format: a.format, headline: a.headline || undefined, body: a.body || undefined, cta: a.cta || undefined,
      script: a.format === "video_script" ? a.script || undefined : undefined, imageAssetId: a.format === "image" ? a.imageAssetId || undefined : undefined,
      mediaAssetId: a.format === "video" || a.format === "audio" ? usable(a.file)[0] : undefined })),
  };
  if (key === "idea") {
    const alts = lines(i.alternatives).map((name) => ({ name, kind: "competitor" as const }));
    return { problem: i.problem, market: i.sells, pricing: { currency: i.currency.toUpperCase(), proposedPrice: Number(i.price), model: i.pricing },
      alternatives: alts.length ? alts : [{ name: "Doing nothing", kind: "do_nothing" }], features: lines(i.features), segments, questions, personaCount: i.personas, rounds: i.rounds, media: usable(i.media) };
  }
  if (key === "reaction") return {
    announcementType: i.announcementType, channels: i.channels, questions, personaCount: i.personas, rounds: i.rounds, media: usable(i.media),
    stakeholders: stakeholderGroups(i.stakeholders),
  };
  return {
    product: { name: i.product, category: i.category, sells: i.sells, price: { amount: Number(i.price), currency: i.currency.toUpperCase(), period: i.period } },
    markets: i.markets.filter((m) => m.name.trim()).map((m) => ({ name: m.name.trim(), kind: m.kind, countryCode: m.countryCode.trim().toUpperCase() })),
    horizonMonths: i.horizon, personaCount: i.personas,
  };
}

const ANNOUNCEMENTS: [string, string][] = [["launch", "A launch"], ["price_rise", "A price rise"], ["pr_campaign", "A PR campaign"], ["crisis_statement", "A crisis statement"], ["policy", "A policy change"], ["other", "Something else"]];
const CHANNELS: [string, string][] = [["press", "Press"], ["social", "Social media"], ["email", "Email"], ["website", "Website"], ["in_store", "In store"], ["internal", "Internal"]];
const PRICING: [string, string][] = [["subscription_monthly", "Monthly subscription"], ["subscription_annual", "Annual subscription"], ["one_time", "One-time price"], ["usage_based", "Pay as you go"], ["per_seat", "Per seat"], ["freemium", "Free plan with paid upgrade"]];

function F({ id, label, help, optional, children }: { id: string; label: string; help?: string; optional?: boolean; children: ReactNode }) {
  return (
    <div className="field">
      <label htmlFor={id}>{label}{optional && <span className="muted"> (optional)</span>}</label>
      {children}
      {help && <span className="help" id={`${id}-h`}>{help}</span>}
    </div>
  );
}
const Sel = ({ id, value, onChange, opts }: { id: string; value: string; onChange: (v: string) => void; opts: [string, string][] }) => (
  <select id={id} className="input" value={value} onChange={(e) => onChange(e.target.value)}>{opts.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select>
);

/** Renders the inputs step for the chosen model. */
export function ModelInputs({ model, i, set, update, caps, media = true }: { model: ResearchModel; i: Inputs; set: (patch: Partial<Inputs>) => void;
  /** Functional update, for uploads that finish after the form has moved on. */
  update: (fn: (cur: Inputs) => Partial<Inputs>) => void; caps: { personas: number; rounds: number; ads: number };
  /** Files can be looked at and listened to on this site. When not, video and sound ads and file pickers aren't offered. */
  media?: boolean }) {
  const b = BOUNDS[model.key];
  const maxP = model.key === "market" ? Math.min(b.personas[1], Math.floor(caps.personas / Math.max(2, i.markets.filter((m) => m.name.trim()).length))) : Math.min(b.personas[1], caps.personas);
  const maxR = Math.min(b.rounds[1], caps.rounds);
  const setAd = (n: number, p: Partial<Ad>) => set({ ads: i.ads.map((a, k) => (k === n ? { ...a, ...p } : a)) });
  const adFiles = (n: number) => (fn: (fs: FileRef[]) => FileRef[]) => update((cur) => ({ ads: cur.ads.map((a, k) => (k === n ? { ...a, file: fn(a.file) } : a)) }));
  const ownFiles = (fn: (fs: FileRef[]) => FileRef[]) => update((cur) => ({ media: fn(cur.media) }));
  // An upload finishes later: it changes only the image of the ad as it is then, so words typed meanwhile stay.
  const setImage = (n: number, p: Pick<Ad, "imageAssetId" | "imageName">) => update((cur) => ({ ads: cur.ads.map((a, k) => (k === n ? { ...a, ...p } : a)) }));
  const upload = async (n: number, file: File | undefined) => {
    if (!file) return;
    setImage(n, { imageAssetId: "", imageName: "Uploading…" });
    // Big images are shrunk here first: the server takes 1.5 MB and refuses larger requests before our code runs.
    const fitted = await fitAdImage(file);
    if (!fitted) { setImage(n, { imageAssetId: "", imageName: "We couldn’t read that image or bring it under 1.5 MB. Try a PNG, JPEG or WebP." }); return; }
    const fd = new FormData(); fd.set("image", fitted);
    const r = await uploadAdImageAction(fd).catch(() => ({ ok: false as const, error: "The upload didn’t go through. Check your connection and try again." }));
    if (r.ok) setImage(n, { imageAssetId: r.data.assetId, imageName: fitted === file ? file.name : `${file.name} (made smaller to fit)` });
    else setImage(n, { imageAssetId: "", imageName: r.error });
  };
  const num = (k: "personas" | "rounds", label: string, min: number, max: number, help: string) => (
    <F id={`m-${k}`} label={label} help={help}>
      <input id={`m-${k}`} className="input num" type="number" min={min} max={max} value={i[k]} onChange={(e) => set({ [k]: Number(e.target.value) })} style={{ maxWidth: 160 }} aria-describedby={`m-${k}-h`} />
    </F>
  );

  return (
    <div className="stack s16">
      {model.key === "ad" && <>
        <F id="m-goal" label="What the ads should get"><Sel id="m-goal" value={i.goal} onChange={(v) => set({ goal: v as Inputs["goal"] })} opts={[["clicks", "Clicks"], ["sign_ups", "Sign-ups"], ["purchases", "Purchases"]]} /></F>
        {i.ads.map((a, n) => (
          <fieldset key={n} className="panel pad stack s12" style={{ margin: 0, minWidth: 0 }}>
            <legend className="small"><b>Ad {n + 1}</b></legend>
            <div className="g2">
              <F id={`ad-${n}-name`} label="Name"><input id={`ad-${n}-name`} className="input" maxLength={80} value={a.name} onChange={(e) => setAd(n, { name: e.target.value })} /></F>
              <F id={`ad-${n}-format`} label="Format"><Sel id={`ad-${n}-format`} value={a.format} onChange={(v) => setAd(n, { format: v as Ad["format"] })} opts={[["text", "Text"], ["image", "Image"], ...(media || a.format === "video" || a.format === "audio" ? [["video", "Video"], ["audio", "Sound"]] as [string, string][] : []), ["video_script", "Video script"]]} /></F>
            </div>
            <F id={`ad-${n}-headline`} label="Headline" optional><input id={`ad-${n}-headline`} className="input" maxLength={150} value={a.headline} onChange={(e) => setAd(n, { headline: e.target.value })} /></F>
            <F id={`ad-${n}-body`} label="Body copy" optional><textarea id={`ad-${n}-body`} className="input" rows={3} maxLength={1500} value={a.body} onChange={(e) => setAd(n, { body: e.target.value })} /></F>
            <F id={`ad-${n}-cta`} label="Call to action" optional><input id={`ad-${n}-cta`} className="input" maxLength={60} value={a.cta} onChange={(e) => setAd(n, { cta: e.target.value })} /></F>
            {a.format === "video_script" && <F id={`ad-${n}-script`} label="Video script"><textarea id={`ad-${n}-script`} className="input" rows={4} maxLength={4000} value={a.script} onChange={(e) => setAd(n, { script: e.target.value })} /></F>}
            {a.format === "image" && <F id={`ad-${n}-img`} label="Image" help={a.imageAssetId ? `Uploaded: ${a.imageName}` : a.imageName || "PNG, JPEG or WebP. Big images are made smaller to fit 1.5 MB."}>
              <input id={`ad-${n}-img`} type="file" accept="image/png,image/jpeg,image/webp" onChange={(e) => upload(n, e.target.files?.[0])} aria-describedby={`ad-${n}-img-h`} /></F>}
            {(a.format === "video" || a.format === "audio") && <MediaFiles id={`ad-${n}-media`} required max={1} kinds={[a.format]} files={a.file} update={adFiles(n)}
              label={a.format === "video" ? "Video" : "Sound file"} help={a.format === "video" ? "The finished ad, as people will see it. We note what is on screen and said, second by second." : "The finished ad, as people will hear it. We write out what is said and check the sound."} />}
            {i.ads.length > 2 && <div className="row"><span className="sp" /><button type="button" className="btn ghost sm" onClick={() => set({ ads: i.ads.filter((_, k) => k !== n) })}>Remove ad {n + 1}</button></div>}
          </fieldset>))}
        {i.ads.length < caps.ads && <div><button type="button" className="btn" onClick={() => set({ ads: [...i.ads, blankAd(i.ads.length + 1)] })}>Add another ad</button> <span className="small muted">Up to {caps.ads} on your plan.</span></div>}
      </>}

      {model.key === "idea" && <>
        <F id="m-problem" label="The problem it solves"><textarea id="m-problem" className="input" rows={3} maxLength={1500} value={i.problem} onChange={(e) => set({ problem: e.target.value })} /></F>
        <div className="g2">
          <F id="m-sells" label="Who buys it"><Sel id="m-sells" value={i.sells} onChange={(v) => set({ sells: v as Inputs["sells"] })} opts={[["b2b", "Businesses"], ["b2c", "Consumers"]]} /></F>
          <F id="m-pricing" label="Pricing"><Sel id="m-pricing" value={i.pricing} onChange={(v) => set({ pricing: v })} opts={PRICING} /></F>
          <F id="m-price" label="Proposed price" help="We test it alongside lower and higher prices."><input id="m-price" className="input num" inputMode="decimal" value={i.price} onChange={(e) => set({ price: e.target.value })} aria-describedby="m-price-h" /></F>
          <F id="m-cur" label="Currency"><input id="m-cur" className="input" maxLength={3} value={i.currency} onChange={(e) => set({ currency: e.target.value.toUpperCase() })} /></F>
        </div>
        <F id="m-alts" label="What buyers use today" optional help="Competitors or alternatives, one per line. “Doing nothing” is always included."><textarea id="m-alts" className="input" rows={3} value={i.alternatives} onChange={(e) => set({ alternatives: e.target.value })} aria-describedby="m-alts-h" /></F>
        <F id="m-feat" label="Key features" optional help="One per line, up to 10."><textarea id="m-feat" className="input" rows={3} value={i.features} onChange={(e) => set({ features: e.target.value })} aria-describedby="m-feat-h" /></F>
        {media && <MediaFiles id="m-media" label="Pictures, video or sound of it" help="Product photos, packaging, a demo or a pitch: the personas see and hear them." kinds={["image", "video", "audio"]} max={5} files={i.media} update={ownFiles} />}
      </>}

      {model.key === "reaction" && <>
        <F id="m-ann" label="What kind of announcement"><Sel id="m-ann" value={i.announcementType} onChange={(v) => set({ announcementType: v })} opts={ANNOUNCEMENTS} /></F>
        <fieldset className="field" style={{ border: 0, padding: 0, margin: 0 }}><legend className="small"><b>Where people hear it</b> <span className="muted">(up to 4)</span></legend>
          <div className="row" style={{ flexWrap: "wrap", gap: 12 }}>{CHANNELS.map(([v, l]) => (
            <label key={v} className="row" style={{ gap: 6, minHeight: 44 }}><input type="checkbox" checked={i.channels.includes(v)} disabled={!i.channels.includes(v) && i.channels.length >= 4}
              onChange={(e) => set({ channels: e.target.checked ? [...i.channels, v] : i.channels.filter((c) => c !== v) })} />{l}</label>))}</div></fieldset>
        <fieldset className="field" style={{ border: 0, padding: 0, margin: 0 }}><legend className="small"><b>Stakeholder groups</b> <span className="muted">(up to 6)</span></legend>
          {i.stakeholders.map((s, n) => (
            <div key={n} className="row" style={{ gap: 8, flexWrap: "wrap" }}>
              <select aria-label={`Group ${n + 1} kind`} className="input" style={{ maxWidth: 180 }} value={s.kind} onChange={(e) => set({ stakeholders: i.stakeholders.map((x, k) => (k === n ? withKind(x, e.target.value) : x)) })}>
                {KINDS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select>
              <input aria-label={`Group ${n + 1} name`} className="input grow" maxLength={80} value={s.label} onChange={(e) => set({ stakeholders: i.stakeholders.map((x, k) => (k === n ? { ...x, label: e.target.value } : x)) })} />
              {i.stakeholders.length > 1 && <button type="button" className="btn ghost sm" onClick={() => set({ stakeholders: i.stakeholders.filter((_, k) => k !== n) })}>Remove</button>}
            </div>))}
          {i.stakeholders.length < 6 && <div><button type="button" className="btn" onClick={() => set({ stakeholders: [...i.stakeholders, nextStakeholder(i.stakeholders)] })}>Add a group</button></div>}
        </fieldset>
        {media && <MediaFiles id="m-media" label="The post, video or recording" help="What people will see or hear: each group reacts to it." kinds={["image", "video", "audio"]} max={5} files={i.media} update={ownFiles} />}
      </>}

      {model.key === "market" && <>
        <div className="g2">
          <F id="m-product" label="Product"><input id="m-product" className="input" maxLength={80} value={i.product} onChange={(e) => set({ product: e.target.value })} /></F>
          <F id="m-cat" label="Category"><input id="m-cat" className="input" maxLength={80} value={i.category} onChange={(e) => set({ category: e.target.value })} /></F>
          <F id="m-sells" label="Who buys it"><Sel id="m-sells" value={i.sells} onChange={(v) => set({ sells: v as Inputs["sells"] })} opts={[["b2b", "Businesses"], ["b2c", "Consumers"]]} /></F>
          <F id="m-price" label="Price"><input id="m-price" className="input num" inputMode="decimal" value={i.price} onChange={(e) => set({ price: e.target.value })} /></F>
          <F id="m-cur" label="Currency"><input id="m-cur" className="input" maxLength={3} value={i.currency} onChange={(e) => set({ currency: e.target.value.toUpperCase() })} /></F>
          <F id="m-period" label="Charged"><Sel id="m-period" value={i.period} onChange={(v) => set({ period: v as Inputs["period"] })} opts={[["monthly", "Monthly"], ["yearly", "Yearly"], ["one_time", "Once"]]} /></F>
        </div>
        <fieldset className="field" style={{ border: 0, padding: 0, margin: 0 }}><legend className="small"><b>Markets to compare</b> <span className="muted">(2 to 10)</span></legend>
          {i.markets.map((m, n) => (
            <div key={n} className="row" style={{ gap: 8, flexWrap: "wrap" }}>
              <input aria-label={`Market ${n + 1} name`} placeholder="e.g. Nairobi" className="input grow" style={{ minWidth: 160 }} maxLength={80} value={m.name} onChange={(e) => set({ markets: i.markets.map((x, k) => (k === n ? { ...x, name: e.target.value } : x)) })} />
              <select aria-label={`Market ${n + 1} type`} className="input" style={{ maxWidth: 140 }} value={m.kind} onChange={(e) => set({ markets: i.markets.map((x, k) => (k === n ? { ...x, kind: e.target.value as MarketRow["kind"] } : x)) })}>
                <option value="country">Country</option><option value="state">State</option><option value="city">City</option></select>
              <input aria-label={`Market ${n + 1} country code`} placeholder="KE" className="input" style={{ maxWidth: 80 }} maxLength={2} value={m.countryCode} onChange={(e) => set({ markets: i.markets.map((x, k) => (k === n ? { ...x, countryCode: e.target.value.toUpperCase() } : x)) })} />
              {i.markets.length > 2 && <button type="button" className="btn ghost sm" onClick={() => set({ markets: i.markets.filter((_, k) => k !== n) })}>Remove</button>}
            </div>))}
          {i.markets.length < 10 && <div><button type="button" className="btn" onClick={() => set({ markets: [...i.markets, { name: "", kind: "country", countryCode: "" }] })}>Add a market</button></div>}
        </fieldset>
        <F id="m-horizon" label="Looking ahead"><Sel id="m-horizon" value={String(i.horizon)} onChange={(v) => set({ horizon: Number(v) as Inputs["horizon"] })} opts={[["12", "1 year"], ["24", "2 years"], ["36", "3 years"]]} /></F>
      </>}

      {model.key !== "market" && model.key !== "reaction" && <F id="m-seg" label="Segments to compare" optional help="Groups within your audience, one per line."><textarea id="m-seg" className="input" rows={2} value={i.segments} onChange={(e) => set({ segments: e.target.value })} aria-describedby="m-seg-h" /></F>}
      {model.key !== "market" && <F id="m-q" label="Questions for the interviews" optional help="One per line, up to 8."><textarea id="m-q" className="input" rows={2} value={i.questions} onChange={(e) => set({ questions: e.target.value })} aria-describedby="m-q-h" /></F>}
      <div className="row" style={{ gap: 16, flexWrap: "wrap" }}>
        {num("personas", b.personasLabel, b.personas[0], maxP, `${b.personas[0]} to ${maxP} on your plan.`)}
        {model.key !== "market" && num("rounds", "Discussion rounds", b.rounds[0], maxR, maxR < b.rounds[0] ? `This model needs at least ${b.rounds[0]}; your plan allows ${caps.rounds}.` : `${b.rounds[0]} to ${maxR} on your plan.`)}
      </div>
    </div>
  );
}
