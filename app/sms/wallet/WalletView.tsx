/**
 * The SMS wallet (client): balance in credits and money, the top-up form (amount, way to pay, promo code, what it
 * buys), recent top-ups, the referral code and the wallet history with a download. Amounts typed here are only a
 * request: the server works out the credits from the platform's credit value and the payment partner confirms the
 * money before any credit is added.
 */
"use client";
import Link from "next/link";
import { useState } from "react";
import { useToast } from "@/components/ui/Toast";
import type { SmsWallet } from "@/products/messaging/messaging";
import { previewTopup, startTopup } from "../actions";
import { money, n } from "../format";

const KIND: Record<string, string> = { purchase: "Top-up", promo: "Bonus", promotion: "Bonus", usage: "Used", refund: "Refund", correction: "Correction", adjustment: "Adjustment", opening: "Opening", plan: "Plan", transfer: "Moved" };
const STATUS: Record<string, [string, string]> = { pending: ["Waiting", ""], paid: ["Paid", "ok"], failed: ["Not paid", "alert"], expired: ["Expired", "ghost"], mismatch: ["Being checked", "alert"], reversed: ["Reversed", "alert"] };
const day = (d: Date | string) => new Date(d).toLocaleString("en-GB", { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" });

/** Renders the wallet page. `back` is the answer about a payment the person just came back from. */
export function WalletView({ w, back, space, paged }: { w: SmsWallet; back: { ok: boolean; text: string; status?: string } | null; space: string; paged: boolean }) {
  const worth = money(w.balance * 1_000_000, w.creditValue);
  return (
    <div className="stack s28">
      <div className="ph"><div className="ph-l"><span className="eyebrow">{space}</span><h1 className="display d-m">Wallet</h1>
        <p className="lede">Your credits, what they’re worth, and topping up.</p></div></div>

      {back && <div className={"notice" + (back.ok && back.status === "paid" ? "" : " alert")} role="status"><b>{back.text}</b></div>}

      <div className="kpis k3">
        <div className="kpi"><span className="eyebrow">Credits</span><b>{n(w.balance)}</b>{worth && <span className="delta">worth {worth}</span>}</div>
        <div className="kpi"><span className="eyebrow">One credit</span><b className="num">{w.creditValue ? money(1_000_000, w.creditValue) : "—"}</b><span className="delta">what a credit costs</span></div>
        <div className="kpi"><span className="eyebrow">Refer a business</span><b className="num">{w.owner ? w.owner.referral.code : "—"}</b>
          <span className="delta">{w.owner ? (w.owner.rules.referralPct > 0 ? `${w.owner.rules.referralPct}% of their first top-up comes to you${w.owner.rules.referralHoldDays ? ` after ${w.owner.rules.referralHoldDays} days` : ""}` : "Your code for a friend’s sign-up") : "Ask your owner"}</span></div>
      </div>

      {w.reseller && <div className="notice" role="status"><b>You buy credits from {w.reseller.name}.</b>
        {w.reseller.owed ? <> You owe them {n(w.reseller.owed)} credits for credits given on credit.</> : null}
        {!w.reseller.mayTopUp ? <> Ask them to move credits to you.</> : null}
        {w.reseller.email || w.reseller.phone ? <> Reach them at <span className="num">{[w.reseller.email, w.reseller.phone].filter(Boolean).join(" · ")}</span>.</> : null}</div>}

      {w.owner && w.reseller && !w.reseller.mayTopUp ? null : w.owner ? <TopUp o={w.owner} cv={w.creditValue} /> : <section className="panel empty"><h2 className="h2">Only your owner can top up</h2>
        <span className="small">Ask them to add credits. You can keep sending while there are credits left.</span></section>}

      {w.owner && w.owner.topups.length > 0 && <section className="panel" aria-labelledby="tu-h">
        <div className="panel-h"><h2 className="h2" id="tu-h">Recent top-ups</h2></div>
        <div className="tbl-wrap" role="region" aria-label="Recent top-ups" tabIndex={0}><table className="tbl"><thead><tr><th>When</th><th className="r">Paid</th><th className="r">Credits</th><th>Status</th></tr></thead><tbody>
          {w.owner.topups.map((t) => <tr key={t.id}><td className="small">{day(t.createdAt)}<small className="num">{t.reference}</small></td>
            <td className="r num">{(t.amountMinor / 100).toLocaleString("en-GB", { style: "currency", currency: t.currency, currencyDisplay: "narrowSymbol" })}</td>
            <td className="r num">{n(t.credits)}{t.bonusCredits ? ` + ${n(t.bonusCredits)}` : ""}</td>
            <td><span className={"tag " + STATUS[t.status][1]}>{STATUS[t.status][0]}</span></td></tr>)}
        </tbody></table></div>
      </section>}

      {w.owner && <History w={w} paged={paged} />}
      {w.owner && <p className="small muted">Share your sign-up link: <span className="num">{w.owner.referral.link}</span>
        {w.owner.referral.joined > 0 ? ` · ${n(w.owner.referral.joined)} business${w.owner.referral.joined === 1 ? "" : "es"} joined with it; ${n(w.owner.referral.credits)} credits earned so far${w.owner.referral.held ? `, and ${n(w.owner.referral.held)} more on hold until their payment clears` : ""}.` : ""}</p>}
    </div>
  );
}

function TopUp({ o, cv }: { o: NonNullable<SmsWallet["owner"]>; cv: SmsWallet["creditValue"] }) {
  const toast = useToast();
  const [amount, setAmount] = useState("");
  const [code, setCode] = useState("");
  const [gateway, setGateway] = useState(o.gateways[0]?.key ?? "");
  const [err, setErr] = useState<{ field?: string; text: string } | null>(null);
  const [quote, setQuote] = useState<{ credits: number; bonus: number; promo: string | null } | null>(null);
  const [busy, setBusy] = useState(false);
  const input = () => ({ gateway, amount: Number(amount), promoCode: code.trim() || null });
  const min = o.rules.minTopupMinor / 100, max = o.rules.maxTopupMinor / 100;
  const cur = cv?.currency === "NGN" ? "₦" : cv ? `${cv.currency} ` : "";
  const check = async () => {
    setErr(null); setQuote(null);
    if (!amount) return setErr({ field: "amount", text: `Enter an amount, from ${cur}${min.toLocaleString("en-GB")}.` });
    const r = await previewTopup(input());
    if (!r.ok) return setErr({ field: r.field, text: r.error });
    setQuote(r.data);
  };
  const pay = async () => {
    setBusy(true); setErr(null);
    try {
      const r = await startTopup(input());
      if (!r.ok) { setErr({ field: r.field, text: r.error }); return; }
      window.location.assign(r.data.url); // the partner's own page: card, transfer, USSD, QR or mobile money
    } catch { toast("That didn’t go through. Nothing was charged. Try again."); }
    finally { setBusy(false); }
  };
  if (!o.gateways.length || !cv) return <section className="panel empty"><h2 className="h2">Top-ups open soon</h2>
    <span className="small">Online payment isn’t switched on yet. Ask us to add credits by bank transfer in the meantime.</span></section>;
  return (
    <section className="panel" aria-labelledby="top-h">
      <div className="panel-h"><h2 className="h2" id="top-h">Top up</h2></div>
      <form className="pad stack s16" onSubmit={(e) => { e.preventDefault(); if (quote) void pay(); else void check(); }}>
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 220px), 1fr))", gap: 16 }}>
          <div className="field"><label htmlFor="w-a">Amount ({cv.currency})</label>
            <input id="w-a" className="input num" inputMode="numeric" autoComplete="off" value={amount} aria-invalid={err?.field === "amount"} aria-describedby={`w-a-h${err?.field === "amount" ? " w-e" : ""}`}
              onChange={(e) => { setAmount(e.target.value.replace(/[^0-9]/g, "")); setQuote(null); setErr(null); }} />
            <small className="muted" id="w-a-h">From {cur}{min.toLocaleString("en-GB")} to {cur}{max.toLocaleString("en-GB")}.</small></div>
          <div className="field"><label htmlFor="w-c">Promo code (optional)</label>
            <input id="w-c" className="input" autoComplete="off" spellCheck={false} maxLength={24} value={code} aria-invalid={err?.field === "promoCode"} aria-describedby={err?.field === "promoCode" ? "w-e" : undefined}
              onChange={(e) => { setCode(e.target.value.toUpperCase()); setQuote(null); setErr(null); }} /></div>
          <fieldset className="field" style={{ border: 0, padding: 0, margin: 0 }}><legend className="flabel">Pay with</legend>
            <div className="row" style={{ gap: 12, flexWrap: "wrap" }}>{o.gateways.map((g) => <label key={g.key} className="check small">
              <input type="radio" name="gateway" value={g.key} checked={gateway === g.key} onChange={() => setGateway(g.key)} /> {g.label}</label>)}</div>
            <small className="muted">Card, bank transfer, USSD and more, on their secure page. We never see your card or PIN.</small></fieldset>
        </div>
        {err && !["amount", "promoCode"].includes(err.field ?? "") ? <p className="ferr" role="alert">{err.text}</p> : err && <p className="ferr" id="w-e" role="alert">{err.text}</p>}
        {quote && <div className="notice" role="status"><b>{n(quote.credits)} credits{quote.bonus ? ` + ${n(quote.bonus)} bonus (${quote.promo})` : ""}</b>
          <span className="small"> for {cur}{Number(amount).toLocaleString("en-GB")}. A bonus is added once the payment clears, if the promo is still open.</span></div>}
        <div className="row" style={{ gap: 12 }}>
          {quote ? <button type="submit" className="btn lime" disabled={busy}>{busy ? "Opening…" : "Go to payment"}</button>
            : <button type="submit" className="btn lime">Check what it buys</button>}
        </div>
      </form>
    </section>
  );
}

function History({ w, paged }: { w: SmsWallet; paged: boolean }) {
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const href = `/sms/wallet/export?${new URLSearchParams({ ...(from ? { from } : {}), ...(to ? { to } : {}) })}`;
  const last = w.history[w.history.length - 1];
  return (
    <section className="panel" aria-labelledby="hi-h">
      <div className="panel-h"><h2 className="h2" id="hi-h">Wallet history</h2></div>
      {w.history.length ? <div className="tbl-wrap" role="region" aria-label="Wallet history" tabIndex={0}><table className="tbl"><thead><tr><th>When</th><th>What</th><th className="r">Credits</th></tr></thead><tbody>
        {w.history.map((l) => <tr key={l.id}><td className="small">{day(l.at)}</td><td className="small"><b>{KIND[l.kind] ?? "Other"}</b><small>{l.reason}</small></td>
          <td className={"r num" + (l.delta < 0 ? "" : " ok")}>{l.delta > 0 ? "+" : ""}{n(l.delta)}</td></tr>)}
      </tbody></table></div> : <div className="pad small muted">Nothing yet. Top-ups, bonuses and what you send show here.</div>}
      <div className="pad row between" style={{ gap: 12, flexWrap: "wrap", alignItems: "flex-end" }}>
        <div className="row" style={{ gap: 12, flexWrap: "wrap", alignItems: "flex-end" }}>
          <div className="field"><label htmlFor="h-f">From</label><input id="h-f" type="date" className="input" value={from} onChange={(e) => setFrom(e.target.value)} /></div>
          <div className="field"><label htmlFor="h-t">To</label><input id="h-t" type="date" className="input" value={to} onChange={(e) => setTo(e.target.value)} /></div>
          <a className="btn ghost" href={href} download>Download CSV</a>
        </div>
        <span className="row" style={{ gap: 8 }}>
          {paged && <Link className="btn ghost sm" href="/sms/wallet">Newest</Link>}
          {w.more && last && <Link className="btn ghost sm" href={`/sms/wallet?before=${last.id}`}>Older</Link>}
        </span>
      </div>
    </section>
  );
}
