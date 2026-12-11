"use client";
/**
 * Page `/app/billing/plan`, the view part. Permission checked on the server by the page: `billing.manage`.
 * The owner compares the published plans and changes plan; the server re-checks the plan and seats.
 */
import Link from "next/link";
import { useState } from "react";
import { useConfirm } from "@/components/ui/ConfirmDialog";
import { useRun } from "@/components/console/useRun";
import { useToast } from "@/components/ui/Toast";
import { money, num } from "@/shared/format";
import * as A from "../../actions";

type P = { key: string; name: string; fee: number; seats: number; credits: number };

/**
 * Change plan: the published plans, with the current one marked and seats in use shown so nobody picks a plan too
 * small.
 */
export function PlanView({ current, seatsUsed, plans }: { current: string | null; seatsUsed: number; plans: P[] }) {
  const { run } = useRun();
  const toast = useToast();
  const { ask, dialog } = useConfirm();
  const cur = plans.find((x) => x.key === current) ?? null;
  const [pick, setPick] = useState(current ?? plans[0]?.key ?? "");
  if (!plans.length) {
    return <section className="panel empty"><h2 className="h2">No plans to choose from yet</h2><span className="small">Prove and Launch is setting up prices. Check back soon.</span><Link className="btn ghost sm" href="/app/billing">Back to billing</Link></section>;
  }
  const c = plans.find((x) => x.key === pick) ?? plans[0];
  const same = c.key === current;
  const up = c.fee > (cur?.fee ?? 0);
  const over = seatsUsed > c.seats;
  const go = () => {
    if (same) return toast("Choose a different plan first");
    if (over) return toast(`Remove people first: ${seatsUsed} seats used, ${c.name} has ${c.seats}`);
    ask({ title: `${up ? "Upgrade" : "Switch"} to ${c.name}?`, description: `From ${money(cur?.fee ?? 0)} to ${money(c.fee)} a month. Starts with your next invoice.`, verb: up ? "Upgrade plan" : "Switch plan" },
      () => run(A.changePlan({ planKey: c.key }), { undo: (r) => (r.data?.from ? A.changePlan({ planKey: String(r.data.from) }) : Promise.resolve({ ok: false as const, error: "There’s no earlier plan to go back to." })) }));
  };
  return (
    <>
      <nav className="crumbs" aria-label="Breadcrumb"><Link href="/app/billing">Billing</Link></nav>
      <div className="ph"><div className="ph-l"><span className="eyebrow">Billing</span><h1 className="display d-m">Change plan</h1><p className="lede">Pick the plan that fits your team. You can move again any time.</p></div></div>
      <div className="opts" style={{ gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))", gap: 16 }} role="group" aria-label="Plans">
        {plans.map((x) => (
          <button key={x.key} type="button" className={"opt" + (x.key === c.key ? " on" : "")} style={{ padding: 24, gap: 8 }} aria-pressed={x.key === c.key} onClick={() => setPick(x.key)}>
            <b style={{ fontSize: 18 }}>{x.name}</b><b className="num" style={{ fontSize: 26 }}>{money(x.fee)}</b><span className="small muted">a month</span>
            <span className="small">{x.seats} seats</span><span className="small">{num(x.credits)} credits included</span>
            <span className="tag">{x.key === current ? "Your plan" : x.seats < seatsUsed ? "Too few seats" : `${num(x.seats - seatsUsed)} spare seats`}</span>
          </button>
        ))}
      </div>
      <section className="panel pad row between">
        <span className="grow"><b>{same ? `You’re on ${c.name}` : `${up ? "Move up" : "Move down"} to ${c.name}`}</b><br />
          <span className="small muted">{same ? "Choose another plan to see what changes." : over ? `Your team uses ${seatsUsed} seats and ${c.name} has ${c.seats}. Remove people first.` : `${money(Math.abs(c.fee - (cur?.fee ?? 0)))} ${up ? "more" : "less"} a month, from the next invoice.`}</span></span>
        <button type="button" className="btn lime" onClick={go}>{same ? "Choose a plan" : `${up ? "Upgrade" : "Switch"} to ${c.name}`}</button>
      </section>
      {dialog}
    </>
  );
}
