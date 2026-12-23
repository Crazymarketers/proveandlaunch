/**
 * Airtime and bills (client; BetaSMS spec phase 5c): today's limit, the purchases with their tokens, and the dialog to
 * buy. The server checks the permission, the number, the amount, the limit, the code and the balance, and re-checks a
 * meter or smartcard with the biller; this file only gathers the input and shows the cost before paying.
 */
"use client";
import { useState } from "react";
import { useRun } from "@/components/console/useRun";
import { FormDialog, runForm, type FormError } from "@/components/console/FormDialog";
import type { BillLimits, BillOrder, BillProduct } from "@/products/messaging/messaging";
import { checkBillAccount, orderBill } from "../actions";
import { ACCOUNT_WORDS, BILL_KIND_WORDS, ORDER_STATE, creditsFor, naira } from "./words";

type Kind = BillProduct["kind"];
const n = (x: number) => x.toLocaleString("en-GB");

/** Renders the page body. */
export function BillsView({ products, limits, orders, off }: { products: BillProduct[]; limits: BillLimits; orders: BillOrder[]; off: boolean }) {
  const { run } = useRun();
  const [buying, setBuying] = useState(false);
  const ready = !off && limits.enabled && products.length > 0 && limits.koboPerCredit !== null;
  const left = Math.max(0, limits.dailyLimitMinor - limits.spentTodayMinor);
  return (
    <div className="stack s28">
      <div className="ph"><div className="ph-l"><span className="eyebrow">SMS</span><h1 className="display d-m">Airtime and bills</h1>
        <p className="lede">Buy airtime and data, pay for electricity and TV, all from your credits.</p></div>
        <div className="ph-r">{ready && <button type="button" className="btn lime" onClick={() => setBuying(true)}>Buy airtime or pay a bill</button>}</div></div>

      {off ? <div className="empty pad"><h3 className="h3">Airtime and bills are switched off</h3><span className="small">Contact us under Support to turn them back on.</span></div>
        : !limits.enabled ? <div className="empty pad"><h3 className="h3">Not switched on for your business</h3><span className="small">Airtime and bills can’t be taken back once bought, so we switch them on after checking your business’s identity. Ask us under Support.</span></div>
        : !ready ? <div className="empty pad"><h3 className="h3">Not available yet</h3><span className="small">We haven’t set up airtime and bills prices yet. Ask us under Support.</span></div>
        : <div className="kpis k3">
          <div className="kpi"><span className="eyebrow">Left today</span><b>{naira(left)}</b><span className="delta">of {naira(limits.dailyLimitMinor)} a day</span></div>
          <div className="kpi"><span className="eyebrow">Spent today</span><b>{naira(limits.spentTodayMinor)}</b><span className="delta">Lagos time</span></div>
          <div className="kpi"><span className="eyebrow">Credits you can use</span><b>{n(limits.usableCredits)}</b><span className="delta">paid for and settled; one credit is {naira(limits.koboPerCredit!)}</span></div>
        </div>}
      {ready && <p className="small muted">Free and promo credits stay for SMS: only credits you paid for, a few days ago, buy airtime and bills. Past {naira(limits.codeAboveMinor)} in a day, each purchase needs the code from your authenticator app.</p>}

      <section className="panel" aria-labelledby="bo-h"><div className="panel-h"><h2 className="h2" id="bo-h">Purchases</h2></div>
        {orders.length ? <div className="list">{orders.map((o) => { const [w, tone] = ORDER_STATE[o.status]; return (
          <div className="li" key={o.id}><span className="grow">
            <b className="small">{BILL_KIND_WORDS[o.kind]} · {naira(o.amountMinor)} · <span className="num">{o.account}</span>{o.customerName ? ` (${o.customerName})` : ""}</b>
            <small>{new Date(o.createdAt).toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short" })} · {n(o.credits)} credits{o.refundedCredits ? `, ${n(o.refundedCredits)} returned` : ""}</small>
            {o.token && <small>Token: <TokenCopy token={o.token} /></small>}</span>
            <span className={"tag " + tone}>{w}</span></div>); })}</div>
          : <div className="empty pad"><h3 className="h3">No purchases yet</h3>
            <span className="small">Pick what to buy, enter the number, and see the cost in credits before you pay. If a purchase can’t go through, your credits come back.</span>
            {ready && <button type="button" className="btn ghost" onClick={() => setBuying(true)}>Buy airtime or pay a bill</button>}</div>}
      </section>

      {buying && limits.koboPerCredit !== null && <BuyDialog products={products} limits={limits} koboPerCredit={limits.koboPerCredit} onClose={() => setBuying(false)}
        submit={(v) => runForm(run, orderBill(v), () => setBuying(false))} />}
    </div>
  );
}

function TokenCopy({ token }: { token: string }) {
  const [copied, setCopied] = useState(false);
  const shown = token.replace(/(\d{4})(?=\d)/g, "$1 ");
  return <><span className="num">{shown}</span> <button type="button" className="btn ghost sm" onClick={async () => { await navigator.clipboard.writeText(token); setCopied(true); setTimeout(() => setCopied(false), 2000); }}>
    {copied ? "Copied" : "Copy token"}</button></>;
}

function BuyDialog({ products, limits, koboPerCredit, onClose, submit }: { products: BillProduct[]; limits: BillLimits; koboPerCredit: number; onClose: () => void;
  submit: (v: { productId: string; account: string; amountNaira?: number; code?: string }) => Promise<FormError> }) {
  const kinds = (Object.keys(BILL_KIND_WORDS) as Kind[]).filter((k) => products.some((p) => p.kind === k));
  const [kind, setKind] = useState<Kind>(kinds[0]);
  const choices = products.filter((p) => p.kind === kind);
  const [productId, setProductId] = useState(choices[0]?.id ?? "");
  const product = choices.find((p) => p.id === productId) ?? choices[0];
  const [account, setAccount] = useState("");
  const [amount, setAmount] = useState("");
  const [code, setCode] = useState("");
  const [name, setName] = useState<{ for: string; name: string | null } | { for: string; error: string } | null>(null);
  const meter = kind === "electricity" || kind === "tv";
  const amountMinor = product?.fixedMinor ?? (Number(amount) > 0 ? Math.round(Number(amount) * 100) : 0);
  const credits = product && amountMinor ? creditsFor(amountMinor, product.feePct, koboPerCredit) : null;
  const needsCode = limits.spentTodayMinor + amountMinor > limits.codeAboveMinor;
  const pickKind = (k: Kind) => { setKind(k); setProductId(products.find((p) => p.kind === k)?.id ?? ""); setName(null); };
  const check = async () => {
    if (!product) return;
    const r = await checkBillAccount({ productId: product.id, account });
    setName(r.ok ? { for: account, name: r.data.customerName } : { for: account, error: r.error });
  };
  return (
    <FormDialog eyebrow="Airtime and bills" title="Buy airtime or pay a bill" verb={credits ? `Pay ${n(credits)} credits` : "Pay"} onClose={onClose}
      onSubmit={() => {
        if (!product) return Promise.resolve({ error: "Choose what to buy.", field: "productId" });
        if (meter && (!name || name.for !== account || "error" in name)) return Promise.resolve({ error: "Check the number first, so you can see who you’re paying.", field: "account" });
        return submit({ productId: product.id, account, ...(product.fixedMinor === null ? { amountNaira: Number(amount) } : {}), ...(needsCode ? { code } : {}) });
      }}>
      <div className="field"><label htmlFor="bb-k">What to buy</label>
        <select id="bb-k" name="kind" className="select" value={kind} onChange={(e) => pickKind(e.target.value as Kind)} autoFocus>
          {kinds.map((k) => <option key={k} value={k}>{BILL_KIND_WORDS[k]}</option>)}</select></div>
      <div className="field"><label htmlFor="bb-p">{kind === "airtime" || kind === "data" ? "Network and plan" : "Biller and plan"}</label>
        <select id="bb-p" name="productId" className="select" value={product?.id ?? ""} onChange={(e) => { setProductId(e.target.value); setName(null); }}>
          {choices.map((p) => <option key={p.id} value={p.id}>{p.name}{p.fixedMinor !== null ? `, ${naira(p.fixedMinor)}` : ""}</option>)}</select>
        {(kind === "airtime" || kind === "data") && <small className="muted">Pick the network the number is on now: numbers can move between networks.</small>}</div>
      <div className="field"><label htmlFor="bb-a">{ACCOUNT_WORDS[kind]}</label>
        <input id="bb-a" name="account" className="input num" inputMode="numeric" maxLength={40} value={account} onChange={(e) => { setAccount(e.target.value); setName(null); }} />
        {meter && <span className="row"><button type="button" className="btn ghost sm" onClick={check} disabled={!account.trim()}>Check the number</button>
          {name && name.for === account && ("error" in name ? <small className="err" role="alert">{name.error}</small>
            : <small aria-live="polite">{name.name ? <>Paying <b>{name.name}</b></> : "Found. The biller didn’t give a name."}</small>)}</span>}</div>
      {product?.fixedMinor === null && <div className="field"><label htmlFor="bb-m">Amount in naira</label>
        <input id="bb-m" name="amountNaira" className="input num" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} />
        <small className="muted">From {naira(product.minMinor!)} to {naira(product.maxMinor!)}.</small></div>}
      {credits !== null && product && <p className="small">{naira(amountMinor)}{product.feePct ? ` plus a ${product.feePct}% fee` : ""} = <b className="num">{n(credits)} credits</b>. If it can’t go through, the credits come back.</p>}
      {needsCode && <div className="field"><label htmlFor="bb-c">Code from your authenticator app</label>
        <input id="bb-c" name="code" className="input num" inputMode="numeric" autoComplete="one-time-code" maxLength={6} value={code} onChange={(e) => setCode(e.target.value)} />
        <small className="muted">Needed once the day’s purchases pass {naira(limits.codeAboveMinor)}.</small></div>}
    </FormDialog>
  );
}
